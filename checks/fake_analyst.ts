// A scripted stand-in for Claude's analysis, for the checks. It decides from its input only, so
// two runs on the same interviews give the same themes. Its rules:
// - one theme per guide question, "Answers to question N", quoting the first 30 characters of
//   each answer to that question;
// - then the `extra` themes, unchanged, so a check can send quotes the server must refuse.
import type { Analyst, ProposedTheme } from "../src/model.ts";

export function fakeAnalyst(extra: ProposedTheme[] = []): Analyst {
  return {
    async analyze({ answers }) {
      const byQuestion = new Map<number, ProposedTheme>();
      for (const answer of answers) {
        const question = answer.question ?? 0;
        const theme = byQuestion.get(question) ?? { label: `Answers to question ${question}`, quotes: [] };
        theme.quotes.push({ turn_id: answer.turnId, quote: answer.text.slice(0, 30).trim() });
        byQuestion.set(question, theme);
      }
      return {
        model: "fake",
        stopReason: "end_turn",
        themes: [...byQuestion.values(), ...extra],
        inputTokens: 0,
        outputTokens: 0,
      };
    },
  };
}
