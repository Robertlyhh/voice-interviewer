// A scripted stand-in for Claude, for the checks. It decides from its input only, never from a
// counter, so it behaves the same after a server restart. Its rules:
// - the last answer contains "#more": ask a follow-up (even when one was already asked, on purpose);
// - otherwise, or right after a refused tool call: next_question, or end_interview at the last question.
import type { Model, ModelInput } from "../src/model.ts";

export function fakeModel(onInput?: (input: ModelInput) => void): Model {
  return {
    async reply(input) {
      onInput?.(input);
      const last = input.messages[input.messages.length - 1];
      const answer = typeof last.content === "string" ? last.content : "";
      const atLastQuestion = input.state.question >= input.state.total;

      let name = atLastQuestion ? "end_interview" : "next_question";
      let toolInput: object = {};
      if (answer.includes("#more")) {
        name = "ask_followup";
        toolInput = { question: "Can you tell me more about that?" };
      }
      return {
        model: "fake",
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: `toolu_fake_${input.messages.length}`, name, input: toolInput }],
        inputTokens: 0,
        outputTokens: 0,
      };
    },
  };
}
