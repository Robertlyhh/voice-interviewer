// Card 8a checks: hands-free end of turn. Check 1 runs the page's own turn logic
// (public/turn_taking.js) on scripted timelines; check 2 runs the server and pages; check 3 is a
// spoken run with a person at the microphone, so it is reported as UNKNOWN here.
// Fake model, throwaway database voice_interviewer_check, which this script drops and creates again.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { fakeModel } from "./fake_model.ts";

// The same file the browser loads. A computed path, so TypeScript does not need its types.
const tt: any = await import(new URL("../public/turn_taking.js", import.meta.url).href);

const CHECK_DB = "voice_interviewer_check";
const STUDY = CHAIN_BREAKER_STUDY_ID;

function urlFor(database: string): string {
  const url = new URL(databaseUrl());
  url.pathname = `/${database}`;
  return url.toString();
}
if (new URL(databaseUrl()).pathname === `/${CHECK_DB}`) {
  throw new Error(`DATABASE_URL names ${CHECK_DB}, which this script drops. Point it elsewhere.`);
}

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

await check("1. The silence logic decides the end of a turn correctly", async () => {
  // A pause shorter than the wait (1200 ms < 1500 ms) does not end the turn.
  const pause = tt.newTurn(1500);
  tt.listen(pause);
  tt.heard(pause, "I liked", 1000);
  const duringPause = tt.due(pause, 2100);
  tt.heard(pause, "I liked the levels", 2200);
  const shortAfter = tt.due(pause, 3699);
  const onTime = tt.due(pause, 3700); // 1500 ms after the last new words
  console.log(`pause of 1200 ms: due during it ${duringPause}; 1499 ms after the last words ${shortAfter}; 1500 ms after ${onTime}`);
  assert.equal(duringPause, false);
  assert.equal(shortAfter, false);
  assert.equal(onTime, true);

  // Unfinished words alone (only spaces so far) never end the turn with an empty answer.
  const empty = tt.newTurn(1500);
  tt.listen(empty);
  tt.heard(empty, "   ", 500);
  const emptyDue = tt.due(empty, 60_000);
  console.log(`only spaces heard: due after 60 s ${emptyDue}`);
  assert.equal(emptyDue, false);

  // Nothing is heard while the voice speaks (the microphone is off until listen()).
  const speaking = tt.newTurn(1500);
  tt.heard(speaking, "the page's own voice", 300);
  const heardWhileSpeaking = speaking.text;
  tt.listen(speaking);
  tt.heard(speaking, "my answer", 400);
  console.log(`words while the voice speaks: "${heardWhileSpeaking}"; after the microphone opens: "${speaking.text}"`);
  assert.equal(heardWhileSpeaking, "");
  assert.equal(speaking.text, "my answer");

  // A recognizer that stops by itself: the page joins the words of both sessions and counts the restart.
  const joined = tt.joinWords("I liked the", "chain combos");
  tt.restarted(pause);
  console.log(`words kept across a restart: "${joined}"; joined with nothing before: "${tt.joinWords("", "only now")}"`);
  assert.equal(joined, "I liked the chain combos");
  assert.equal(tt.joinWords("", "only now"), "only now");

  // The turn ends once; the logged fields are named and marked hands-free.
  const first = tt.end(pause, "silence");
  const second = tt.end(pause, "button");
  const summary = tt.summary(pause);
  console.log(`end: first ${first}, second ${second}; logged fields ${JSON.stringify(summary)}`);
  assert.equal(first, true);
  assert.equal(second, false);
  assert.deepEqual(summary, { mode: "hands-free", ended_by: "silence", silence_ms: 1500, max_gap_ms: 1200, restarts: 1 });

  // The fallback for a missing voice end, and the silence wait from the link.
  const links = ["?silence=2000", "?silence=99", "?silence=abc", ""].map((s) => tt.silenceFromLink(s));
  console.log(`voice fallback for 3 words: ${tt.voiceFallbackMs("one two three")} ms; silence from links: ${JSON.stringify(links)}`);
  assert.equal(tt.voiceFallbackMs("one two three"), 3 * 450 + 3000);
  assert.deepEqual(links, [2000, 4000, 4000, 4000]); // 4000 ms: the default, set from measured pauses
});

// Check 2 needs the server and a database.
const admin = createPool(urlFor("postgres"));
await admin.query(`drop database if exists ${CHECK_DB} with (force)`);
await admin.query(`create database ${CHECK_DB}`);
await admin.end();
const pool = createPool(urlFor(CHECK_DB));
await migrate(pool);
await seed(pool);
const app = buildApp(pool, { model: fakeModel() });
const base = await app.listen({ port: 0, host: "127.0.0.1" });

