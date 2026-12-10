// Card 7a checks: streaming and timing the model call. They run the real client in src/model.ts
// against a local stand-in for Anthropic's API (checks/fake_api.ts): no key, no network.
// Throwaway databases voice_interviewer_check and voice_interviewer_bench, dropped and created again.
import assert from "node:assert/strict";
import { runBench } from "../bench/latency.ts";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { claudeModel, type ModelReply } from "../src/model.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { CLOSING_LINE, tools } from "../src/tools.ts";
import { startFakeApi } from "./fake_api.ts";

const CHECK_DB = "voice_interviewer_check";
const FAKE_KEY = "made-up-key-for-the-local-stand-in"; // never a real key: the stand-in ignores it

function urlFor(database: string): string {
  const url = new URL(databaseUrl());
  url.pathname = `/${database}`;
  return url.toString();
}
if (new URL(databaseUrl()).pathname === `/${CHECK_DB}`) {
  throw new Error(`DATABASE_URL names ${CHECK_DB}, which this script drops. Point it elsewhere.`);
}

const admin = createPool(urlFor("postgres"));
await admin.query(`drop database if exists ${CHECK_DB} with (force)`);
await admin.query(`create database ${CHECK_DB}`);
await admin.end();
const pool = createPool(urlFor(CHECK_DB));
await migrate(pool);
await seed(pool);

const api = await startFakeApi({ thinkMs: 300, wordMs: 60 });
const model = claudeModel({ stream: true, apiKey: FAKE_KEY, baseURL: api.baseURL });

