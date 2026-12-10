import type { Pool } from "pg";
import type { Message, Model, ModelReply } from "./model.ts";
import { runTool, tools } from "./tools.ts";

const MAX_MODEL_CALLS = 3; // per answer: the first try, plus up to two after a refusal or a missing tool call
const OPENING = "The participant agreed to the interview."; // the API needs a user message first
const REMINDER = "Reply by calling exactly one tool: ask_followup, next_question or end_interview.";

type Turn = { seq: number; speaker: string; text: string };

// The model failed to produce a usable action. The route turns this into a 502.
export class AgentError extends Error {}

export type AnswerResult =
  | { kind: "reply"; agent: { seq: number; text: string }; status: string }
  | { kind: "not_found" }
  | { kind: "conflict"; error: string };

// Saves one answer and returns the agent's reply. Posting the same answer again returns the saved
// reply without a second model call. An answer saved without a reply (a crash) gets its step run again.
export async function submitAnswer(
  pool: Pool,
  model: Model,
  interviewId: string,
  seq: number,
  text: string,
): Promise<AnswerResult> {
  const interview = await pool.query(
    "select status, current_question from interviews where id = $1",
    [interviewId],
  );
  if (interview.rowCount === 0) return { kind: "not_found" };
  const { status, current_question } = interview.rows[0];

  let saved = await turnAt(pool, interviewId, seq);
  if (!saved) {
    if (status !== "live") return { kind: "conflict", error: "this interview is not live" };
    const last = await pool.query(
      "select seq, speaker from turns where interview_id = $1 order by seq desc limit 1",
      [interviewId],
    );
    if (last.rows[0]?.speaker !== "agent" || last.rows[0].seq + 1 !== seq) {
      return { kind: "conflict", error: "an answer must follow the agent's last turn, at the next seq" };
    }
    await pool.query(
      `insert into turns (interview_id, seq, speaker, text, question_position)
       values ($1, $2, 'participant', $3, $4)
       on conflict (interview_id, seq) do nothing`,
      [interviewId, seq, text, current_question],
    );
    saved = await turnAt(pool, interviewId, seq);
  }
  if (saved?.speaker !== "participant" || saved.text !== text) {
    return { kind: "conflict", error: "a different turn already has this seq" };
  }

  // A saved reply counts only if the agent wrote it (code review, Card 2: a participant's line was
  // returned as the agent's).
  const next = await turnAt(pool, interviewId, seq + 1);
  const reply = next ?? (await agentStep(pool, model, interviewId, seq));
  if (!reply || reply.speaker !== "agent") {
    return { kind: "conflict", error: "the turn after this answer is not the agent's" };
  }
  const after = await pool.query("select status from interviews where id = $1", [interviewId]);
  return { kind: "reply", agent: { seq: reply.seq, text: reply.text }, status: after.rows[0].status };
}

async function turnAt(pool: Pool, interviewId: string, seq: number) {
  const { rows } = await pool.query(
    "select id, seq, speaker, text from turns where interview_id = $1 and seq = $2",
    [interviewId, seq],
  );
  return rows[0] as { id: string; seq: number; speaker: string; text: string } | undefined;
}

// One agent step for the answer at `answerSeq`. The history is rebuilt from `turns` every time,
// so a restarted server continues where the database says the interview is.
// Returns null when a turn that is not the agent's already sits right after the answer.
async function agentStep(
  pool: Pool,
  model: Model,
  interviewId: string,
  answerSeq: number,
): Promise<Turn | null> {
  const { system, messages, state, answerTurnId } = await loadContext(pool, interviewId, answerSeq);
  const log = (kind: string, payload: object, startedAt: number) =>
    pool.query(
      `insert into agent_events (interview_id, turn_id, kind, payload, latency_ms)
       values ($1, $2, $3, $4, $5)`,
      [interviewId, answerTurnId, kind, JSON.stringify(payload), Date.now() - startedAt],
    );

  for (let call = 1; call <= MAX_MODEL_CALLS; call++) {
    const callStarted = Date.now();
    let reply: ModelReply;
    try {
      reply = await model.reply({ system, messages, tools, state });
    } catch (err) {
      // Saved in the database only, never in a log: the API's message names what it rejected.
      const status = (err as { status?: number }).status ?? null;
      const message = String((err as Error).message).slice(0, 300);
      await log("error", { during: "llm_call", error: (err as Error).name, status, message }, callStarted);
      throw new AgentError("the model call failed");
    }
    // latency_ms is the whole call. Streamed calls also give the first data from the API and the
    // moment the reply's first word was known (null when the call was not streamed).
    await log("llm_call", {
      model: reply.model,
      stop_reason: reply.stopReason,
      input_tokens: reply.inputTokens,
      output_tokens: reply.outputTokens,
      first_event_ms: reply.firstEventMs ?? null,
      first_word_ms: reply.firstWordMs ?? null,
    }, callStarted);
    if (reply.stopReason === "refusal" || reply.stopReason === "max_tokens") {
      await log("error", { during: "llm_call", stop_reason: reply.stopReason }, callStarted);
      throw new AgentError(`the model stopped: ${reply.stopReason}`);
    }

    messages.push({ role: "assistant", content: reply.content }); // unchanged, as the API requires
    const toolUse = reply.content.find((block) => block.type === "tool_use");
    if (!toolUse) {
      messages.push({ role: "user", content: REMINDER });
      continue;
    }

    const toolStarted = Date.now();
    const outcome = await applyTool(pool, interviewId, answerSeq, toolUse.name, toolUse.input);
    // accepted: the rules allowed the call. applied: its change was committed (not rolled back).
    await log("tool_call", {
      tool: toolUse.name,
      accepted: outcome.kind !== "refused",
      applied: outcome.kind === "saved",
    }, toolStarted);
    if (outcome.kind === "saved" || outcome.kind === "already_answered") return outcome.turn;
    if (outcome.kind === "taken") return null;
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUse.id, content: outcome.error, is_error: true }],
    });
  }
  await log("error", { during: "agent_step", error: `no accepted tool call in ${MAX_MODEL_CALLS} model calls` }, Date.now());
  throw new AgentError("the model did not choose a valid action");
}

