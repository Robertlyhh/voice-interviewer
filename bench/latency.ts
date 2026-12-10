// Latency benchmark (Card 7a): the same scripted interview, streamed and not streamed, alternating.
//   npm run bench         --real: the real model; needs ANTHROPIC_API_KEY; about $0.03 per interview
//   npm run bench:fake    --fake: the local stand-in API (checks/fake_api.ts); no key, no cost
// One of --real or --fake is required, so a lost argument never falls through to the paid mode.
// Option: --rounds N (default 3; each round runs one interview per mode).
// It uses its own throwaway database voice_interviewer_bench, and prints times and tool names only.
import type { Pool } from "pg";
import { buildApp } from "../src/app.ts";
import { createPool, databaseUrl } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { claudeModel, type Model } from "../src/model.ts";
import { CHAIN_BREAKER_STUDY_ID, seed } from "../src/seed.ts";
import { startFakeApi } from "../checks/fake_api.ts";

const BENCH_DB = "voice_interviewer_bench";
// Scripted answers, sent in order until the interview ends. Some are vague, to invite a follow-up.
const ANSWERS = [
  "It was fine.",
  "The later levels, I think. Something about the chains.",
  "Maybe.",
  "More levels, and a puzzle each day.",
  "Nothing else.",
  "That's all.",
];

export type Call = { round: number; mode: "streamed" | "not streamed"; first: boolean; tool: string; firstEventMs: number | null; firstWordMs: number | null; wholeMs: number };
export type Result = { calls: Call[]; summary: string[]; verdict: string; paired: string; timeline: string; failures: string[] };

const median = (values: number[]) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

async function freshDatabase(): Promise<Pool> {
  const url = (database: string) => {
    const u = new URL(databaseUrl());
    u.pathname = `/${database}`;
    return u.toString();
  };
  if (new URL(databaseUrl()).pathname === `/${BENCH_DB}`) throw new Error(`DATABASE_URL names ${BENCH_DB}, which the benchmark drops.`);
  const admin = createPool(url("postgres"));
  await admin.query(`drop database if exists ${BENCH_DB} with (force)`);
  await admin.query(`create database ${BENCH_DB}`);
  await admin.end();
  const pool = createPool(url(BENCH_DB));
  await migrate(pool);
  await seed(pool);
  return pool;
}

// One interview through the real routes, with the given model. Returns its interview id, and the
// error that stopped it, if one did: the calls made before it still count.
async function interview(pool: Pool, model: Model, fake: boolean): Promise<{ id: string | null; error: string | null }> {
  const app = buildApp(pool, { model });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const post = async (route: string, body: unknown) => {
    const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json: any = await res.json();
    if (!res.ok) throw new Error(`${route.replace(/[0-9a-f-]{36}/, ":id")}: ${res.status} ${json.error}`);
    return json;
  };
  let id: string | null = null;
  try {
    id = (await post("/interviews", { study_id: CHAIN_BREAKER_STUDY_ID, first_name: "Bench", consent: true })).id;
    let seq = (await post(`/interviews/${id}/first-question`, {})).seq + 1;
    for (const [i, answer] of ANSWERS.entries()) {
      // The stand-in asks a follow-up only for "#more"; the real model decides for itself.
      const text = fake && i === 0 ? `${answer} #more` : answer;
      const reply = await post(`/interviews/${id}/answers`, { seq, text });
      if (reply.status !== "live") break;
      seq = reply.agent.seq + 1;
    }
    return { id, error: null };
  } catch (err) {
    return { id, error: (err as Error).message };
  } finally {
    await app.close();
  }
}

// Each model call of an interview, with the tool it chose (the next tool_call event of its turn).
async function callsOf(pool: Pool, interviewId: string, round: number, mode: Call["mode"]): Promise<Call[]> {
  const { rows } = await pool.query(
    "select kind, turn_id, payload, latency_ms from agent_events where interview_id = $1 and kind in ('llm_call','tool_call') order by id",
    [interviewId],
  );
  const calls: Call[] = [];
  rows.forEach((row, i) => {
    if (row.kind !== "llm_call") return;
    const next = rows[i + 1];
    calls.push({
      round,
      mode,
      first: false, // set in runBench: the first call of its mode in the run
      tool: next?.kind === "tool_call" && next.turn_id === row.turn_id ? next.payload.tool : "(none)",
      firstEventMs: row.payload.first_event_ms ?? null,
      firstWordMs: row.payload.first_word_ms ?? null,
      wholeMs: row.latency_ms,
    });
  });
  return calls;
}

