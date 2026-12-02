import type { Pool } from "pg";
import type { Analyst, AnalysisReply } from "./model.ts";

// Thrown when the model call fails or its reply can't be used. The route turns it into a 502.
export class AnalysisError extends Error {}

export type AnalysisResult =
  | { kind: "not_found" }
  | { kind: "no_interviews" }
  | { kind: "saved"; interviews: number; themes: number; quotes: number; refused: number };

const SYSTEM = `You analyse interview transcripts for a study and find its main themes.
Rules:
- A theme is something several answers say, or one clear point that matters for the study's goal.
- Give 2 to 6 themes. Each label is short: 2 to 6 words.
- Support each theme with 1 to 4 quotes. A quote is a passage copied exactly, character for character, from one participant answer: a phrase or a sentence, not the whole answer.
- Give each quote the turn id shown before its answer. Quote only answers, never the interviewer.
- Never change, shorten inside, or invent a quote. A quote that is not found word for word in its answer is discarded.`;

// Runs one analysis of a study's completed interviews and replaces the study's themes.
// Only quotes found word for word in a participant answer of a completed interview are saved;
// a theme left with no quote is not saved.
export async function analyzeStudy(pool: Pool, analyst: Analyst, studyId: string): Promise<AnalysisResult> {
  const study = await pool.query("select goal from studies where id = $1", [studyId]);
  if (study.rowCount === 0) return { kind: "not_found" };

  const { rows: turns } = await pool.query(
    `select t.id, t.interview_id, t.speaker, t.text, t.question_position
       from turns t join interviews i on i.id = t.interview_id
      where i.study_id = $1 and i.status = 'completed'
      order by i.started_at, i.id, t.seq`,
    [studyId],
  );
  const answers = turns.filter((t) => t.speaker === "participant");
  if (answers.length === 0) return { kind: "no_interviews" };
  const interviewCount = new Set(turns.map((t) => t.interview_id)).size;

  // The transcripts in words, each answer with its turn id, so the model can point at it.
  const lines: string[] = [`Study goal: ${study.rows[0].goal}`];
  let interviewId = "";
  let number = 0;
  for (const t of turns) {
    if (t.interview_id !== interviewId) {
      interviewId = t.interview_id;
      lines.push("", `Interview ${++number}`);
    }
    lines.push(t.speaker === "agent" ? `Interviewer: ${t.text}` : `Answer (turn id ${t.id}): ${t.text}`);
  }

  const record = (status: "saved" | "failed", payload: object, latencyMs: number) =>
    pool.query(
      "insert into analysis_runs (study_id, status, payload, latency_ms) values ($1, $2, $3, $4)",
      [studyId, status, JSON.stringify(payload), latencyMs],
    );
  const started = Date.now();
  let reply: AnalysisReply;
  try {
    reply = await analyst.analyze({
      system: SYSTEM,
      prompt: lines.join("\n"),
      answers: answers.map((a) => ({ turnId: Number(a.id), question: a.question_position, text: a.text })),
    });
  } catch (err) {
    // Saved in the database only, never in a log: the API's message names what it rejected.
    const status = (err as { status?: number }).status ?? null;
    const message = String((err as Error).message).slice(0, 300);
    await record("failed", { error: (err as Error).name, status, message }, Date.now() - started);
    throw new AnalysisError("the model call failed");
  }
  const latencyMs = Date.now() - started; // the whole model call
  const usage = {
    model: reply.model,
    stop_reason: reply.stopReason,
    input_tokens: reply.inputTokens,
    output_tokens: reply.outputTokens,
    interviews: interviewCount,
  };
  if (reply.stopReason !== "end_turn" || reply.themes === null) {
    await record("failed", { ...usage, error: "no usable reply" }, latencyMs);
    throw new AnalysisError(`the model stopped: ${reply.stopReason}`);
  }

  // Keep a quote only if it is in the answer it names. Same label twice: one theme.
  const answerText = new Map(answers.map((a) => [String(a.id), a.text as string]));
  const kept = new Map<string, { turnId: string; quote: string }[]>();
  let refused = 0;
  for (const theme of reply.themes) {
    const label = theme.label.trim();
    for (const q of theme.quotes) {
      const quote = q.quote.trim();
      const text = answerText.get(String(q.turn_id));
      if (!label || !quote || text === undefined || !text.includes(quote)) {
        refused++;
        continue;
      }
      kept.set(label, [...(kept.get(label) ?? []), { turnId: String(q.turn_id), quote }]);
    }
  }

  // Replace the study's themes in one transaction. Locking the study row makes a second
  // analysis of the same study wait for this one instead of mixing with it.
  let quoteCount = 0;
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select id from studies where id = $1 for update", [studyId]);
    await client.query("delete from themes where study_id = $1", [studyId]); // links go with them
    for (const [label, quotes] of kept) {
      const theme = await client.query(
        "insert into themes (study_id, label) values ($1, $2) returning id",
        [studyId, label],
      );
      for (const { turnId, quote } of quotes) {
        const link = await client.query(
          `insert into turn_themes (turn_id, theme_id, quote) values ($1, $2, $3)
           on conflict (turn_id, theme_id) do nothing`, // one quote per answer and theme
          [turnId, theme.rows[0].id, quote],
        );
        quoteCount += link.rowCount ?? 0;
      }
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }

  const counts = {
    themes_proposed: reply.themes.length,
    themes_saved: kept.size,
    quotes_saved: quoteCount,
    quotes_refused: refused,
  };
  await record("saved", { ...usage, ...counts }, latencyMs);
  return { kind: "saved", interviews: interviewCount, themes: kept.size, quotes: quoteCount, refused };
}