// The tool's state change and the agent turn it produces commit together, or not at all.
async function applyTool(
  pool: Pool,
  interviewId: string,
  answerSeq: number,
  name: string,
  input: unknown,
): Promise<
  | { kind: "saved"; turn: Turn } // the change and the new turn were committed
  | { kind: "already_answered"; turn: Turn } // another request saved the reply first; this change was undone
  | { kind: "taken" } // a turn that isn't the agent's sits at that seq; this change was undone
  | { kind: "refused"; error: string } // the rules refused the call; nothing changed
> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const outcome = await runTool(client, interviewId, name, input);
    if (!outcome.ok) {
      await client.query("rollback");
      return { kind: "refused", error: outcome.error };
    }
    const inserted = await client.query(
      `insert into turns (interview_id, seq, speaker, text, question_position)
       values ($1, $2, 'agent', $3, $4)
       on conflict (interview_id, seq) do nothing
       returning seq, speaker, text`,
      [interviewId, answerSeq + 1, outcome.agentText, outcome.questionPosition],
    );
    if (inserted.rowCount === 0) {
      await client.query("rollback");
      const { rows } = await pool.query(
        "select seq, speaker, text from turns where interview_id = $1 and seq = $2",
        [interviewId, answerSeq + 1],
      );
      return rows[0].speaker === "agent" ? { kind: "already_answered", turn: rows[0] } : { kind: "taken" };
    }
    await client.query("commit");
    return { kind: "saved", turn: inserted.rows[0] };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

async function loadContext(pool: Pool, interviewId: string, answerSeq: number) {
  const interview = await pool.query(
    `select i.current_question, i.followups_used, s.id as study_id, s.title, s.goal
       from interviews i join studies s on s.id = i.study_id where i.id = $1`,
    [interviewId],
  );
  const { current_question, followups_used, study_id, title, goal } = interview.rows[0];
  const guide = await pool.query(
    "select position, text from guide_questions where study_id = $1 order by position",
    [study_id],
  );
  const turns = await pool.query(
    "select id, seq, speaker, text from turns where interview_id = $1 and seq <= $2 order by seq",
    [interviewId, answerSeq],
  );

  const state = { question: current_question, total: guide.rows.length, followupUsed: followups_used >= 1 };
  const system = [
    `You are a friendly interviewer for the study "${title}". Goal: ${goal}`,
    "The server asks the guide questions word for word. After each answer, you decide what happens next.",
    "Guide:",
    ...guide.rows.map((g) => `${g.position}. ${g.text}`),
    `Now: guide question ${state.question} of ${state.total}. ` +
      `Follow-up already asked for this question: ${state.followupUsed ? "yes" : "no"}.`,
    "Call exactly one tool after each answer:",
    "- ask_followup, when the answer is vague or invites one more short question. At most one per guide question.",
    "- next_question, to move on.",
    "- end_interview, only after the last guide question has been answered.",
    "Do not write any other text. The participant only sees the questions.",
  ].join("\n");
  const messages: Message[] = [
    { role: "user", content: OPENING },
    ...turns.rows.map((t): Message => ({
      role: t.speaker === "agent" ? "assistant" : "user",
      content: t.text,
    })),
  ];
  return { system, messages, state, answerTurnId: turns.rows[turns.rows.length - 1].id as string };
}
