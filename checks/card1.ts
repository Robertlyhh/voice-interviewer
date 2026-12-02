// Card 1 checks. They run on a throwaway database, voice_interviewer_check,
// which this script drops and creates again at the start of every run.
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";

const CHECK_DB = "voice_interviewer_check";

// Same server and login as DATABASE_URL, with another database name.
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
const app = buildApp(pool, { rawTurns: true }); // the Card 1 checks use the raw turns route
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

async function tableNames(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(
    `select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`,
  );
  return rows.map((r) => r.table_name);
}

// Every column and constraint in the public schema, plus the migration records.
async function schemaState(pool: Pool) {
  const columns = await pool.query(
    `select table_name, column_name, data_type, is_nullable, column_default
       from information_schema.columns where table_schema = 'public'
      order by table_name, ordinal_position`,
  );
  const constraints = await pool.query(
    `select conrelid::regclass::text as table_name, conname, pg_get_constraintdef(oid) as definition
       from pg_constraint where connamespace = 'public'::regnamespace
      order by 1, 2`,
  );
  const migrations = await pool.query(
    "select name, applied_at::text from schema_migrations order by name",
  );
  return { columns: columns.rows, constraints: constraints.rows, migrations: migrations.rows };
}

await check("1. The migration runs on an empty database, and a second run changes nothing", async () => {
  const before = await tableNames(pool);
  console.log(`tables before the first run: ${before.length}`);
  assert.equal(before.length, 0);

  const firstRun = await migrate(pool);
  const afterFirst = await schemaState(pool);
  console.log(`first run applied: ${JSON.stringify(firstRun)}`);
  console.log(`tables after the first run: ${(await tableNames(pool)).join(", ")}`);
  console.log(
    `columns: ${afterFirst.columns.length}, constraints: ${afterFirst.constraints.length}, ` +
      `migration records: ${JSON.stringify(afterFirst.migrations)}`,
  );
  assert.deepEqual(firstRun, ["001_initial_schema.sql", "002_theme_quotes.sql"]); // 002 added in Card 4

  const secondRun = await migrate(pool);
  const afterSecond = await schemaState(pool);
  console.log(`second run applied: ${JSON.stringify(secondRun)}`);
  console.log(
    `columns: ${afterSecond.columns.length}, constraints: ${afterSecond.constraints.length}, ` +
      `migration records: ${JSON.stringify(afterSecond.migrations)}`,
  );
  assert.deepEqual(secondRun, []);
  assert.deepEqual(afterSecond, afterFirst);
  console.log("columns, constraints and migration records are identical after the second run");
});

await seed(pool);
const base = await app.listen({ port: 0, host: "127.0.0.1" });

async function send(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json();
  console.log(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return { status: res.status, json };
}

async function startInterview(firstName: string): Promise<string> {
  const res = await send("POST", "/interviews", {
    study_id: CHAIN_BREAKER_STUDY_ID,
    first_name: firstName,
    consent: true,
  });
  assert.equal(res.status, 201);
  return res.json.id;
}

await check("2. Posting the same turn twice leaves one row", async () => {
  const id = await startInterview("Tester");
  const turn = { seq: 0, speaker: "agent", text: "What did you enjoy most?", question_position: 1 };
  const first = await send("POST", `/interviews/${id}/turns`, turn);
  const second = await send("POST", `/interviews/${id}/turns`, turn);
  const { rows } = await pool.query(
    "select count(*)::int as n from turns where interview_id = $1",
    [id],
  );
  console.log(`rows in turns for this interview: ${rows[0].n}`);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(rows[0].n, 1);
});

await check("3. The transcript endpoint returns the turns in order", async () => {
  const id = await startInterview("Tester");
  // Posted out of order (2, 0, 1), so the check fails if the endpoint does not sort by seq.
  const posted = [
    { seq: 2, speaker: "agent", text: "Where did you get stuck or confused?", question_position: 2 },
    { seq: 0, speaker: "agent", text: "What did you enjoy most?", question_position: 1 },
    { seq: 1, speaker: "participant", text: "Breaking the long chains.", question_position: 1 },
  ];
  for (const turn of posted) {
    assert.equal((await send("POST", `/interviews/${id}/turns`, turn)).status, 201);
  }
  const transcript = await send("GET", `/interviews/${id}/transcript`);
  const seqs = transcript.json.turns.map((t: { seq: number }) => t.seq);
  const texts = transcript.json.turns.map((t: { text: string }) => t.text);
  console.log(`seq order returned: ${JSON.stringify(seqs)}`);
  assert.equal(transcript.status, 200);
  assert.deepEqual(seqs, [0, 1, 2]);
  assert.deepEqual(texts, [posted[1].text, posted[2].text, posted[0].text]);
});

await app.close();
await pool.end();
console.log(`\n${results.join("\n")}`);
process.exitCode = results.every((r) => r.startsWith("PASS")) ? 0 : 1;
