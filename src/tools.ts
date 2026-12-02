import type { PoolClient } from "pg";
import { z } from "zod";
import type { ToolDefinition } from "./model.ts";

const noInput = {
  type: "object" as const,
  properties: {},
  required: [],
  additionalProperties: false,
};

// The three tools the model can call. Each one asks; the server decides (runTool below).
export const tools: ToolDefinition[] = [
  {
    name: "ask_followup",
    description:
      "Ask one short follow-up question about the participant's last answer. At most one per guide question.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The follow-up question, one sentence." },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "next_question",
    description: "Move on to the next guide question. The server asks it word for word.",
    strict: true,
    input_schema: noInput,
  },
  {
    name: "end_interview",
    description: "Close the interview. Only after the last guide question has been answered.",
    strict: true,
    input_schema: noInput,
  },
];

export const CLOSING_LINE = "Thank you, that was my last question. Your answers really help.";

const FollowupInput = z.object({ question: z.string().trim().min(1).max(500) });

// What a tool call led to: the agent's next line, or the reason the server refused it.
export type ToolOutcome =
  | { ok: true; agentText: string; questionPosition: number }
  | { ok: false; error: string };

// Runs one tool inside the caller's transaction. Each state change is a guarded update:
// it changes one row when the rule allows it, and none when it does not.
export async function runTool(
  client: PoolClient,
  interviewId: string,
  name: string,
  input: unknown,
): Promise<ToolOutcome> {
  if (name === "ask_followup") {
    const parsed = FollowupInput.safeParse(input);
    if (!parsed.success) return { ok: false, error: "The question must be 1 to 500 characters." };
    const { rows } = await client.query(
      `update interviews set followups_used = followups_used + 1
        where id = $1 and status = 'live' and followups_used < 1
        returning current_question`,
      [interviewId],
    );
    if (rows.length === 0) {
      return {
        ok: false,
        error:
          "Refused: a follow-up was already asked for this guide question. Call next_question, or end_interview after the last question.",
      };
    }
    return { ok: true, agentText: parsed.data.question, questionPosition: rows[0].current_question };
  }

  if (name === "next_question") {
    const { rows } = await client.query(
      `update interviews i set current_question = current_question + 1, followups_used = 0
        where i.id = $1 and i.status = 'live'
          and exists (select 1 from guide_questions g
                      where g.study_id = i.study_id and g.position = i.current_question + 1)
        returning i.study_id, i.current_question`,
      [interviewId],
    );
    if (rows.length === 0) return { ok: false, error: "Refused: there is no next question. Call end_interview." };
    const next = await client.query(
      "select text from guide_questions where study_id = $1 and position = $2",
      [rows[0].study_id, rows[0].current_question],
    );
    return { ok: true, agentText: next.rows[0].text, questionPosition: rows[0].current_question };
  }

  if (name === "end_interview") {
    const { rows } = await client.query(
      `update interviews i set status = 'completed', ended_at = now()
        where i.id = $1 and i.status = 'live'
          and not exists (select 1 from guide_questions g
                          where g.study_id = i.study_id and g.position > i.current_question)
        returning i.current_question`,
      [interviewId],
    );
    if (rows.length === 0) return { ok: false, error: "Refused: guide questions remain. Call next_question." };
    return { ok: true, agentText: CLOSING_LINE, questionPosition: rows[0].current_question };
  }

  return { ok: false, error: `Unknown tool: ${name}. Use ask_followup, next_question or end_interview.` };
}
