import { readFileSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyError, FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { AgentError, submitAnswer } from "./agent.ts";
import { AnalysisError, analyzeStudy } from "./analysis.ts";
import type { Analyst, Model } from "./model.ts";

const page = (name: string) => readFileSync(path.join(import.meta.dirname, "..", "public", name), "utf8");
const chatPage = page("index.html"); // the participant's interview page
const studiesPage = page("studies.html"); // the researcher's page
const resultsPage = page("results.html"); // one study's results, for the researcher
const turnTakingScript = page("turn_taking.js"); // hands-free turn logic, shared by the page and a check
const echoCheckPage = page("echo_check.html"); // the speaker test for interruption by voice

const InterviewParams = z.object({ id: z.uuid() });
const StudyParams = z.object({ id: z.uuid() });

const NewStudy = z.object({
  title: z.string().trim().min(1).max(100),
  goal: z.string().trim().min(1).max(500),
  questions: z.array(z.string().trim().min(1).max(300)).min(1).max(5), // the guide, in order
});

const NewInterview = z.object({
  study_id: z.uuid(),
  first_name: z.string().trim().min(1).max(50),
  consent: z.literal(true), // the participant agreed before the first question
});

const NewTurn = z.object({
  seq: z.number().int().min(0),
  speaker: z.enum(["agent", "participant"]),
  text: z.string().min(1),
  question_position: z.number().int().min(1).nullable().default(null),
});

const NewAnswer = z.object({
  seq: z.number().int().min(1),
  text: z.string().trim().min(1).max(2000), // trimmed, so an answer of only spaces is refused
});

const NewTiming = z.object({
  seq: z.number().int().min(1), // the answer this stage belongs to
  kind: z.enum(["stt", "tts"]),
  latency_ms: z.number().int().min(0).max(120_000),
  on_device: z.boolean().optional(), // stt only: whether the browser recognised speech on the device
  // Hands-free answers send these (Card 8a). Push-to-talk answers send only `restarts` (Card 10).
  mode: z.literal("hands-free").optional(),
  ended_by: z.enum(["silence", "button"]).optional(), // stt: what ended the turn
  silence_ms: z.number().int().min(0).max(10_000).optional(), // stt: the silence wait used
  max_gap_ms: z.number().int().min(0).max(120_000).optional(), // stt: the longest pause between new words
  restarts: z.number().int().min(0).max(1000).optional(), // stt: times the recognizer stopped by itself
});

// PostgreSQL's error code when a foreign key points at a row that does not exist.
function isMissingParent(err: unknown): boolean {
  return (err as { code?: string }).code === "23503";
}

// Builds the HTTP app. server.ts and the checks all use it, so the checks test these routes.
// Without a model, the answers route replies 503; the Card 1 checks need no model.
// Without an analyst, the analysis route replies 503.
export function buildApp(
  pool: Pool,
  options: { model?: Model; analyst?: Analyst; logger?: boolean; rawTurns?: boolean } = {},
): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler<FastifyError>((err, request, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: "invalid request", issues: err.issues });
    }
    if (err.statusCode !== undefined && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.message }); // e.g. malformed JSON
    }
    // Name, code and message only: a database error's detail can contain a participant's words.
    request.log.error({ name: err.name, code: err.code, message: err.message }, "internal error");
    return reply.code(500).send({ error: "internal error" });
  });

  // Start an interview: one participant (first name only) and one live interview.
  app.post("/interviews", async (request, reply) => {
    const body = NewInterview.parse(request.body);
    try {
      const { rows } = await pool.query(
        `with p as (
           insert into participants (study_id, first_name, consent_at)
           values ($1, $2, now())
           returning id, study_id
         )
         insert into interviews (study_id, participant_id)
         select study_id, id from p
         returning id, participant_id, status, current_question`,
        [body.study_id, body.first_name],
      );
      return reply.code(201).send(rows[0]);
    } catch (err) {
      if (isMissingParent(err)) return reply.code(404).send({ error: "study not found" });
      throw err;
    }
  });

  // Save one turn of any speaker, with no interview rules. Posting the same turn again is safe.
  // Only the Card 1 checks turn this route on (rawTurns): with it, any caller could write the
  // interviewer's lines (code review, Card 2). The real server never does.
  if (options.rawTurns) app.post("/interviews/:id/turns", async (request, reply) => {
    const { id } = InterviewParams.parse(request.params);
    const turn = NewTurn.parse(request.body);
    try {
      const inserted = await pool.query(
        `insert into turns (interview_id, seq, speaker, text, question_position)
         values ($1, $2, $3, $4, $5)
         on conflict (interview_id, seq) do nothing
         returning id`,
        [id, turn.seq, turn.speaker, turn.text, turn.question_position],
      );
      if (inserted.rowCount === 1) {
        return reply.code(201).send({ id: inserted.rows[0].id, created: true });
      }
    } catch (err) {
      if (isMissingParent(err)) return reply.code(404).send({ error: "interview not found" });
      throw err;
    }
    // The insert did nothing, so this seq is already saved. Accept it only if it is the same turn.
    const { rows } = await pool.query(
      `select id, speaker, text, question_position from turns
        where interview_id = $1 and seq = $2`,
      [id, turn.seq],
    );
    const saved = rows[0];
    const same =
      saved.speaker === turn.speaker &&
      saved.text === turn.text &&
      saved.question_position === turn.question_position;
    if (!same) return reply.code(409).send({ error: "a different turn already has this seq" });
    return reply.code(200).send({ id: saved.id, created: false });
  });

  // The interview's turns, in the order they were spoken.
  app.get("/interviews/:id/transcript", async (request, reply) => {
    const { id } = InterviewParams.parse(request.params);
    const interview = await pool.query(
      "select id, status, current_question from interviews where id = $1",
      [id],
    );
    if (interview.rowCount === 0) return reply.code(404).send({ error: "interview not found" });
    const turns = await pool.query(
      `select seq, speaker, text, question_position, created_at from turns
        where interview_id = $1
        order by seq`,
      [id],
    );
    return { interview: interview.rows[0], turns: turns.rows };
  });

  // The researcher's page: create a study, see all studies and their participant links.
  app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(studiesPage));

  // The hands-free turn logic, loaded by the interview page and the speaker test.
  app.get("/turn_taking.js", async (_request, reply) =>
    reply.type("text/javascript; charset=utf-8").send(turnTakingScript),
  );

  // The speaker test: does the browser's recognition hear the page's own voice?
  app.get("/echo-check", async (_request, reply) => reply.type("text/html; charset=utf-8").send(echoCheckPage));

  // A study's participant link: the interview page for that study.
  app.get("/interview/:id", async (request, reply) => {
    const { id } = StudyParams.parse(request.params);
    const study = await pool.query("select id from studies where id = $1", [id]);
    if (study.rowCount === 0) return reply.code(404).send({ error: "study not found" });
    return reply.type("text/html; charset=utf-8").send(chatPage);
  });

  // A study's results page: its interviews, their transcripts, and its themes.
  app.get("/results/:id", async (request, reply) => {
    const { id } = StudyParams.parse(request.params);
    const study = await pool.query("select id from studies where id = $1", [id]);
    if (study.rowCount === 0) return reply.code(404).send({ error: "study not found" });
    return reply.type("text/html; charset=utf-8").send(resultsPage);
  });

  // The study's interviews, oldest first: who, status, number of answers, and when the last
  // turn was saved (an interview left "live" shows its last activity).
  app.get("/studies/:id/interviews", async (request, reply) => {
    const { id } = StudyParams.parse(request.params);
    const study = await pool.query("select id from studies where id = $1", [id]);
    if (study.rowCount === 0) return reply.code(404).send({ error: "study not found" });
    const { rows } = await pool.query(
      `select i.id, p.first_name, i.status, i.started_at,
              (select count(*)::int from turns t
                where t.interview_id = i.id and t.speaker = 'participant') as answer_count,
              (select max(t.created_at) from turns t where t.interview_id = i.id) as last_turn_at
         from interviews i join participants p on p.id = i.participant_id
        where i.study_id = $1
        order by i.started_at, i.id`,
      [id],
    );
    return { interviews: rows };
  });

  // Create a study and its guide questions in one statement, so a failure saves neither.
  app.post("/studies", async (request, reply) => {
    const body = NewStudy.parse(request.body);
    const { rows } = await pool.query(
      `with s as (insert into studies (title, goal) values ($1, $2) returning id)
       insert into guide_questions (study_id, position, text)
       select s.id, q.position, q.text
         from s, unnest($3::text[]) with ordinality as q(text, position)
       returning study_id`,
      [body.title, body.goal, body.questions],
    );
    const id = rows[0].study_id;
    return reply.code(201).send({ id, link: `/interview/${id}` });
  });

  // All studies, oldest first, with their counts, participant links and results pages.
  app.get("/studies", async () => {
    const { rows } = await pool.query(
      `select s.id, s.title,
              (select count(*)::int from guide_questions g where g.study_id = s.id) as question_count,
              (select count(*)::int from interviews i where i.study_id = s.id) as interview_count
         from studies s
        order by s.created_at, s.id`,
    );
    return { studies: rows.map((s) => ({ ...s, link: `/interview/${s.id}`, results: `/results/${s.id}` })) };
  });

  // One study, as the interview page needs it: its title and how many questions it asks.
  app.get("/studies/:id", async (request, reply) => {
    const { id } = StudyParams.parse(request.params);
    const { rows } = await pool.query(
      `select s.id, s.title, s.goal,
              (select count(*)::int from guide_questions g where g.study_id = s.id) as question_count
         from studies s where s.id = $1`,
      [id],
    );
    if (rows.length === 0) return reply.code(404).send({ error: "study not found" });
    return rows[0];
  });

  // Save guide question 1 as the agent's first turn (seq 0). Safe to repeat.
  app.post("/interviews/:id/first-question", async (request, reply) => {
    const { id } = InterviewParams.parse(request.params);
    await pool.query(
      `insert into turns (interview_id, seq, speaker, text, question_position)
       select i.id, 0, 'agent', g.text, g.position
         from interviews i join guide_questions g on g.study_id = i.study_id and g.position = 1
        where i.id = $1 and i.status = 'live'
       on conflict (interview_id, seq) do nothing`,
      [id],
    );
    const { rows } = await pool.query(
      "select seq, text from turns where interview_id = $1 and seq = 0 and speaker = 'agent'",
      [id],
    );
    if (rows.length === 0) return reply.code(404).send({ error: "no live interview with that id" });
    return rows[0];
  });

  // A stage time measured in the browser for the answer at `seq`: stt (button released to final
  // transcript) or tts (reply received to voice started). Saved once per answer and kind.
  // Hands-free (mode "hands-free"): stt is from the last new word to the answer being sent.
  app.post("/interviews/:id/timings", async (request, reply) => {
    const { id } = InterviewParams.parse(request.params);
    const timing = NewTiming.parse(request.body);
    const answer = await pool.query(
      "select id from turns where interview_id = $1 and seq = $2 and speaker = 'participant'",
      [id, timing.seq],
    );
    if (answer.rowCount === 0) return reply.code(404).send({ error: "no answer at that seq" });
    const inserted = await pool.query(
      `insert into agent_events (interview_id, turn_id, kind, payload, latency_ms)
       select $1::uuid, $2::bigint, $3::text, $4::jsonb, $5::int
        where not exists (select 1 from agent_events where turn_id = $2::bigint and kind = $3::text)`,
      [
        id,
        answer.rows[0].id,
        timing.kind,
        // JSON.stringify leaves out fields that were not sent, so a push-to-talk timing keeps its shape.
        JSON.stringify({
          source: "browser",
          on_device: timing.on_device ?? null,
          mode: timing.mode,
          ended_by: timing.ended_by,
          silence_ms: timing.silence_ms,
          max_gap_ms: timing.max_gap_ms,
          restarts: timing.restarts,
        }),
        timing.latency_ms,
      ],
    );
    return { saved: inserted.rowCount === 1 };
  });

  // Save one answer and return the agent's reply (see submitAnswer in agent.ts).
  app.post("/interviews/:id/answers", async (request, reply) => {
    if (!options.model) return reply.code(503).send({ error: "no model is configured" });
    const { id } = InterviewParams.parse(request.params);
    const answer = NewAnswer.parse(request.body);
    try {
      const result = await submitAnswer(pool, options.model, id, answer.seq, answer.text);
      if (result.kind === "not_found") return reply.code(404).send({ error: "interview not found" });
      if (result.kind === "conflict") return reply.code(409).send({ error: result.error });
      return { agent: result.agent, status: result.status };
    } catch (err) {
      if (err instanceof AgentError) {
        return reply.code(502).send({ error: "The interviewer could not answer. Try again." });
      }
      throw err;
    }
  });

  // Analyse the study's completed interviews and replace its themes (see analyzeStudy in analysis.ts).
  app.post("/studies/:id/analysis", async (request, reply) => {
    if (!options.analyst) return reply.code(503).send({ error: "no analyst is configured" });
    const { id } = StudyParams.parse(request.params);
    try {
      const result = await analyzeStudy(pool, options.analyst, id);
      if (result.kind === "not_found") return reply.code(404).send({ error: "study not found" });
      if (result.kind === "no_interviews") {
        return reply.code(409).send({ error: "this study has no completed interviews" });
      }
      return result;
    } catch (err) {
      if (err instanceof AnalysisError) {
        return reply.code(502).send({ error: "The analysis could not be done. Try again." });
      }
      throw err;
    }
  });

  // The study's themes, each with the answers (turn ids) and quotes that support it, and the
  // interview each quote came from.
  app.get("/studies/:id/themes", async (request, reply) => {
    const { id } = StudyParams.parse(request.params);
    const study = await pool.query("select id from studies where id = $1", [id]);
    if (study.rowCount === 0) return reply.code(404).send({ error: "study not found" });
    const { rows } = await pool.query(
      `select th.label, tt.turn_id, tt.quote, t.interview_id
         from themes th
         join turn_themes tt on tt.theme_id = th.id
         join turns t on t.id = tt.turn_id
        where th.study_id = $1
        order by th.label, tt.turn_id`,
      [id],
    );
    type Quote = { turn_id: string; quote: string; interview_id: string };
    const themes: { label: string; quotes: Quote[] }[] = [];
    for (const row of rows) {
      if (themes.at(-1)?.label !== row.label) themes.push({ label: row.label, quotes: [] });
      themes.at(-1)!.quotes.push({ turn_id: row.turn_id, quote: row.quote, interview_id: row.interview_id });
    }
    return { themes };
  });

  return app;
}
