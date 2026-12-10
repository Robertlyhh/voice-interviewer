// A local stand-in for Anthropic's Messages API, for the Card 7a checks and `npm run bench -- --fake`.
// It answers the real client in src/model.ts, streamed (server-sent events) or not, with set delays,
// so the real streaming code runs with no key and no network. It chooses the tool like
// checks/fake_model.ts, reading the guide position from the system prompt.
// It proves the timing arithmetic, not Anthropic's exact wire format: the benchmark's real run
// prints one real call's event order to compare.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ModelInput } from "../src/model.ts";
import { fakeModel } from "./fake_model.ts";

export type Script = {
  thinkMs: number; // the wait before the tool's block starts
  wordMs: number; // the wait between the words of a follow-up's question
  fallbackOnce?: boolean; // next call: a declined follow-up, then a fallback block, then the real tool
  emptyQuestionOnce?: boolean; // next call: a follow-up whose question is empty
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeApi(script: Script) {
  const requests: any[] = []; // every request body, for the checks to inspect
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const params = JSON.parse(body);
    requests.push(params);

    // The same decision as the fake model, from what the real request carries.
    const now = /Now: guide question (\d+) of (\d+)\. Follow-up already asked for this question: (yes|no)/
      .exec(String(params.system));
    const input: ModelInput = {
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      state: { question: Number(now?.[1] ?? 1), total: Number(now?.[2] ?? 3), followupUsed: now?.[3] === "yes" },
    };
    const chosen = (await fakeModel().reply(input)).content[0] as { name: string; input: { question?: string } };
    let name = chosen.name;
    let question = chosen.input.question ?? "";
    if (script.emptyQuestionOnce) {
      script.emptyQuestionOnce = false;
      name = "ask_followup";
      question = "";
    }
    const fallback = script.fallbackOnce === true;
    script.fallbackOnce = false;

    if (!params.stream) {
      await sleep(script.thinkMs + question.split(" ").length * script.wordMs);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_fake", type: "message", role: "assistant", model: "fake-claude",
        content: [{ type: "tool_use", id: "toolu_fake", name, input: name === "ask_followup" ? { question } : {} }],
        stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 },
      }));
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", {
      message: {
        id: "msg_fake", type: "message", role: "assistant", model: "fake-claude", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 },
      },
    });
    await sleep(script.thinkMs);
    let index = 0;
    if (fallback) {
      // The declined attempt's partial content stays in the stream, then the fallback block.
      send("content_block_start", { index, content_block: { type: "tool_use", id: "toolu_declined", name: "ask_followup", input: {} } });
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: '{"question": "Declined attempt?"}' } });
      send("content_block_stop", { index });
      index++;
      send("content_block_start", { index, content_block: { type: "fallback", from: { model: "fake-claude" }, to: { model: "fake-fallback" } } });
      send("content_block_stop", { index });
      index++;
    }
    send("content_block_start", { index, content_block: { type: "tool_use", id: "toolu_fake", name, input: {} } });
    if (name === "ask_followup") {
      // The first fragment carries the first word; each later word follows after wordMs.
      const words = question.split(" ").filter((word) => word !== "");
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: `{"question": "${words[0] ?? ""}` } });
      for (const word of words.slice(1)) {
        await sleep(script.wordMs);
        send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: ` ${word}` } });
      }
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: '"}' } });
    } else {
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: "{}" } });
    }
    send("content_block_stop", { index });
    send("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    script,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
