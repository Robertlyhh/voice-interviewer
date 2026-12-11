// Card 10 checks: push to talk keeps the answer when the browser's recognizer ends a session by itself
// while the button is held. Check 1 runs the page's own rule (public/turn_taking.js) on scripted
// sessions; check 2a runs the server and the page's files. Check 2b, the page with a stand-in
// recognizer, is the builder's run in a browser (its script is not part of the repository), and check 3 is a spoken run with a
// person at the microphone, so both are reported as UNKNOWN here.
// Fake model, throwaway database voice_interviewer_check, which this script drops and creates again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { fakeModel } from "./fake_model.ts";

// The same file the browser loads. A computed path, so TypeScript does not need its types.
const tt: any = await import(new URL("../public/turn_taking.js", import.meta.url).href);
const pageFile = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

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

// One spoken answer, as the page handles it, with the page's own rule. Each event is one of:
// words (the current session's text so far), error, end (the current session ends) and release.
// After a send or a stop, the answer is over and later events change nothing.
type Event = { words: string } | { error: string } | "end" | "release";
function speak(events: Event[]) {
  const a = { held: true, earlier: "", box: "", error: null as string | null, restarts: 0, sent: [] as string[], notes: [] as string[], over: false };
  for (const event of events) {
    if (a.over) break;
    if (event === "release") a.held = false;
    else if (event === "end") {
      const next = tt.pushToTalkAfterEnd({ held: a.held, error: a.error, restarts: a.restarts });
      if (next === "restart") {
        a.earlier = a.box;
        a.restarts += 1;
        a.error = null; // a new session
      } else if (next === "stop") {
        a.notes.push(`stopped: ${a.error ?? "restarts"}`);
        a.over = true;
      } else if (next === "send") {
        if (a.error) a.notes.push(`error: ${a.error}`);
        if (a.box.trim()) a.sent.push(a.box);
        a.over = true;
      } else a.over = true; // any other answer: the answer is lost, as before Card 10
    } else if ("words" in event) a.box = a.earlier ? tt.joinWords(a.earlier, event.words) : event.words;
    else a.error = event.error;
  }
  return a;
}
function shown(a: ReturnType<typeof speak>): string {
  return `sent ${JSON.stringify(a.sent)}, box "${a.box}", restarts ${a.restarts}, notes ${JSON.stringify(a.notes)}`;
}

await check("1. While the button is held, a session that ends by itself is followed by a new one, and the answer is sent once", async () => {
  // A normal press and release: one session, one send, as before Card 10.
  const normal = speak([{ words: "I like the levels" }, "release", "end"]);
  console.log(`normal: ${shown(normal)}`);
  assert.deepEqual(normal.sent, ["I like the levels"]);
  assert.equal(normal.restarts, 0);
  assert.deepEqual(normal.notes, []);

  // The session ends by itself after its first words: a new session, the words kept and joined.
  const ended = speak([{ words: "I like" }, "end", { words: "the levels" }, "release", "end"]);
  console.log(`ends by itself while held: ${shown(ended)}`);
  assert.deepEqual(ended.sent, ["I like the levels"]);
  assert.equal(ended.restarts, 1);
  assert.deepEqual(ended.notes, []);

  // no-speech before any words, while held: a new session with no note.
  const silent = speak([{ error: "no-speech" }, "end", { words: "I like the levels" }, "release", "end"]);
  console.log(`no-speech while held: ${shown(silent)}`);
  assert.deepEqual(silent.sent, ["I like the levels"]);
  assert.equal(silent.restarts, 1);
  assert.deepEqual(silent.notes, []);

  // An error that ends voice, while held: the answer stops, the words stay, nothing is sent, even at the release.
  const stopped = speak([{ words: "I like" }, { error: "network" }, "end", "release", "end"]);
  console.log(`network while held: ${shown(stopped)}`);
  assert.deepEqual(stopped.sent, []);
  assert.equal(stopped.box, "I like");
  assert.deepEqual(stopped.notes, ["stopped: network"]);

  // The release comes while the new session is starting: still one send.
  const quick = speak([{ words: "I like" }, "end", "release", "end", "end"]);
  console.log(`release while a new session starts: ${shown(quick)}`);
  assert.deepEqual(quick.sent, ["I like"]);
  assert.equal(quick.restarts, 1);

  // After the release, errors are shown as before, and what was heard is still sent.
  const late = speak([{ words: "I like the levels" }, "release", { error: "network" }, "end"]);
  console.log(`network after the release: ${shown(late)}`);
  assert.deepEqual(late.sent, ["I like the levels"]);
  assert.deepEqual(late.notes, ["error: network"]);

  // The cap: 50 new sessions are allowed; the 51st end while held stops the answer.
  const many = speak([{ words: "I like" }, ...Array<Event>(51).fill("end")]);
  console.log(`51 ends while held: ${shown(many)}`);
  assert.equal(many.restarts, 50);
  assert.deepEqual(many.notes, ["stopped: restarts"]);
  assert.equal(tt.MAX_RESTARTS, 50);

  // The rule itself, for every error: the ones that end voice stop; the others start a new session.
  const held = (error: string | null) => tt.pushToTalkAfterEnd({ held: true, error, restarts: 0 });
  const stopping = tt.VOICE_STOPPING_ERRORS.map(held);
  const others = [null, "no-speech", "aborted"].map(held);
  const released = [null, "network", "no-speech"].map((error) => tt.pushToTalkAfterEnd({ held: false, error, restarts: 0 }));
  console.log(`held, errors that end voice: ${JSON.stringify(stopping)}; held, others: ${JSON.stringify(others)}; released: ${JSON.stringify(released)}`);
  assert.ok(stopping.every((next: string) => next === "stop"));
  assert.deepEqual(others, ["restart", "restart", "restart"]);
  assert.deepEqual(released, ["send", "send", "send"]);

  // The same list and cap as hands-free's, in the page.
  const handsFreeList = /const FATAL_ERRORS = (\[[^\]]*\]);/.exec(pageFile)?.[1] ?? "";
  console.log(`hands-free's list in the page: ${handsFreeList}; its cap: ${pageFile.includes("turn.restarts < 50") ? 50 : "not found"}`);
  assert.deepEqual(JSON.parse(handsFreeList), tt.VOICE_STOPPING_ERRORS);
  assert.ok(pageFile.includes("turn.restarts < 50"));
});

