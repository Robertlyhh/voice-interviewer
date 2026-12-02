// Card 5b checks: the results page per study. Fake model, fake analyst, throwaway database
// voice_interviewer_check, which this script drops and creates again. The data it leaves there
// is what the browser run uses.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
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

const app = buildApp(pool, { model: fakeModel(), analyst: fakeAnalyst() });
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

// Sends a request and prints the status and the start of the reply (JSON or HTML).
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
  const reply = json ? JSON.stringify(json).slice(0, 140) : `${type}, ${text.length} characters`;
  console.log(`${method} ${shown} ${body === undefined ? "" : JSON.stringify(body).slice(0, 100) + " "}-> ${res.status} ${reply}`);
  return { status: res.status, json, text, type };
}

// One interview through the real routes: the first question, then the given answers.
async function interview(studyId: string, firstName: string, answers: string[]): Promise<string> {
  const created = await call("POST", "/interviews", { study_id: studyId, first_name: firstName, consent: true });
  const id = created.json.id;
  await call("POST", `/interviews/${id}/first-question`, {});
  for (const [i, text] of answers.entries()) {
    await call("POST", `/interviews/${id}/answers`, { seq: 1 + 2 * i, text });
  }
  return id;
}

console.log("\n=== Setup: two studies; completed and live interviews in each");
const other = (await call("POST", "/studies", { title: "Other study", goal: "Kept apart.", questions: ["Only question?"] })).json.id;
const ana = await interview(STUDY, "Ana", ["I liked the <b>chain</b> combos.", "Level 7 confused me.", "More levels."]);
const cy = await interview(STUDY, "Cy", ["Still going."]);
const dee = await interview(STUDY, "Dee", []);
const ben = await interview(other, "Ben", ["An answer in the other study."]);

await check("1. The interviews list is complete and belongs to its study", async () => {
  const mine = await call("GET", `/studies/${STUDY}/interviews`);
  const theirs = await call("GET", `/studies/${other}/interviews`);
  const unknown = await call("GET", "/studies/00000000-0000-4000-8000-0000000000ff/interviews");
  const shown = mine.json.interviews.map((i: any) => [i.first_name, i.status, i.answer_count, i.last_turn_at !== null]);
  console.log(`Chain Breaker: ${JSON.stringify(shown)}`);
  console.log(`Other study: ${JSON.stringify(theirs.json.interviews.map((i: any) => [i.first_name, i.status, i.answer_count]))}`);
  assert.deepEqual(mine.json.interviews.map((i: any) => i.id), [ana, cy, dee]); // each once, oldest first
  assert.deepEqual(shown, [["Ana", "completed", 3, true], ["Cy", "live", 1, true], ["Dee", "live", 0, true]]);
  assert.deepEqual(theirs.json.interviews.map((i: any) => i.id), [ben]);
  assert.equal(unknown.status, 404);
});

await check("2. A results link opens that study's results page, and the researcher page links to it", async () => {
  const listed = await call("GET", "/studies");
  const entries = listed.json.studies;
  const page = await call("GET", `/results/${STUDY}`);
  const unknown = await call("GET", "/results/00000000-0000-4000-8000-0000000000ff");
  const malformed = await call("GET", "/results/not-a-uuid");
  const home = await call("GET", "/");
  console.log(`results links: ${JSON.stringify(entries.map((s: any) => s.results.replace(/[0-9a-f-]{36}/, ":id")))}`);
  assert.ok(entries.every((s: any) => s.results === `/results/${s.id}`), "every study has its results link");
  assert.equal(page.status, 200);
  assert.ok(page.type.startsWith("text/html") && page.text.includes('id="interviews"'), "the results page");
  assert.equal(unknown.status, 404);
  assert.equal(malformed.status, 400);
  assert.ok(home.text.includes("study.results"), "the researcher page uses the results link");
});

await check("3. Each quote shows the interview it came from, and that interview belongs to the study", async () => {
  const analysis = await call("POST", `/studies/${STUDY}/analysis`, {});
  const listed = await call("GET", `/studies/${STUDY}/themes`);
  const quotes = listed.json.themes.flatMap((t: any) => t.quotes);
  // For each quote: the interview its turn belongs to, and that interview's study.
  const { rows } = await pool.query(
    `select t.id::text as turn_id, t.interview_id, i.study_id
       from turns t join interviews i on i.id = t.interview_id
      where t.id = any($1::bigint[])`,
    [quotes.map((q: any) => q.turn_id)],
  );
  const byTurn = new Map(rows.map((r) => [r.turn_id, r]));
  const wrong = quotes.filter((q: any) => {
    const turn = byTurn.get(q.turn_id);
    return !turn || turn.interview_id !== q.interview_id || turn.study_id !== STUDY;
  });
  console.log(`themes: ${listed.json.themes.length}, quotes: ${quotes.length}, from interviews: ${JSON.stringify([...new Set(quotes.map((q: any) => q.interview_id))].map((id) => (id === ana ? "Ana" : id)))}`);
  console.log(`quotes whose interview is wrong or from another study: ${wrong.length}`);
  assert.equal(analysis.status, 200);
  assert.ok(quotes.length > 0, "at least one quote");
  assert.equal(wrong.length, 0);
  assert.ok(quotes.every((q: any) => q.interview_id === ana), "only Ana's interview is completed");
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
