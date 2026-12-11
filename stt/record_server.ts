// Card 9a: a small local server for the speech-to-text comparison. It serves the recording page and
// saves each attempt (the recording, and what the browser's recognizer gave) under stt_local/, which git
// ignores, so no recording is ever committed or pushed. It needs no key and no database, and it listens
// on this computer only. The interview server is separate and unchanged.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PHRASES, PRACTICE, PRACTICE_MIN_ENGLISH_WORDS, RECOGNIZER_LANG, practiceHeard } from "./phrases.ts";

const page = readFileSync(path.join(import.meta.dirname, "record.html"), "utf8");
const phraseById = new Map([...PRACTICE, ...PHRASES].map((phrase) => [phrase.id, phrase]));
const MAX_AUDIO_BASE64 = 2_000_000; // about 1.5 MB of audio: minutes of speech, far more than a phrase
const EXTENSION: Record<string, string> = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a" };

const NewRun = z.object({
  browser: z.string().max(300),
  on_device: z.object({ en: z.string().max(40).nullable(), zh: z.string().max(40).nullable() }), // what available() answered
});

const run = z.string().max(80);
const phrase = z.string().refine((id) => phraseById.has(id), "unknown phrase id");
const attempt = z.number().int().min(1).max(50);
const ms = z.number().min(0).max(120_000);
const Event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("take"),
    run,
    phrase,
    attempt,
    mime: z.string().max(80),
    audio: z.string().min(1).max(MAX_AUDIO_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    recognizer: z.enum(["used", "not-available"]),
    lang: z.string().max(10), // the recognizer's language: must be the phrase's
    process_locally: z.boolean(),
    browser_text: z.string().max(2000).nullable(), // null when the recognizer was not used
    browser_ms: ms.nullable(), // release to the recognizer's end
    browser_error: z.literal("no-speech").nullable(), // after the release: an empty result, still scored
    recorder_ms: ms, // release to the recording being finished
    duration_ms: ms, // from "Read now" to the release
    peak: z.number().min(0).max(1), // the loudest 50 ms, as a level from 0 to 1
    silence_level: z.number().min(0).max(1), // the preflight's silence level, in force for this take
  }),
  z.object({ type: z.literal("void"), run, phrase, attempt, reason: z.enum(["recognizer", "sound", "early-release"]), detail: z.string().max(80) }),
  z.object({ type: z.literal("retake"), run, phrase, attempt }), // his slip: this take is replaced
  z.object({ type: z.literal("done"), run }),
]);

// dataDir holds runs/<run id>/: run.json, events.jsonl (one line per event, without audio) and one audio
// file per take, named <phrase id>-<attempt>.<extension>. Every name is built here, never taken from a request.
export function buildRecorder(dataDir: string): FastifyInstance {
  const app = Fastify({ bodyLimit: 3 * 1024 * 1024 });
  const runs = new Set<string>(); // only runs this server made can receive events
  const runDir = (id: string) => path.join(dataDir, "runs", id);

  app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(page));
  app.get("/phrases", async () => ({
    practice: PRACTICE,
    phrases: PHRASES,
    recognizer_lang: RECOGNIZER_LANG,
    practice_min_english_words: PRACTICE_MIN_ENGLISH_WORDS,
  }));

  app.post("/run", async (request, reply) => {
    const parsed = NewRun.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid request", issues: parsed.error.issues });
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
    mkdirSync(runDir(id), { recursive: true });
    const record = { run: id, created: new Date().toISOString(), ...parsed.data, recognizer_lang: RECOGNIZER_LANG, practice: PRACTICE, phrases: PHRASES };
    writeFileSync(path.join(runDir(id), "run.json"), JSON.stringify(record, null, 2) + "\n", "utf8");
    runs.add(id);
    return { run: id };
  });

  app.post("/event", async (request, reply) => {
    const parsed = Event.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid request", issues: parsed.error.issues });
    const event = parsed.data;
    if (!runs.has(event.run)) return reply.code(404).send({ error: "unknown run" });
    const at = new Date().toISOString();
    const log = (line: object) => appendFileSync(path.join(runDir(event.run), "events.jsonl"), JSON.stringify({ at, ...line }) + "\n", "utf8");
    if (event.type !== "take") {
      log(event);
      return { saved: null };
    }

    const said = phraseById.get(event.phrase)!;
    if (event.lang !== RECOGNIZER_LANG[said.lang]) return reply.code(400).send({ error: "language does not match the phrase" });
    const used = event.recognizer === "used";
    const fullResult = event.browser_text !== null && event.browser_ms !== null;
    const anyResult = event.browser_text !== null || event.browser_ms !== null || event.browser_error !== null;
    if (used ? !fullResult : anyResult) {
      return reply.code(400).send({ error: "the browser's result must be given exactly when its recognizer was used" });
    }
    const extension = EXTENSION[event.mime.split(";")[0].trim().toLowerCase()];
    if (!extension) return reply.code(400).send({ error: "not an audio type this page records" });
    const file = `${event.phrase}-${event.attempt}.${extension}`;
    const target = path.join(runDir(event.run), file);
    if (existsSync(target)) return reply.code(409).send({ error: "this attempt was already saved" });
    writeFileSync(target, Buffer.from(event.audio, "base64"));
    const { audio: _audio, ...rest } = event;
    log({ ...rest, file });

    // For the practice phrases only: how much the recognizer got, which the page shows.
    if (said.id.startsWith("p-") && used) {
      const counted = practiceHeard(said, event.browser_text ?? "");
      const enough = said.lang === "en" ? counted.heard >= PRACTICE_MIN_ENGLISH_WORDS : null; // Mandarin: shown, not a gate
      return { saved: file, practice: { ...counted, enough } };
    }
    return { saved: file };
  });

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STT_PORT ?? 3079);
  const app = buildRecorder(path.join(import.meta.dirname, "..", "stt_local"));
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`Recording page: http://127.0.0.1:${port}/`);
  console.log("Recordings are saved in stt_local/runs/, which git ignores. Press Ctrl+C to stop.");
}
