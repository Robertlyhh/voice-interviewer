// Card 3 checks. Checks 1 and 3 need a person at a microphone, so this script reports them as
// UNKNOWN; their results are in the README's measured numbers. It runs the automatic part of check 2,
// and one check for each fix from the Card 2 code review. Fake model, throwaway database
// voice_interviewer_check, which this script drops and creates again.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import type { Model } from "../src/model.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { fakeModel } from "./fake_model.ts";

const CHECK_DB = "voice_interviewer_check";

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

// The fake model, with a call counter, a switch to make it fail, and an optional delay.
let calls = 0;
let failing = false;
let delayMs = 0;
const model: Model = {
  async reply(input) {
    calls++;
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (failing) throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    return fakeModel().reply(input);
  },
};
const app = buildApp(pool, { model }); // as the real server: the raw turns route is off
const base = await app.listen({ port: 0, host: "127.0.0.1" });

const results: string[] = [];
async function check(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n=== ${name}`);
  try {
    await run();
    results.push(`PASS     ${name}`);
  } catch (err) {
    console.log(`error: ${err instanceof Error ? err.message : String(err)}`);
    results.push(`FAIL     ${name}`);
  }
}

async function send(route: string, body: unknown) {
  const res = await fetch(base + route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: any = await res.json();
  console.log(`POST ${route.replace(/[0-9a-f-]{36}/, ":id")} ${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(json).slice(0, 140)}`);
  return { status: res.status, json };
}

async function startInterview(): Promise<string> {
  const created = await send("/interviews", { study_id: CHAIN_BREAKER_STUDY_ID, first_name: "Tester", consent: true });
  await send(`/interviews/${created.json.id}/first-question`, {});
  return created.json.id;
}

console.log("\n=== 1. You speak one sentence. The transcript shows and the reply is spoken");
console.log("manual: needs a person at the microphone. The result is in the README's measured numbers.");
results.push("UNKNOWN  1. You speak one sentence. The transcript shows and the reply is spoken (manual)");

await check("2. agent_events holds the latency of each stage for that turn (automatic part: timings sent as the page sends them)", async () => {
  const id = await startInterview();
  await send(`/interviews/${id}/answers`, { seq: 1, text: "I liked the combos." });
  await send(`/interviews/${id}/timings`, { seq: 1, kind: "stt", latency_ms: 850, on_device: false });
  await send(`/interviews/${id}/timings`, { seq: 1, kind: "tts", latency_ms: 120 });
  const again = await send(`/interviews/${id}/timings`, { seq: 1, kind: "stt", latency_ms: 900, on_device: false });

  const { rows } = await pool.query(
    `select e.kind, e.latency_ms from agent_events e join turns t on t.id = e.turn_id
      where t.interview_id = $1 and t.seq = 1 order by e.id`,
    [id],
  );
  console.log(`events for the answer at seq 1: ${JSON.stringify(rows)}`);
  assert.deepEqual(rows.map((r) => r.kind).sort(), ["llm_call", "stt", "tool_call", "tts"]);
  assert.ok(rows.every((r) => r.latency_ms !== null), "every stage has a latency");
  assert.equal(again.json.saved, false); // one stt time per answer
});

console.log("\n=== 3. Say a name and a number. Record whether each was heard correctly");
console.log("manual: needs a person at the microphone. The result is in the README's measured numbers.");
results.push("UNKNOWN  3. Say a name and a number. Record whether each was heard correctly (manual)");

await check("Fix A (code review, Card 2). The raw turns route is off in the real server", async () => {
  const id = await startInterview();
  const raw = await send(`/interviews/${id}/turns`, { seq: 1, speaker: "agent", text: "Fake line.", question_position: 1 });
  assert.equal(raw.status, 404);
});

await check("Fix B (code review, Card 2). A retried answer never returns a participant's line as the agent's", async () => {
  const id = await startInterview();
  failing = true;
  const first = await send(`/interviews/${id}/answers`, { seq: 1, text: "My answer." });
  failing = false;
  // What the old raw route allowed: a participant line right after the answer.
  await pool.query(
    "insert into turns (interview_id, seq, speaker, text, question_position) values ($1, 2, 'participant', 'PARTICIPANT LINE', 1)",
    [id],
  );
  const before = calls;
  const retry = await send(`/interviews/${id}/answers`, { seq: 1, text: "My answer." });
  console.log(`model calls on the retry: ${calls - before}`);
  assert.equal(first.status, 502);
  assert.equal(retry.status, 409);
  assert.equal(calls - before, 0);
});

await check("Fix C (code review, Card 2). A tool call that was rolled back is logged as not applied", async () => {
  const id = await startInterview();
  delayMs = 300; // both requests reach the model before either saves its reply
  await Promise.all([1, 2].map(() => send(`/interviews/${id}/answers`, { seq: 1, text: "Same answer." })));
  delayMs = 0;
  const { rows } = await pool.query(
    `select payload->>'tool' as tool, payload->>'accepted' as accepted, payload->>'applied' as applied
       from agent_events where interview_id = $1 and kind = 'tool_call' order by id`,
    [id],
  );
  const state = await pool.query("select current_question from interviews where id = $1", [id]);
  console.log(`tool calls: ${JSON.stringify(rows)}; current_question: ${state.rows[0].current_question}`);
  assert.deepEqual(rows.map((r) => r.applied).sort(), ["false", "true"]);
  assert.equal(state.rows[0].current_question, 2);
});

await check("Timings route rules", async () => {
  const id = await startInterview();
  const noAnswer = await send(`/interviews/${id}/timings`, { seq: 1, kind: "tts", latency_ms: 100 });
  const badKind = await send(`/interviews/${id}/timings`, { seq: 1, kind: "llm", latency_ms: 100 });
  assert.equal(noAnswer.status, 404);
  assert.equal(badKind.status, 400);
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
