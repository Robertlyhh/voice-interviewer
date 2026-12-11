// Card 9b-1: scores the speech-to-text comparison by the definitions fixed in the card's plan
// before any recording. It reads one run from stt_local/runs/ (where the recordings and transcripts stay)
// and prints numbers only: error rates with their counts, delays, and the run's own rule. It never
// prints what a recognizer heard.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OpenCC from "opencc-js";
import { PHRASES, PRACTICE, PRACTICE_MIN_ENGLISH_WORDS, practiceHeard } from "./phrases.ts";
import type { Lang, Phrase } from "./phrases.ts";

const toSimplified = OpenCC.Converter({ from: "tw", to: "cn" }); // Traditional (as Whisper may write it) to Simplified

// The units scored: words in English, characters in Mandarin, after the same normalization for every text.
export function units(lang: Lang, text: string): string[] {
  if (lang === "en") return text.toLowerCase().replace(/-/g, " ").replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
  return Array.from(toSimplified(text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "")));
}

// The fewest substitutions, deletions and insertions that turn the reference into the result.
export function editDistance(reference: string[], result: string[]): number {
  let previous = Array.from({ length: result.length + 1 }, (_, j) => j);
  for (let i = 1; i <= reference.length; i++) {
    const current = [i];
    for (let j = 1; j <= result.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (reference[i - 1] === result[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[result.length];
}

export interface Score {
  errors: number;
  units: number;
  exact: number; // phrases that came out exactly right
  phrases: number;
}

// All phrases pooled: total errors over total reference units. An empty result is all deletions.
export function score(pairs: { phrase: Phrase; text: string }[]): Score {
  const total: Score = { errors: 0, units: 0, exact: 0, phrases: pairs.length };
  for (const { phrase, text } of pairs) {
    const errors = editDistance(units(phrase.lang, phrase.text), units(phrase.lang, text));
    total.errors += errors;
    total.units += units(phrase.lang, phrase.text).length;
    if (errors === 0) total.exact += 1;
  }
  return total;
}

export function spread(values: number[]): { n: number; median: number | null; min: number | null; max: number | null } {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n, median: null, min: null, max: null };
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  return { n, median, min: sorted[0], max: sorted[n - 1] };
}

export interface Take {
  type: "take";
  phrase: string;
  attempt: number;
  file: string;
  recognizer: "used" | "not-available";
  lang: string;
  process_locally: boolean;
  browser_text: string | null;
  browser_ms: number | null;
  recorder_ms: number;
  peak: number;
  silence_level: number;
}

export interface Run {
  id: string;
  dir: string;
  info: { browser: string; on_device: { en: string | null; zh: string | null } };
  events: any[];
  kept: Map<string, Take>; // phrase id -> its kept take: the last take of the phrase that no retake replaced
  done: boolean;
}

export function readRun(dir: string): Run {
  const info = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
  const file = path.join(dir, "events.jsonl");
  const events = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const retaken = new Set(events.filter((e) => e.type === "retake").map((e) => `${e.phrase}#${e.attempt}`));
  const kept = new Map<string, Take>();
  for (const e of events) if (e.type === "take" && !retaken.has(`${e.phrase}#${e.attempt}`)) kept.set(e.phrase, e);
  return { id: path.basename(dir), dir, info, events, kept, done: events.some((e) => e.type === "done") };
}

// The run scored is the latest that reached the end with a kept take for every phrase. Run ids start with
// their creation time, so they sort in time order. Other runs (a try, a reload) are counted, not scored.
export function pickRun(runsDir: string): { run: Run | null; others: number } {
  const runs = existsSync(runsDir) ? readdirSync(runsDir).sort().map((id) => readRun(path.join(runsDir, id))) : [];
  const run = runs.filter((r) => r.done && PHRASES.every((p) => r.kept.has(p.id))).at(-1) ?? null;
  return { run, others: runs.length - (run ? 1 : 0) };
}

export interface WhisperRow {
  label: string; // from the file name: whisper_<label>.jsonl
  setup: { model: string; device: string; compute_type: string; cpu_threads: number; faster_whisper: string; load_ms: number };
  results: Map<string, { text: string; transcribe_ms: number }>; // "<phrase id>#<attempt>"
}

export function readWhisper(dir: string): WhisperRow[] {
  return readdirSync(dir)
    .filter((name) => /^whisper_[a-z0-9-]+\.jsonl$/.test(name))
    .sort()
    .map((name) => {
      const lines = readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const results = new Map(lines.filter((l) => l.type === "result").map((l) => [`${l.phrase}#${l.attempt}`, { text: l.text, transcribe_ms: l.transcribe_ms }]));
      return { label: name.slice("whisper_".length, -".jsonl".length), setup: lines.find((l) => l.type === "setup"), results };
    });
}

// The run's own rule (the plan's "What makes the run count"). Returns what fails it; empty means it counts.
export function runProblems(run: Run, whisper: WhisperRow[]): string[] {
  const problems: string[] = [];
  if (!run.done) problems.push("the run did not reach the end");
  const practice = run.events.filter((e) => e.type === "take" && e.phrase === "p-en").at(-1);
  if (!practice || practice.recognizer !== "used" || practiceHeard(PRACTICE[0], practice.browser_text ?? "").heard < PRACTICE_MIN_ENGLISH_WORDS) {
    problems.push(`the English practice phrase did not get ${PRACTICE_MIN_ENGLISH_WORDS} of its words`);
  }
  for (const phrase of PHRASES) {
    const take = run.kept.get(phrase.id);
    if (!take) {
      problems.push(`${phrase.id}: no kept take`);
      continue;
    }
    if (!(take.peak >= 4 * take.silence_level && take.peak > 0.001)) problems.push(`${phrase.id}: below the sound rule`);
    if (take.recognizer === "used" && take.browser_ms === null) problems.push(`${phrase.id}: the browser's recognizer did not end after the release`);
    for (const row of whisper) if (!row.results.has(`${phrase.id}#${take.attempt}`)) problems.push(`${phrase.id}: no Whisper result (${row.label})`);
  }
  return problems;
}

const LANGUAGES: [Lang, string][] = [["en", "English"], ["zh", "Mandarin"]];
const percent = (s: Score) => (s.units ? `${((100 * s.errors) / s.units).toFixed(1)}%` : "n/a");
const ms = (value: number | null) => (value === null ? "n/a" : `${Math.round(value)} ms`);
const delay = (values: number[]) => {
  const d = spread(values);
  return d.n ? `${ms(d.median)} (${ms(d.min)} to ${ms(d.max)}), n = ${d.n}` : "n/a";
};
const measure = (lang: Lang, s: Score) => `${lang === "en" ? "WER" : "CER"} ${percent(s)} (${s.errors} ${s.errors === 1 ? "error" : "errors"} in ${s.units} ${lang === "en" ? "words" : "characters"})`;

// The table and the run's summary: numbers only.
export function report(run: Run, others: number, whisper: WhisperRow[]): string {
  const count = (type: string, reason?: string) => run.events.filter((e) => e.type === type && (!reason || e.reason === reason)).length;
  const problems = runProblems(run, whisper);
  const practice = (id: string) => {
    const take = run.events.filter((e) => e.type === "take" && e.phrase === id).at(-1);
    const phrase = PRACTICE.find((p) => p.id === id)!;
    if (!take) return "none";
    if (take.recognizer !== "used") return "recorded without the recognizer";
    const heard = practiceHeard(phrase, take.browser_text ?? "");
    return `${heard.heard} of ${heard.of} ${phrase.lang === "en" ? "words" : "characters"}`;
  };
  const lines = [
    `Run ${run.id}; browser: ${run.info.browser}; on-device answers: en-US ${run.info.on_device.en ?? "none"}, zh-CN ${run.info.on_device.zh ?? "none"}`,
    `The run counts: ${problems.length ? `no (${problems.join("; ")})` : "yes"}`,
    `Kept takes: ${PHRASES.filter((p) => run.kept.has(p.id)).length} of ${PHRASES.length}; retakes: ${count("retake")}; void attempts: recognizer ${count("void", "recognizer")}, sound ${count("void", "sound")}, early release ${count("void", "early-release")}; other runs, not scored: ${others}`,
    `Preflight, last round: English practice phrase, ${practice("p-en")}; Mandarin practice phrase, ${practice("p-zh")}`,
    "",
    "| Recognizer | Where it ran | Language | Error rate | Phrases exactly right | Delay, release to text: median (range) |",
    "|---|---|---|---|---|---|",
  ];
  for (const [lang, name] of LANGUAGES) {
    const phrases = PHRASES.filter((p) => p.lang === lang);
    const takes = phrases.map((p) => run.kept.get(p.id)).filter((t): t is Take => t !== undefined);
    const used = takes.filter((t) => t.recognizer === "used");
    if (used.length < phrases.length) {
      lines.push(`| Browser (SpeechRecognition) | n/a | ${name} | not available: ${phrases.length - used.length} of ${phrases.length} phrases recorded without it | n/a | n/a |`);
    } else {
      const where = used.every((t) => t.process_locally) ? "on the device" : used.some((t) => t.process_locally) ? "mixed" : "the browser's speech service";
      const s = score(phrases.map((p) => ({ phrase: p, text: run.kept.get(p.id)!.browser_text ?? "" })));
      lines.push(`| Browser (SpeechRecognition, ${used[0].lang}) | ${where} | ${name} | ${measure(lang, s)} | ${s.exact} of ${s.phrases} | ${delay(used.map((t) => t.browser_ms!))} |`);
    }
    for (const row of whisper) {
      const pairs = phrases.flatMap((p) => {
        const take = run.kept.get(p.id);
        const result = take && row.results.get(`${p.id}#${take.attempt}`);
        return take && result ? [{ phrase: p, take, result }] : [];
      });
      const s = score(pairs.map(({ phrase, result }) => ({ phrase, text: result.text })));
      const where = `this computer, ${row.setup.device === "cuda" ? "GPU" : "CPU"}, ${row.setup.compute_type}`;
      lines.push(`| Whisper ${row.setup.model} (faster-whisper ${row.setup.faster_whisper}) | ${where} | ${name} | ${measure(lang, s)} | ${s.exact} of ${s.phrases} | ${delay(pairs.map(({ take, result }) => take.recorder_ms + result.transcribe_ms))} |`);
    }
  }
  for (const row of whisper) lines.push(`Whisper ${row.label}: model loaded in ${ms(row.setup.load_ms)} (not in the delays); ${row.setup.device === "cpu" ? `${row.setup.cpu_threads} CPU threads` : "GPU"}.`);
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runsDir = path.join(import.meta.dirname, "..", "stt_local", "runs");
  const { run, others } = pickRun(runsDir);
  if (!run) {
    console.log(`No complete run in stt_local/runs/ yet (${others} incomplete).`);
    process.exitCode = 1;
  } else {
    console.log(report(run, others, readWhisper(run.dir)));
  }
}
