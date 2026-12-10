import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

export type Message = Anthropic.Beta.BetaMessageParam;
export type ToolDefinition = Anthropic.Beta.BetaTool;

// What the agent sends the model for one call.
export interface ModelInput {
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  // The same facts the system prompt states in words. The fake model in checks/ reads them here.
  state: { question: number; total: number; followupUsed: boolean };
}

// What comes back. `content` is sent back unchanged if the step continues.
export interface ModelReply {
  model: string;
  stopReason: string | null;
  content: Anthropic.Beta.BetaContentBlock[];
  inputTokens: number;
  outputTokens: number;
  // Streamed calls only, in ms from the start of the call (absent or null otherwise):
  firstEventMs?: number | null; // the first data from the API
  firstWordMs?: number | null; // the reply's first word known (see firstWordTimer)
  events?: { type: string; ms: number }[]; // the stream's event types and times, never their text
}

// The one thing the agent needs from a model. Claude in the server; a scripted fake in the checks.
export interface Model {
  reply(input: ModelInput): Promise<ModelReply>;
}

export const CLAUDE_MODEL = "claude-opus-5-5";

// The real model. The real key comes only from ANTHROPIC_API_KEY in the environment; `apiKey` and
// `baseURL` exist so the checks can point it at a local stand-in with a made-up key.
// Each attempt times out after 30 seconds (the SDK default is 10 minutes); the SDK retries twice.
// `stream: true` (the server's choice since Card 7a) streams the reply and times it; `stream: false`
// is kept so the benchmark can compare the two.
export function claudeModel(options: { stream?: boolean; apiKey?: string; baseURL?: string } = {}): Model {
  const client = new Anthropic({ timeout: 30_000, apiKey: options.apiKey, baseURL: options.baseURL });
  return {
    async reply({ system, messages, tools }) {
      const params = {
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        output_config: { effort: "low" as const },
        system,
        tool_choice: { type: "auto" as const, disable_parallel_tool_use: true },
        messages,
        // If Claude declines on safety grounds, the API retries on another model (Anthropic's default list).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default" as const,
      };
      if (!options.stream) {
        const response = await client.beta.messages.create({ ...params, tools });
        return {
          model: response.model,
          stopReason: response.stop_reason,
          content: response.content,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        };
      }

      // Eager input streaming: the follow-up's question arrives word by word instead of in one
      // piece at the end. The API then no longer checks the tool input; runTool checks it (tools.ts).
      const started = Date.now();
      const stream = client.beta.messages.stream({
        ...params,
        tools: tools.map((tool) => ({ ...tool, eager_input_streaming: true })),
      });
      const timer = firstWordTimer();
      const events: { type: string; ms: number }[] = [];
      stream.on("streamEvent", (event) => {
        const ms = Date.now() - started;
        // The event's type, plus its block or delta type (e.g. "content_block_delta:input_json_delta").
        const kind =
          event.type === "content_block_start" ? `:${event.content_block.type}`
          : event.type === "content_block_delta" ? `:${event.delta.type}`
          : "";
        events.push({ type: event.type + kind, ms });
        timer.see(event, ms);
      });
      const message = await stream.finalMessage();
      // The tool call that counts is the last one: after a mid-stream fallback, the declined
      // attempt's partial content stays in the message, before a `fallback` block.
      const last = message.content.map((block) => block.type).lastIndexOf("tool_use");
      return {
        model: message.model,
        stopReason: message.stop_reason,
        content: afterFallback(message.content),
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        firstEventMs: events[0]?.ms ?? null,
        firstWordMs: last >= 0 ? (timer.firstWordAt.get(last) ?? null) : null,
        events,
      };
    },
  };
}

// When the reply's first word is known, per content block:
// - next_question and end_interview: when the tool's block starts, because the server's words are fixed;
// - ask_followup: when the streamed question has its first letter or digit.
function firstWordTimer() {
  const firstWordAt = new Map<number, number>();
  const followupJson = new Map<number, string>(); // block index -> the follow-up input so far
  function see(event: Anthropic.Beta.BetaRawMessageStreamEvent, ms: number) {
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
      if (event.content_block.name === "ask_followup") followupJson.set(event.index, "");
      else firstWordAt.set(event.index, ms);
    }
    if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
      const sofar = followupJson.get(event.index);
      if (sofar === undefined || firstWordAt.has(event.index)) return;
      const json = sofar + event.delta.partial_json;
      followupJson.set(event.index, json);
      const question = /"question"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(json)?.[1] ?? "";
      if (/[\p{L}\p{N}]/u.test(question)) firstWordAt.set(event.index, ms);
    }
  }
  return { firstWordAt, see };
}

// The content to send back to the API after a mid-stream fallback, as its docs require: before the
// last `fallback` block, keep only text blocks; keep the fallback block itself and everything after.
function afterFallback(content: Anthropic.Beta.BetaContentBlock[]): Anthropic.Beta.BetaContentBlock[] {
  const boundary = content.map((block) => block.type as string).lastIndexOf("fallback");
  if (boundary < 0) return content;
  return [...content.slice(0, boundary).filter((block) => block.type === "text"), ...content.slice(boundary)];
}

// ---- Theme analysis (Card 4) ----

// The shape the analysis must return. The API holds the model to it (structured output),
// and the SDK checks the reply against it again.
export const ThemesReply = z.object({
  themes: z.array(
    z.object({
      label: z.string(),
      quotes: z.array(z.object({ turn_id: z.number().int(), quote: z.string() })),
    }),
  ),
});
export type ProposedTheme = z.infer<typeof ThemesReply>["themes"][number];

// What the analysis sends the model for one call.
export interface AnalysisInput {
  system: string;
  prompt: string;
  // The same answers the prompt shows in words. The fake analyst in checks/ reads them here.
  answers: { turnId: number; question: number | null; text: string }[];
}

export interface AnalysisReply {
  model: string;
  stopReason: string | null;
  themes: ProposedTheme[] | null; // null when the reply did not match ThemesReply
  inputTokens: number;
  outputTokens: number;
}

// The one thing the analysis needs from a model. Claude in the server; a scripted fake in the checks.
export interface Analyst {
  analyze(input: AnalysisInput): Promise<AnalysisReply>;
}

// The real analyst: one call, no tools. Effort medium, because this is reading and grouping,
// and nobody waits on a voice. Each attempt times out after 2 minutes; the SDK retries twice.
export function claudeAnalyst(): Analyst {
  const client = new Anthropic({ timeout: 120_000 });
  return {
    async analyze({ system, prompt }) {
      const response = await client.beta.messages.parse({
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        output_config: { effort: "medium", format: betaZodOutputFormat(ThemesReply) },
        system,
        messages: [{ role: "user", content: prompt }],
        // If Claude declines on safety grounds, the API retries on another model (Anthropic's default list).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      return {
        model: response.model,
        stopReason: response.stop_reason,
        themes: response.parsed_output?.themes ?? null,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    },
  };
}