export async function runBench(options: { fake: boolean; rounds: number }): Promise<Result> {
  const fakeApi = options.fake ? await startFakeApi({ thinkMs: 300, wordMs: 60 }) : null;
  const connection = fakeApi ? { apiKey: "made-up-key-for-the-local-stand-in", baseURL: fakeApi.baseURL } : {};
  let followupTimeline = ""; // the first streamed follow-up: it shows whether the question streams word by word
  let anyTimeline = ""; // the first streamed call, if no follow-up comes
  const streamed = claudeModel({ stream: true, ...connection });
  // Keeps one streamed call's event order and times (types only, never text).
  const recorded: Model = {
    async reply(input) {
      const reply = await streamed.reply(input);
      if (reply.events) {
        const groups: { type: string; from: number; to: number; n: number }[] = [];
        for (const e of reply.events) {
          const last = groups.at(-1);
          if (last && last.type === e.type) { last.to = e.ms; last.n++; } else groups.push({ type: e.type, from: e.ms, to: e.ms, n: 1 });
        }
        const text = groups.map((g) => (g.n > 1 ? `${g.type} x${g.n} ${g.from}-${g.to} ms` : `${g.type} ${g.from} ms`)).join("; ");
        const tool = (reply.content.findLast((block) => block.type === "tool_use") as { name?: string } | undefined)?.name;
        if (!anyTimeline) anyTimeline = `(${tool ?? "no tool"}) ${text}`;
        if (!followupTimeline && tool === "ask_followup") followupTimeline = `(ask_followup) ${text}`;
      }
      return reply;
    },
  };
  const models = { streamed: recorded, "not streamed": claudeModel({ stream: false, ...connection }) };

  const pool = await freshDatabase();
  const calls: Call[] = [];
  const failures: string[] = [];
  try {
    for (let round = 1; round <= options.rounds; round++) {
      // Alternate which mode goes first, so neither always takes the first (cold) call of a round.
      const order: Call["mode"][] = round % 2 === 1 ? ["streamed", "not streamed"] : ["not streamed", "streamed"];
      for (const mode of order) {
        const { id, error } = await interview(pool, models[mode], options.fake);
        if (id) calls.push(...(await callsOf(pool, id, round, mode)));
        if (error) {
          // The error's name and status only: its message can carry the API's words.
          const rows = id
            ? (await pool.query("select payload->>'error' as name, payload->>'status' as status from agent_events where interview_id = $1 and kind = 'error'", [id])).rows
            : [];
          failures.push(`round ${round}, ${mode}: ${error}; error events: ${JSON.stringify(rows)}`);
        }
      }
    }
  } finally {
    await pool.end();
    await fakeApi?.close();
  }
  // The first call of each mode may include opening the connection; later calls reuse it.
  for (const mode of ["streamed", "not streamed"]) {
    const first = calls.find((c) => c.mode === mode);
    if (first) first.first = true;
  }

  // Medians per tool, leaving out the first call of each mode (it may include opening the connection).
  // Streamed: the reply's first word. Not streamed: the whole call, the earliest its words exist.
  const summary: string[] = [];
  const medians: Record<string, Record<string, number | null>> = {};
  for (const tool of [...new Set(calls.map((c) => c.tool))]) {
    const s = calls.filter((c) => !c.first && c.tool === tool && c.mode === "streamed");
    const p = calls.filter((c) => !c.first && c.tool === tool && c.mode === "not streamed");
    medians[tool] = {
      word: median(s.map((c) => c.firstWordMs ?? c.wholeMs)),
      whole: median(s.map((c) => c.wholeMs)),
      plain: median(p.map((c) => c.wholeMs)),
    };
    summary.push(
      `${tool}: streamed ${s.length} calls, first word ${medians[tool].word} ms, whole call ${medians[tool].whole} ms; ` +
        `not streamed ${p.length} calls, whole call ${medians[tool].plain} ms`,
    );
  }
  const f = medians["ask_followup"];
  const verdict =
    f && f.word !== null && f.plain !== null
      ? `follow-ups: first word ${f.plain - f.word} ms before the non-streamed whole call (rule: at least 300). 7b worth building: ${f.plain - f.word >= 300 ? "yes" : "no"}`
      : "follow-ups: too few to compare (none in one of the modes, after its first call). 7b worth building: unknown";
  // Within each streamed follow-up: how long before the whole call's end its first word was known.
  // It does not depend on comparing different calls, so it holds up better with few calls.
  const gaps = calls
    .filter((c) => !c.first && c.mode === "streamed" && c.tool === "ask_followup" && c.firstWordMs !== null)
    .map((c) => c.wholeMs - c.firstWordMs!);
  const paired = gaps.length
    ? `streamed follow-ups, the same call: first word ${median(gaps)} ms (median) before its end; ${gaps.length} calls, from ${Math.min(...gaps)} to ${Math.max(...gaps)} ms`
    : "streamed follow-ups, the same call: none to measure";
  return { calls, summary, verdict, paired, timeline: followupTimeline || anyTimeline, failures };
}

// Run directly: npm run bench (real) or npm run bench:fake (stand-in).
if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args.includes("--real") === args.includes("--fake")) {
    console.error("Give exactly one of --real or --fake.");
    process.exit(2);
  }
  const fake = args.includes("--fake");
  const roundsAt = args.indexOf("--rounds");
  const rounds = roundsAt >= 0 ? Number(args[roundsAt + 1]) : 3;
  console.log(`Latency benchmark, ${fake ? "local stand-in API" : "real model"}, ${rounds} rounds, ${new Date().toISOString()}`);
  const result = await runBench({ fake, rounds });
  console.log("\nround | mode | first call of this mode | tool | first data ms | first word ms | whole call ms");
  for (const c of result.calls) {
    console.log(`${c.round} | ${c.mode} | ${c.first ? "yes" : "no"} | ${c.tool} | ${c.firstEventMs ?? "-"} | ${c.firstWordMs ?? "-"} | ${c.wholeMs}`);
  }
  console.log("\nMedians, first calls left out:");
  for (const line of result.summary) console.log(`- ${line}`);
  console.log(`\n${result.verdict}`);
  console.log(result.paired);
  console.log(`\nOne streamed call's events (types and times only): ${result.timeline || "none"}`);
  if (result.failures.length) {
    console.log("\nInterviews stopped by an error (the calls before it are in the table):");
    for (const line of result.failures) console.log(`- ${line}`);
    process.exitCode = 1;
  }
}