const results: string[] = [];
async function check(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n=== ${name}`);
  try {
    await run();
    results.push(`PASS  ${name}`);
  } catch (err) {
    console.log(`error: ${err instanceof Error ? err.message : String(err)}`);
    results.push(`FAIL  ${name}`);
  }
}

const toolOf = (reply: ModelReply) => (reply.content.find((block) => block.type === "tool_use") as { name?: string } | undefined)?.name;

await check("1. The first word is timed at the right moment", async () => {
  // One model call after an answer to guide question 1, as the agent would send it.
  async function call(answer: string) {
    const started = Date.now();
    const reply = await model.reply({
      system: "Now: guide question 1 of 3. Follow-up already asked for this question: no.",
      messages: [
        { role: "user", content: "The participant agreed to the interview." },
        { role: "assistant", content: "What did you enjoy most?" },
        { role: "user", content: answer },
      ],
      tools,
      state: { question: 1, total: 3, followupUsed: false },
    });
    return { reply, wholeMs: Date.now() - started };
  }
  // The stand-in: 300 ms before the tool's block; a follow-up's question then arrives over 360 ms.
  const followup = await call("The chains. #more");
  const next = await call("The chains.");
  console.log(`follow-up: tool ${toolOf(followup.reply)}, first data ${followup.reply.firstEventMs} ms, first word ${followup.reply.firstWordMs} ms, whole call ${followup.wholeMs} ms`);
  console.log(`next question: tool ${toolOf(next.reply)}, first data ${next.reply.firstEventMs} ms, first word ${next.reply.firstWordMs} ms, whole call ${next.wholeMs} ms`);
  const request = api.requests.at(-1);
  const eager = request.tools.map((t: any) => `${t.name}:${t.eager_input_streaming}`);
  console.log(`the request: stream ${request.stream}; eager input streaming per tool: ${eager.join(", ")}`);
  assert.equal(toolOf(followup.reply), "ask_followup");
  assert.ok(followup.reply.firstWordMs! >= 280 && followup.reply.firstWordMs! <= 450, "follow-up: first word at about 300 ms");
  assert.ok(followup.wholeMs >= 620 && followup.wholeMs <= 1000, "follow-up: whole call at about 700 ms");
  assert.ok(followup.reply.firstEventMs! < followup.reply.firstWordMs!, "the first data comes before the first word");
  assert.equal(toolOf(next.reply), "next_question");
  assert.ok(next.reply.firstWordMs! >= 280 && next.reply.firstWordMs! <= 450, "next question: first word when the tool's block starts");
  assert.equal(request.stream, true);
  assert.ok(request.tools.every((t: any) => t.eager_input_streaming === true), "eager input streaming on every tool");
});

await check("2. Streaming keeps the interview's rules", async () => {
  api.script.thinkMs = 20;
  api.script.wordMs = 5;
  const app = buildApp(pool, { model });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const post = async (route: string, body: unknown) => {
    const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json: any = await res.json();
    console.log(`POST ${route.replace(/[0-9a-f-]{36}/, ":id")} ${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(json).slice(0, 110)}`);
    return json;
  };
  const start = async () => {
    const { id } = await post("/interviews", { study_id: CHAIN_BREAKER_STUDY_ID, first_name: "Tester", consent: true });
    await post(`/interviews/${id}/first-question`, {});
    return id as string;
  };
  const toolCalls = async (id: string) =>
    (await pool.query(
      "select payload->>'tool' as tool, payload->>'accepted' as accepted from agent_events where interview_id = $1 and kind = 'tool_call' order by id",
      [id],
    )).rows.map((r) => `${r.tool}:${r.accepted}`);
  const guide = (await pool.query("select text from guide_questions where study_id = $1 order by position", [CHAIN_BREAKER_STUDY_ID])).rows.map((r) => r.text);

  // A: a follow-up, a refused second follow-up, then to the end.
  const a = await start();
  const spoken: string[] = [];
  let status = "";
  for (const [seq, text] of [[1, "#more first"], [3, "#more again"], [5, "fine"], [7, "done"]] as const) {
    const reply = await post(`/interviews/${a}/answers`, { seq, text });
    spoken.push(reply.agent.text);
    status = reply.status;
  }
  // B: a streamed follow-up whose question is empty.
  const b = await start();
  api.script.emptyQuestionOnce = true;
  const bReply = await post(`/interviews/${b}/answers`, { seq: 1, text: "fine" });
  // C: a mid-stream fallback: a declined follow-up, the fallback block, then next_question.
  const c = await start();
  api.script.fallbackOnce = true;
  const cReply = await post(`/interviews/${c}/answers`, { seq: 1, text: "fine" });
  await app.close();

  const timings = await pool.query(
    `select (payload->>'first_event_ms')::int as first_event, (payload->>'first_word_ms')::int as first_word, latency_ms
       from agent_events where kind = 'llm_call' and interview_id = any($1::uuid[])`,
    [[a, b, c]],
  );
  const late = timings.rows.filter((r) => r.first_event === null || (r.first_word !== null && r.first_word > r.latency_ms));
  console.log(`A: the agent said ${JSON.stringify(spoken.map((s) => s.slice(0, 30)))}; status ${status}; tool calls ${JSON.stringify(await toolCalls(a))}`);
  console.log(`B: reply ${JSON.stringify(bReply.agent?.text)}; tool calls ${JSON.stringify(await toolCalls(b))}`);
  console.log(`C: reply ${JSON.stringify(cReply.agent?.text)}; tool calls ${JSON.stringify(await toolCalls(c))}`);
  console.log(`model calls: ${timings.rows.length}; without first data, or with the first word after the end: ${late.length}`);
  assert.deepEqual(spoken, [spoken[0], guide[1], guide[2], CLOSING_LINE]);
  assert.equal(spoken[0], "Can you tell me more about that?");
  assert.equal(status, "completed");
  assert.deepEqual(await toolCalls(a), ["ask_followup:true", "ask_followup:false", "next_question:true", "next_question:true", "end_interview:true"]);
  assert.equal(bReply.agent.text, guide[1]); // the empty question was refused; the model then moved on
  assert.deepEqual(await toolCalls(b), ["ask_followup:false", "next_question:true"]);
  assert.equal(cReply.agent.text, guide[1]); // the tool call after the fallback, not the declined one
  assert.deepEqual(await toolCalls(c), ["next_question:true"]);
  assert.equal(late.length, 0);
});

await check("3. The benchmark compares the two modes on the same answers", async () => {
  const result = await runBench({ fake: true, rounds: 2 });
  const byMode = (mode: string) => result.calls.filter((c) => c.mode === mode).map((c) => c.tool);
  const streamed = result.calls.filter((c) => c.mode === "streamed");
  console.log(`calls: streamed ${byMode("streamed").length}, not streamed ${byMode("not streamed").length}`);
  for (const line of result.summary) console.log(`- ${line}`);
  console.log(result.verdict);
  console.log(result.paired);
  console.log(`one streamed follow-up's events: ${result.timeline}`);
  console.log(`interviews stopped by an error: ${result.failures.length}`);
  assert.deepEqual(byMode("streamed"), byMode("not streamed")); // the same answers, the same tools
  assert.ok(streamed.every((c) => c.firstWordMs !== null && c.firstWordMs <= c.wholeMs), "every streamed call has its first word");
  assert.match(result.verdict, /worth building: (yes|no)$/);
  assert.match(result.paired, /^streamed follow-ups, the same call: first word \d+ ms/);
  assert.match(result.timeline, /^\(ask_followup\) message_start .*content_block_start:tool_use .*content_block_delta:input_json_delta x\d+/);
  assert.equal(result.failures.length, 0);
});

await api.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
