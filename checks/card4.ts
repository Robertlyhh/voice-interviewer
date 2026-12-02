// Card 4 checks: theme analysis. Fake model, fake analyst, throwaway database
// voice_interviewer_check, which this script drops and creates again.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import type { Analyst, ProposedTheme } from "../src/model.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { fakeAnalyst } from "./fake_analyst.ts";
import { fakeModel } from "./fake_model.ts";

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

const admin = createPool(urlFor("postgres"));
await admin.query(`drop database if exists ${CHECK_DB} with (force)`);
await admin.query(`create database ${CHECK_DB}`);
await admin.end();
const pool = createPool(urlFor(CHECK_DB));
await migrate(pool);
await seed(pool);

// The fake analyst, with extra themes a check can set and a switch to make it fail.
let extra: ProposedTheme[] = [];
let failing = false;
const analyst: Analyst = {
  async analyze(input) {
    if (failing) throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    return fakeAnalyst(extra).analyze(input);
  },
};
const app = buildApp(pool, { model: fakeModel(), analyst });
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

async function call(method: "GET" | "POST", route: string, body?: unknown) {
  const res = await fetch(base + route, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json();
  const shown = route.replace(/[0-9a-f-]{36}/, ":id");
  console.log(`${method} ${shown} ${body === undefined ? "" : JSON.stringify(body) + " "}-> ${res.status} ${JSON.stringify(json).slice(0, 140)}`);
  return { status: res.status, json };
}

// One interview through the real routes: the first question, then one answer per guide question.
async function interview(firstName: string, answers: string[]): Promise<string> {
  const created = await call("POST", "/interviews", { study_id: STUDY, first_name: firstName, consent: true });
  const id = created.json.id;
  await call("POST", `/interviews/${id}/first-question`, {});
  for (const [i, text] of answers.entries()) {
    await call("POST", `/interviews/${id}/answers`, { seq: 1 + 2 * i, text });
  }
  return id;
}

async function turnAt(interviewId: string, seq: number): Promise<{ id: string; text: string }> {
  const { rows } = await pool.query("select id, text from turns where interview_id = $1 and seq = $2", [interviewId, seq]);
  return rows[0];
}

// The study's saved themes and quotes, in a fixed order, to compare two runs.
async function snapshot() {
  const { rows } = await pool.query(
    `select th.label, tt.turn_id, tt.quote
       from themes th join turn_themes tt on tt.theme_id = th.id
      where th.study_id = $1
      order by th.label, tt.turn_id`,
    [STUDY],
  );
  return rows;
}

console.log("\n=== Setup: two completed interviews and one still live (fake model)");
const doneA = await interview("Ana", ["I liked the chain combos a lot.", "Level 7 confused me at first.", "More levels would bring me back."]);
const doneB = await interview("Ben", ["The music was my favourite part.", "I got stuck on the boss fight.", "A daily challenge would help."]);
const live = await interview("Cy", ["An answer from an interview that is still live."]);
const statuses = await pool.query("select status, count(*)::int as n from interviews group by status order by status");
console.log(`interviews: ${JSON.stringify(statuses.rows)}`);

// Three quotes the server must refuse, next to one it must keep.
const answerA1 = await turnAt(doneA, 1);
const questionA0 = await turnAt(doneA, 0); // the interviewer's first question
const liveAnswer = await turnAt(live, 1);
extra = [
  { label: "Made up", quotes: [{ turn_id: Number(answerA1.id), quote: "This was never said." }] },
  {
    label: "Mixed sources",
    quotes: [
      { turn_id: Number(answerA1.id), quote: "chain combos" }, // in the answer: kept
      { turn_id: Number(questionA0.id), quote: questionA0.text }, // the interviewer's line: refused
      { turn_id: Number(liveAnswer.id), quote: liveAnswer.text }, // an interview still live: refused
    ],
  },
];
let firstRun: { status: number; json: any } = { status: 0, json: {} };

await check("1. Every theme links to turn ids", async () => {
  firstRun = await call("POST", `/studies/${STUDY}/analysis`, {});
  assert.equal(firstRun.status, 200);
  const { rows } = await pool.query(
    `select th.label, count(tt.turn_id)::int as links
       from themes th left join turn_themes tt on tt.theme_id = th.id
      where th.study_id = $1 group by th.label order by th.label`,
    [STUDY],
  );
  console.log(`themes and their linked answers: ${JSON.stringify(rows)}`);
  // Every linked turn must be a participant's answer in a completed interview of this study.
  const wrong = await pool.query(
    `select count(*)::int as n
       from themes th
       join turn_themes tt on tt.theme_id = th.id
       join turns t on t.id = tt.turn_id
       join interviews i on i.id = t.interview_id
      where th.study_id = $1
        and (t.speaker <> 'participant' or i.status <> 'completed' or i.study_id <> th.study_id)`,
    [STUDY],
  );
  console.log(`links to anything but a completed interview's answer: ${wrong.rows[0].n}`);
  assert.ok(rows.length > 0, "at least one theme");
  assert.ok(rows.every((r) => r.links >= 1), "every theme has at least one linked turn");
  assert.equal(wrong.rows[0].n, 0);
});

await check("2. Every theme has at least one real quote", async () => {
  // A real quote is found word for word in the answer it links to.
  const notInAnswer = await pool.query(
    `select count(*)::int as n
       from themes th join turn_themes tt on tt.theme_id = th.id join turns t on t.id = tt.turn_id
      where th.study_id = $1 and position(tt.quote in t.text) = 0`,
    [STUDY],
  );
  const madeUp = await pool.query("select count(*)::int as n from themes where study_id = $1 and label = 'Made up'", [STUDY]);
  const mixed = await pool.query(
    `select tt.turn_id from themes th join turn_themes tt on tt.theme_id = th.id
      where th.study_id = $1 and th.label = 'Mixed sources'`,
    [STUDY],
  );
  console.log(`quotes not found in their answer: ${notInAnswer.rows[0].n}`);
  console.log(`refused in the first run: ${firstRun.json.refused}`);
  console.log(`"Made up" saved: ${madeUp.rows[0].n}; "Mixed sources" links: ${JSON.stringify(mixed.rows.map((r) => r.turn_id))}`);
  assert.equal(notInAnswer.rows[0].n, 0);
  assert.equal(firstRun.json.refused, 3); // made up, the interviewer's line, the live interview
  assert.equal(madeUp.rows[0].n, 0); // its only quote was refused, so the theme is not saved
  assert.deepEqual(mixed.rows.map((r) => r.turn_id), [answerA1.id]);
});

await check("3. Running the analysis twice does not duplicate themes", async () => {
  const before = await snapshot();
  const second = await call("POST", `/studies/${STUDY}/analysis`, {});
  const after = await snapshot();
  const runs = await pool.query("select status from analysis_runs where study_id = $1 order by id", [STUDY]);
  const labels = new Set(after.map((r) => r.label));
  console.log(`themes before: ${new Set(before.map((r) => r.label)).size}, after: ${labels.size}`);
  console.log(`links before: ${before.length}, after: ${after.length}; runs: ${JSON.stringify(runs.rows.map((r) => r.status))}`);
  assert.equal(second.status, 200);
  assert.deepEqual(after, before);
  assert.deepEqual(runs.rows.map((r) => r.status), ["saved", "saved"]);
});

await check("Analysis route rules", async () => {
  const before = await snapshot();
  const unknown = await call("POST", "/studies/00000000-0000-4000-8000-0000000000ff/analysis", {});
  const malformed = await call("POST", "/studies/not-a-uuid/analysis", {});
  const empty = await pool.query("insert into studies (title, goal) values ('Empty', 'No interviews yet.') returning id");
  const noInterviews = await call("POST", `/studies/${empty.rows[0].id}/analysis`, {});
  failing = true;
  const failed = await call("POST", `/studies/${STUDY}/analysis`, {});
  failing = false;
  const lastRun = await pool.query(
    "select status, payload->>'error' as error from analysis_runs where study_id = $1 order by id desc limit 1",
    [STUDY],
  );
  const listed = await call("GET", `/studies/${STUDY}/themes`);
  console.log(`last run: ${JSON.stringify(lastRun.rows[0])}; themes listed: ${listed.json.themes?.length}`);
  assert.equal(unknown.status, 404);
  assert.equal(malformed.status, 400);
  assert.equal(noInterviews.status, 409);
  assert.equal(failed.status, 502);
  assert.deepEqual(lastRun.rows[0], { status: "failed", error: "APIConnectionError" });
  assert.deepEqual(await snapshot(), before); // a failed run leaves the saved themes as they were
  assert.equal(listed.status, 200);
  assert.equal(listed.json.themes.length, new Set(before.map((r) => r.label)).size);
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