async function call(method: "GET" | "POST", route: string, body?: unknown) {
  const res = await fetch(base + route, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const type = res.headers.get("content-type") ?? "";
  const json: any = type.includes("json") ? JSON.parse(text) : null;
  const shown = route.replace(/[0-9a-f-]{36}/, ":id");
  console.log(`${method} ${shown} ${body === undefined ? "" : JSON.stringify(body).slice(0, 150) + " "}-> ${res.status} ${json ? JSON.stringify(json).slice(0, 100) : `${type}, ${text.length} characters`}`);
  return { status: res.status, json, text, type };
}

// An interview with one answer (seq 1), so a timing has a turn to belong to.
async function answered(): Promise<string> {
  const { json } = await call("POST", "/interviews", { study_id: STUDY, first_name: "Tester", consent: true });
  await call("POST", `/interviews/${json.id}/first-question`, {});
  await call("POST", `/interviews/${json.id}/answers`, { seq: 1, text: "An answer." });
  return json.id;
}

async function payloadOf(interviewId: string, kind: string) {
  const { rows } = await pool.query(
    "select e.payload, e.latency_ms from agent_events e join turns t on t.id = e.turn_id where e.interview_id = $1 and t.seq = 1 and e.kind = $2",
    [interviewId, kind],
  );
  return rows[0];
}

await check("2. The server and pages support hands-free, and push-to-talk stays the default", async () => {
  const script = await call("GET", "/turn_taking.js");
  const echo = await call("GET", "/echo-check");
  const page = await call("GET", `/interview/${STUDY}`);
  const box = /<input type="checkbox" id="hands-free"[^>]*>/.exec(page.text)?.[0] ?? "";
  console.log(`hands-free switch on the page: ${box}`);
  assert.equal(script.status, 200);
  assert.ok(script.type.startsWith("text/javascript") && script.text.includes("export function due"), "the turn logic, as JavaScript");
  assert.equal(echo.status, 200);
  assert.ok(echo.text.includes('id="run"') && echo.text.includes("Speaker test"), "the speaker test page");
  assert.equal(box, '<input type="checkbox" id="hands-free">', "a hands-free switch, off by default");
  assert.ok(page.text.includes("anything said near it may be sent as your answer"), "the consent wording for hands-free");

  // A hands-free answer's timing keeps its named fields.
  const hands = await answered();
  const handsFreeTiming = { seq: 1, kind: "stt", latency_ms: 1620, on_device: false, mode: "hands-free", ended_by: "silence", silence_ms: 1500, max_gap_ms: 900, restarts: 1 };
  const saved = await call("POST", `/interviews/${hands}/timings`, handsFreeTiming);
  const handsTts = await call("POST", `/interviews/${hands}/timings`, { seq: 1, kind: "tts", latency_ms: 110, mode: "hands-free" });
  const handsRow = await payloadOf(hands, "stt");
  const handsTtsRow = await payloadOf(hands, "tts");
  console.log(`hands-free stt payload: ${JSON.stringify(handsRow.payload)}, latency ${handsRow.latency_ms}; tts payload: ${JSON.stringify(handsTtsRow.payload)}`);
  assert.equal(saved.status, 200);
  assert.equal(handsTts.status, 200);
  assert.deepEqual(handsRow.payload, { source: "browser", on_device: false, mode: "hands-free", ended_by: "silence", silence_ms: 1500, max_gap_ms: 900, restarts: 1 });
  assert.deepEqual(handsTtsRow.payload, { source: "browser", on_device: null, mode: "hands-free" });

  // A push-to-talk timing keeps exactly its old shape.
  const push = await answered();
  await call("POST", `/interviews/${push}/timings`, { seq: 1, kind: "stt", latency_ms: 90, on_device: false });
  const pushRow = await payloadOf(push, "stt");
  console.log(`push-to-talk stt payload: ${JSON.stringify(pushRow.payload)}`);
  assert.deepEqual(pushRow.payload, { source: "browser", on_device: false });

  // Values outside the rules are refused.
  const bad = await Promise.all([
    call("POST", `/interviews/${push}/timings`, { ...handsFreeTiming, ended_by: "maybe" }),
    call("POST", `/interviews/${push}/timings`, { ...handsFreeTiming, silence_ms: -1 }),
    call("POST", `/interviews/${push}/timings`, { ...handsFreeTiming, mode: "push-to-talk" }),
  ]);
  assert.deepEqual(bad.map((r) => r.status), [400, 400, 400]);
});

console.log("\n=== 3. A spoken hands-free run, and the speaker test");
console.log("manual: needs a person at the microphone. The results are in the README's measured numbers.");
results.push("UNKNOWN  3. A spoken hands-free run, and the speaker test (manual)");

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
