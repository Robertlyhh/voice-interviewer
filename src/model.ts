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
}

// The one thing the agent needs from a model. Claude in the server; a scripted fake in the checks.
export interface Model {
  reply(input: ModelInput): Promise<ModelReply>;
}

export const CLAUDE_MODEL = "claude-opus-5-5";

// The real model. The SDK reads ANTHROPIC_API_KEY from the environment; it is never passed in code.
// Each attempt times out after 30 seconds (the SDK default is 10 minutes); the SDK retries twice.
export function claudeModel(): Model {
  const client = new Anthropic({ timeout: 30_000 });
  return {
    async reply({ system, messages, tools }) {
      const response = await client.beta.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        output_config: { effort: "low" },
        system,
        tools,
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
        messages,
        // If Claude declines on safety grounds, the API retries on another model (Anthropic's default list).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      return {
        model: response.model,
        stopReason: response.stop_reason,
        content: response.content,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    },
  };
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
