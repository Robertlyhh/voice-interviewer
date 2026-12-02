// Card 2 checks. They use the fake model (checks/fake_model.ts), so they need no key and give the
// same result on every run. They run on the throwaway database voice_interviewer_check, which this
// script drops and creates again at the start.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import type { ModelInput } from "../src/model.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { CLOSING_LINE } from "../src/tools.ts";
import { fakeModel } from "./fake_model.ts";

const CHECK_DB = "voice_interviewer_check";
const GUIDE = [
  "What did you enjoy most?",
  "Where did you get stuck or confused?",
  "What would make you play again?",
];
const FOLLOWUP = "Can you tell me more about that?"; // what the fake model asks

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

// Every input the fake model receives, copied at the moment of the call.
const inputs: ModelInput[] = [];
const app = buildApp(pool, { model: fakeModel((input) => inputs.push(structuredClone(input))) });
const base = await app.listen({ port: 0, host: "127.0.0.1" });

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

async function send(server: string, route: string, body: unknown) {
  const res = await fetch(server + route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: any = await res.json();
  console.log(`POST ${route.replace(/[0-9a-f-]{36}/, ":id")} ${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(json)}`);
  return { status: res.status, json };
}

async function startInterview(server: string): Promise<string> {
  const created = await send(server, "/interviews", { study_id: CHAIN_BREAKER_STUDY_ID, first_name: "Tester", consent: true });
  const first = await send(server, `/interviews/${created.json.id}/first-question`, {});
  assert.equal(first.json.text, GUIDE[0]);
  return created.json.id;
}

const answer = (server: string, id: string, seq: number, text: string) =>
  send(server, `/interviews/${id}/answers`, { seq, text });

async function agentTurns(id: string): Promise<{ text: string; question_position: number }[]> {
  const { rows } = await pool.query(
    "select text, question_position from turns where interview_id = $1 and speaker = 'agent' order by seq",
    [id],
  );
  return rows;
}

async function toolCalls(id: string): Promise<string[]> {
  const { rows } = await pool.query(
    `select payload->>'tool' as tool, payload->>'accepted' as accepted from agent_events
      where interview_id = $1 and kind = 'tool_call' order by id`,
    [id],
  );
  return rows.map((r) => `${r.tool}${r.accepted === "true" ? "" : " (refused)"}`);
}

await check("1. In a scripted run of three answers, the agent asks all three guide questions in order, with at most one follow-up each, and then calls end_interview", async () => {
  const id = await startInterview(base);
  await answer(base, id, 1, "The chain combos. #more"); // "#more" makes the fake ask a follow-up
  await answer(base, id, 3, "Breaking five links in one move.");
  await answer(base, id, 5, "Level 4: the timer was unclear.");
  const last = await answer(base, id, 7, "More levels like the first ones.");

  const turns = await agentTurns(id);
  const tools = await toolCalls(id);
  const { rows: [interview] } = await pool.query("select status, ended_at from interviews where id = $1", [id]);
  const { rows: events } = await pool.query(
    "select kind, count(*)::int as n, count(latency_ms)::int as with_latency from agent_events where interview_id = $1 group by kind order by kind",
    [id],
  );
  console.log(`agent turns: ${JSON.stringify(turns.map((t) => t.text))}`);
  console.log(`tool calls: ${JSON.stringify(tools)}`);
  console.log(`interview: status ${interview.status}, ended_at set: ${interview.ended_at !== null}`);
  console.log(`agent_events: ${JSON.stringify(events)}`);

  assert.deepEqual(turns.map((t) => t.text), [GUIDE[0], FOLLOWUP, GUIDE[1], GUIDE[2], CLOSING_LINE]);
  for (const position of [1, 2, 3]) {
    const followups = turns.filter((t) => t.question_position === position && t.text === FOLLOWUP);
    assert.ok(followups.length <= 1, `question ${position} has ${followups.length} follow-ups`);
  }
  assert.deepEqual(tools, ["ask_followup", "next_question", "next_question", "end_interview"]);
  assert.equal(interview.status, "completed");
  assert.notEqual(interview.ended_at, null);
  assert.equal(last.json.status, "completed");
  assert.deepEqual(events, [
    { kind: "llm_call", n: 4, with_latency: 4 },
    { kind: "tool_call", n: 4, with_latency: 4 },
  ]);

  // Not part of the card's wording, but brief rule 4: the same answer again returns the saved reply.
  const callsBefore = inputs.length;
  const again = await answer(base, id, 7, "More levels like the first ones.");
  console.log(`same answer posted again: model calls before ${callsBefore}, after ${inputs.length}`);
  assert.equal(again.json.agent.text, CLOSING_LINE);
  assert.equal(inputs.length, callsBefore);
});

// Starts checks/fake_server.ts as its own node process (not through npm, so kill() stops the server).
async function startServer(port: number) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "fake_server.ts")],
    { env: { ...process.env, DATABASE_URL: urlFor(CHECK_DB), PORT: String(port) } },
  );
  const modelInputs: { role: string; content: unknown }[][] = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line.startsWith("MODEL_INPUT ")) modelInputs.push(JSON.parse(line.slice("MODEL_INPUT ".length)));
      if (line.startsWith("LISTENING")) child.emit("listening");
    }
  });
  await Promise.race([
    once(child, "listening"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("fake server did not start")), 15000)),
  ]);
  console.log(`server process started, pid ${child.pid}`);
  return { child, modelInputs };
}

