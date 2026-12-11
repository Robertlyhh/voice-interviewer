// The end of a hands-free turn (Card 8a), decided from the recognizer's words and the clock only,
// with no browser APIs, so the interview page and a check (checks/card8a.ts) run the same code.
// A turn: the voice speaks with the microphone off ("speaking"), then the microphone is on
// ("listening"), then "ending": the participant said something and no new words came for
// `silenceMs`, or the button was pressed. Times are in milliseconds, from any one clock.

// The silence that ends a turn. It must be longer than the pauses inside an answer. Set from a
// measuring run (2026-12-09, one person, 6 answers, with a 5 s wait): the longest pause inside an
// answer was 3040 ms; plus 500 ms, rounded up to a whole 500 ms. The first value, 1500 ms (a
// guess), cut answers off.
export const DEFAULT_SILENCE_MS = 4000;

export function newTurn(silenceMs) {
  return { silenceMs, state: "speaking", text: "", lastAt: null, maxGapMs: 0, restarts: 0, endedBy: null };
}

// The microphone opens (after the voice ends).
export function listen(turn) {
  turn.state = "listening";
}

// The recognizer's words so far, for this whole turn. Ignored unless listening.
// Every change of the words counts as new speech; the longest wait between two changes is kept.
export function heard(turn, text, now) {
  if (turn.state !== "listening") return;
  const words = text.trim();
  if (words === turn.text) return;
  if (words && turn.lastAt !== null) turn.maxGapMs = Math.max(turn.maxGapMs, now - turn.lastAt);
  turn.text = words;
  if (words) turn.lastAt = now;
}

// True when the turn should end by silence: something was said, and nothing new came for silenceMs.
export function due(turn, now) {
  return turn.state === "listening" && turn.text !== "" && now - turn.lastAt >= turn.silenceMs;
}

// The turn ends, by "silence" or by the "button". Returns false if it was not listening.
export function end(turn, endedBy) {
  if (turn.state !== "listening") return false;
  turn.state = "ending";
  turn.endedBy = endedBy;
  return true;
}

// The recognizer stopped by itself while listening; the page starts a new session.
export function restarted(turn) {
  turn.restarts += 1;
}

// The words of earlier sessions of this turn and of the current one, as one answer.
export function joinWords(earlier, current) {
  return [earlier.trim(), current.trim()].filter((part) => part !== "").join(" ");
}

// The named fields the page logs with a hands-free answer. Push-to-talk answers have none of them.
export function summary(turn) {
  return {
    mode: "hands-free",
    ended_by: turn.endedBy,
    silence_ms: turn.silenceMs,
    max_gap_ms: Math.round(turn.maxGapMs),
    restarts: turn.restarts,
  };
}

// How long to wait for the voice's end event before opening the microphone anyway: 450 ms a word
// plus 3 s. A guess, well above normal speech (about 150 words a minute, 400 ms a word).
export function voiceFallbackMs(text) {
  const words = text.trim().split(/\s+/).filter((word) => word !== "").length;
  return words * 450 + 3000;
}

// The silence wait from the participant link (?silence=ms): a whole number from 500 to 5000,
// otherwise the default.
export function silenceFromLink(search) {
  const value = Number(new URLSearchParams(search).get("silence"));
  return Number.isInteger(value) && value >= 500 && value <= 5000 ? value : DEFAULT_SILENCE_MS;
}

// ---- The talk-over test (Card 8b-1) ----
// Can a setup hear a person speaking over the page's voice, without hearing the voice itself?
// The speaker test page (public/echo_check.html) runs it; a check tests this part in Node.

export const TALK_OVER = {
  // The voice (13 words): no number words, which a recognizer may write as digits, and no "the" or "a",
  // which it may add by itself.
  sentence: "Several green turtles carried heavy orange lanterns across quiet wooden bridges after midnight",
  phrase: "Purple kites drift slowly above calm silver lakes", // the person reads it (8 words, none shared)
  minPersonWords: 5, // the rule, fixed before the run: at least 5 of the person's 8 words heard ...
  maxPageWords: 1, // ... and at most 1 of the voice's 13 words, in both runs
  setups: ["own", "all"], // the recognizer's own microphone; a microphone track with echo cancellation "all"
  cells: ["voice", "person", "over"], // the voice alone; the person alone; the person over the voice
};

// The order: two runs, the second with the setups reversed, and three parts for each setup.
export function talkOverPlan() {
  const plan = [];
  for (const run of [1, 2]) {
    const setups = run === 1 ? TALK_OVER.setups : [...TALK_OVER.setups].reverse();
    for (const setup of setups) for (const cell of TALK_OVER.cells) plan.push({ run, setup, cell });
  }
  return plan;
}

// The words of a text, in lower case, without punctuation. Digits stay, so "7" is a word.
function testWords(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w !== "");
}

// How many different words of `expected` appear in `transcript`. Case and punctuation are ignored.
export function wordsHeard(expected, transcript) {
  const heard = new Set(testWords(transcript));
  return new Set(testWords(expected).filter((word) => heard.has(word))).size;
}

// How many different words of `transcript` are in neither text, for example a word heard wrong
// ("turtle" for "turtles"). Shown for information: the rule does not use it.
export function otherWords(transcript) {
  const known = new Set(testWords(`${TALK_OVER.sentence} ${TALK_OVER.phrase}`));
  return new Set(testWords(transcript).filter((word) => !known.has(word))).size;
}

// The rule: a setup qualifies if, in both runs, it heard at least minPersonWords of the phrase with the
// person alone and over the voice, and at most maxPageWords of the sentence with the voice alone and with
// the person over the voice. A part that did not run counts as a failure.
// `results`: [{ run, setup, cell, pageWords, personWords }]
export function qualifies(results, setup) {
  return [1, 2].every((run) => {
    const part = (cell) => results.find((r) => r.run === run && r.setup === setup && r.cell === cell);
    const [voice, person, over] = ["voice", "person", "over"].map(part);
    const counted = [voice?.pageWords, person?.personWords, over?.personWords, over?.pageWords].every(Number.isInteger);
    return counted
      && person.personWords >= TALK_OVER.minPersonWords
      && over.personWords >= TALK_OVER.minPersonWords
      && voice.pageWords <= TALK_OVER.maxPageWords
      && over.pageWords <= TALK_OVER.maxPageWords;
  });
}

// ---- Push to talk: a session that ends while the button is held (Card 10) ----
// While the button is held, the browser can end a recognizer session by itself: after an error it
// reports, or for reasons it does not report. The page then starts a new session and keeps the
// words, as hands-free does, unless the error means voice cannot go on, or the answer has already
// had MAX_RESTARTS new sessions. After the release, the answer is sent once.

// Errors after which a new session would fail too: hands-free's list (FATAL_ERRORS in
// public/index.html), which a check compares with this one.
export const VOICE_STOPPING_ERRORS = ["not-allowed", "service-not-allowed", "audio-capture", "network", "language-not-supported"];

// New sessions allowed in one answer: hands-free's cap.
export const MAX_RESTARTS = 50;

// What the page does when a push-to-talk session ends:
// - "send": the button was released, so the answer is sent once, if anything was heard;
// - "restart": the button is still held, so a new session starts and the words are kept;
// - "stop": voice cannot go on; the words stay in the box, and nothing is sent by itself.
// `held`: the button is still down. `error`: the session's last error, or null.
// `restarts`: the new sessions this answer has had so far.
export function pushToTalkAfterEnd({ held, error, restarts }) {
  if (!held) return "send";
  if (VOICE_STOPPING_ERRORS.includes(error) || restarts >= MAX_RESTARTS) return "stop";
  return "restart";
}
