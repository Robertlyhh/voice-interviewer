// Card 5a checks: studies and participant links. Fake model, throwaway database
// voice_interviewer_check, which this script drops and creates again.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import { CLOSING_LINE } from "../src/tools.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { seed } from "../src/seed.ts";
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

const app = buildApp(pool, { model: fakeModel() });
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

async function counts() {
  const { rows } = await pool.query(
    "select (select count(*)::int from studies) as studies, (select count(*)::int from guide_questions) as questions",
  );
  return rows[0];
}

const guide = ["Which puzzle did you like best?", "Which hint did you need?", "What would you change first?"];
let studyId = "";

await check("1. A new study's interview follows its own guide", async () => {
  const created = await call("POST", "/studies", { title: "Puzzle app test", goal: "Learn which puzzles work.", questions: guide });
  assert.equal(created.status, 201);
  studyId = created.json.id;
  const saved = await pool.query("select position, text from guide_questions where study_id = $1 order by position", [studyId]);
  console.log(`saved guide: ${JSON.stringify(saved.rows)}`);
  assert.deepEqual(saved.rows, guide.map((text, i) => ({ position: i + 1, text })));

  // A scripted interview on the new study: three answers, through the real routes.
  const interview = await call("POST", "/interviews", { study_id: studyId, first_name: "Tester", consent: true });
  const id = interview.json.id;
  const spoken = [(await call("POST", `/interviews/${id}/first-question`, {})).json.text];
  let status = "";
  for (const seq of [1, 3, 5]) {
    const reply = await call("POST", `/interviews/${id}/answers`, { seq, text: `Answer ${seq}.` });
    spoken.push(reply.json.agent.text);
    status = reply.json.status;
  }
  console.log(`the agent said, in order: ${JSON.stringify(spoken)}; status: ${status}`);
  assert.deepEqual(spoken, [...guide, CLOSING_LINE]);
  assert.equal(status, "completed");
});

await check("2. A participant link opens that study's page, and its interview belongs to that study", async () => {
  const listed = await call("GET", "/studies");
  const entry = listed.json.studies.find((s: any) => s.id === studyId);
  const page = await call("GET", entry.link);
  const study = await call("GET", `/studies/${studyId}`);
  const started = await call("POST", "/interviews", { study_id: studyId, first_name: "Linked", consent: true });
  const row = await pool.query("select study_id from interviews where id = $1", [started.json.id]);
  const unknown = await call("GET", "/interview/00000000-0000-4000-8000-0000000000ff");
  const malformed = await call("GET", "/interview/not-a-uuid");
  const home = await call("GET", "/");
  console.log(`link: ${entry.link.replace(/[0-9a-f-]{36}/, ":id")}; the interview's study is the new study: ${row.rows[0].study_id === studyId}`);
  assert.equal(entry.link, `/interview/${studyId}`);
  assert.equal(page.status, 200);
  assert.ok(page.type.startsWith("text/html") && page.text.includes('id="start"'), "the interview page");
  assert.deepEqual(study.json, { id: studyId, title: "Puzzle app test", goal: "Learn which puzzles work.", question_count: 3 });
  assert.equal(row.rows[0].study_id, studyId);
  assert.equal(unknown.status, 404);
  assert.equal(malformed.status, 400);
  assert.equal(home.status, 200);
  assert.ok(home.text.includes('id="new"'), "the home address is the researcher page");
});

await check("3. A study that breaks the rules is refused, and nothing is saved", async () => {
  const before = await counts();
  const ok = { title: "Valid title", goal: "A valid goal.", questions: ["One question?"] };
  const bad = [
    { ...ok, questions: [] }, // no questions
    { ...ok, questions: ["1?", "2?", "3?", "4?", "5?", "6?"] }, // too many
    { ...ok, questions: ["A question?", "   "] }, // an empty question
    { ...ok, questions: ["x".repeat(301)] }, // a question too long
    { ...ok, title: "   " }, // a title of only spaces
    { title: ok.title, questions: ok.questions }, // no goal
  ];
  const statuses: number[] = [];
  for (const body of bad) statuses.push((await call("POST", "/studies", body)).status);
  const after = await counts();
  console.log(`statuses: ${JSON.stringify(statuses)}; before: ${JSON.stringify(before)}; after: ${JSON.stringify(after)}`);
  assert.deepEqual(statuses, bad.map(() => 400));
  assert.deepEqual(after, before);
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