async function stopServer(server: Awaited<ReturnType<typeof startServer>>) {
  server.child.kill();
  await once(server.child, "exit");
  console.log(`server process ${server.child.pid} stopped`);
}

await check("2. Stop and restart the server after question 1. The interview continues at question 2 with its full history", async () => {
  const port = 3078;
  const url = `http://127.0.0.1:${port}`;
  const first = await startServer(port);
  const id = await startInterview(url);
  const reply1 = await answer(url, id, 1, "Chaining the blocks.");
  await stopServer(first);

  const second = await startServer(port);
  const reply2 = await answer(url, id, 3, "The level 4 timer.");
  await stopServer(second);

  const seen = second.modelInputs[0].slice(1).map((m) => [m.role, m.content]); // after the opening line
  console.log(`model input after the restart: ${JSON.stringify(seen)}`);
  assert.notEqual(second.child.pid, first.child.pid);
  assert.equal(reply1.json.agent.text, GUIDE[1]);
  assert.deepEqual(seen, [
    ["assistant", GUIDE[0]],
    ["user", "Chaining the blocks."],
    ["assistant", GUIDE[1]],
    ["user", "The level 4 timer."],
  ]);
  assert.equal(reply2.json.agent.text, GUIDE[2]);
});

await check("3. A refused second follow-up reaches the model as a tool error, and the interview still ends correctly", async () => {
  inputs.length = 0;
  const id = await startInterview(base);
  await answer(base, id, 1, "Combos. #more"); // first follow-up: accepted
  const after = await answer(base, id, 3, "Long combos feel great. #more"); // second follow-up: refused

  // The model input that answers the refused call: [..., assistant(tool_use), user(tool_result)].
  const refused = inputs.find((input) => {
    const last = input.messages[input.messages.length - 1];
    return Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result" && b.is_error);
  });
  assert.ok(refused, "no model input contained a tool error");
  const call = (refused.messages[refused.messages.length - 2].content as any[]).find((b) => b.type === "tool_use");
  const result = (refused.messages[refused.messages.length - 1].content as any[])[0];
  console.log(`refused call: ${JSON.stringify({ name: call.name, id: call.id })}`);
  console.log(`what the model received next: ${JSON.stringify(result)}`);
  assert.equal(call.name, "ask_followup");
  assert.equal(result.type, "tool_result");
  assert.equal(result.tool_use_id, call.id);
  assert.equal(result.is_error, true);
  assert.equal(after.json.agent.text, GUIDE[1]); // after the refusal, the model moved on

  await answer(base, id, 5, "Level 4.");
  const last = await answer(base, id, 7, "More levels.");
  const turns = await agentTurns(id);
  const tools = await toolCalls(id);
  console.log(`agent turns: ${JSON.stringify(turns.map((t) => t.text))}`);
  console.log(`tool calls: ${JSON.stringify(tools)}`);
  assert.deepEqual(turns.map((t) => t.text), [GUIDE[0], FOLLOWUP, GUIDE[1], GUIDE[2], CLOSING_LINE]);
  assert.deepEqual(tools, ["ask_followup", "ask_followup (refused)", "next_question", "next_question", "end_interview"]);
  assert.equal(last.json.status, "completed");
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.every((r) => r.startsWith("PASS")) ? 0 : 1;