// Check 2a needs the server and a database.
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
  const shownRoute = route.replace(/[0-9a-f-]{36}/, ":id");
  console.log(`${method} ${shownRoute} ${body === undefined ? "" : JSON.stringify(body).slice(0, 150) + " "}-> ${res.status} ${json ? JSON.stringify(json).slice(0, 100) : `${type}, ${text.length} characters`}`);
  return { status: res.status, json, text, type };
}

// An interview with one answer (seq 1), so a timing has a turn to belong to.
async function answered(): Promise<string> {
  const { json } = await call("POST", "/interviews", { study_id: STUDY, first_name: "Tester", consent: true });
  await call("POST", `/interviews/${json.id}/first-question`, {});
  await call("POST", `/interviews/${json.id}/answers`, { seq: 1, text: "An answer." });
  return json.id;
}

async function sttPayloadOf(interviewId: string) {
  const { rows } = await pool.query(
    "select e.payload from agent_events e join turns t on t.id = e.turn_id where e.interview_id = $1 and t.seq = 1 and e.kind = 'stt'",
    [interviewId],
  );
  return rows[0]?.payload;
}

await check("2a. The page uses the rule, and a push-to-talk answer's stt event keeps its restarts", async () => {
  const page = await call("GET", `/interview/${STUDY}`);
  const script = await call("GET", "/turn_taking.js");
  const uses = ['import("/turn_taking.js")', "rules.pushToTalkAfterEnd(", "restarts: spoken.restarts"].map((text) => page.text.includes(text));
  // One script holds both modes, and a second function of the same name silently replaces the first:
  // the builder's first browser run found push to talk calling hands-free's function that way.
  const names = [...page.text.matchAll(/^\s*(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]);
  const twice = names.filter((name, i) => names.indexOf(name) !== i);
  console.log(`the page loads the rule, uses it and logs restarts: ${JSON.stringify(uses)}; ${names.length} functions, names used twice: ${JSON.stringify(twice)}`);
  assert.equal(page.status, 200);
  assert.deepEqual(uses, [true, true, true]);
  assert.deepEqual(twice, []);
  assert.equal(script.status, 200);
  assert.ok(script.text.includes("export function pushToTalkAfterEnd"), "the rule, served to the page");

  // The page sends restarts with every spoken push-to-talk answer, 0 when there was no new session.
  const none = await answered();
  await call("POST", `/interviews/${none}/timings`, { seq: 1, kind: "stt", latency_ms: 95, on_device: false, restarts: 0 });
  const one = await answered();
  await call("POST", `/interviews/${one}/timings`, { seq: 1, kind: "stt", latency_ms: 88, on_device: false, restarts: 1 });
  const [nonePayload, onePayload] = [await sttPayloadOf(none), await sttPayloadOf(one)];
  console.log(`stt payloads: no new session ${JSON.stringify(nonePayload)}; one new session ${JSON.stringify(onePayload)}`);
  assert.deepEqual(nonePayload, { source: "browser", on_device: false, restarts: 0 });
  assert.deepEqual(onePayload, { source: "browser", on_device: false, restarts: 1 });

  // Values outside the rules are refused.
  const bad = await Promise.all([-1, 1001, 1.5].map((restarts) => call("POST", `/interviews/${none}/timings`, { seq: 1, kind: "stt", latency_ms: 95, restarts })));
  assert.deepEqual(bad.map((r) => r.status), [400, 400, 400]);
});

console.log("\n=== 2b. The page with a stand-in recognizer");
console.log("the builder's run in a browser, with stand-ins; its script is not part of the repository.");
results.push("UNKNOWN  2b. The page with a stand-in recognizer (the builder's run)");

console.log("\n=== 3. A spoken push-to-talk run");
console.log("manual: needs a person at the microphone.");
results.push("UNKNOWN  3. A spoken push-to-talk run (manual)");

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
