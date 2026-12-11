// Card 9a checks: the recording server for the speech-to-text comparison. Check 1 runs the server's rules
// in Node, with a data folder inside stt_local/ (which git ignores) that is removed afterwards. Check 2,
// the page in a browser with stand-ins, is the builder's run, and 3 is a person's recording run, so both
// are reported as UNKNOWN here, with where their results are. No database and no key are needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { buildRecorder } from "../stt/record_server.ts";
import { PHRASES, PRACTICE } from "../stt/phrases.ts";

const results: string[] = [];
async function check(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n=== ${name}`);
  try {
    await run();
    results.push(`PASS     ${name}`);
  } catch (err) {
    console.log(`error: ${err instanceof Error ? err.message : String(err)}`);
    results.push(`FAIL     ${name}`);
  }
}

await check("1. The recording server keeps to its rules", async () => {
  // The phrases as fixed before any recording: 71 English words, 81 Mandarin characters.
  const english = PHRASES.filter((p) => p.lang === "en");
  const mandarin = PHRASES.filter((p) => p.lang === "zh");
  const words = english.flatMap((p) => p.text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean));
  const characters = mandarin.flatMap((p) => Array.from(p.text.replace(/[^\p{Script=Han}]/gu, "")));
  console.log(`phrases: ${english.length} English (${words.length} words), ${mandarin.length} Mandarin (${characters.length} characters); practice: ${PRACTICE.length}`);
  assert.deepEqual([english.length, mandarin.length, words.length, characters.length, PRACTICE.length], [10, 10, 71, 81, 2]);
  assert.ok(!/\d/.test(PHRASES.map((p) => p.text).join("")), "no digits");
  assert.ok(!/[的地得他她它在再]/.test(mandarin.map((p) => p.text).join("")), "no sound-alike particles");

  // Git ignores everything the server writes.
  const ignored = (file: string) => {
    try {
      execFileSync("git", ["check-ignore", "-q", file]);
      return true;
    } catch {
      return false;
    }
  };
  console.log(`git ignores stt_local/runs/x/e1-1.webm: ${ignored("stt_local/runs/x/e1-1.webm")}; stt/record_server.ts: ${ignored("stt/record_server.ts")}`);
  assert.ok(ignored("stt_local/runs/x/e1-1.webm") && !ignored("stt/record_server.ts"));
  const source = readFileSync(path.join(import.meta.dirname, "..", "stt", "record_server.ts"), "utf8");
  assert.ok(source.includes('host: "127.0.0.1"'), "listens on this computer only");

  const dataDir = path.join(import.meta.dirname, "..", "stt_local", "check_card9a");
  rmSync(dataDir, { recursive: true, force: true });
  const app = buildRecorder(dataDir);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const post = async (route: string, body: unknown) => {
    const response = await fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  // A body over the server's limit, announced by its length: the server must answer 413 before reading
  // it. Only the start of the body is sent, because the server closes the connection after answering.
  const overLimit = (bytes: number) =>
    new Promise<{ status: number; body: any }>((resolve) => {
      let done = false;
      const finish = (status: number, text: string) => { if (!done) { done = true; resolve({ status, body: text }); } };
      const request = http.request(`${base}/event`, { method: "POST", headers: { "content-type": "application/json", "content-length": bytes } }, (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => { finish(response.statusCode ?? 0, text); request.destroy(); });
      });
      request.on("error", (err) => setTimeout(() => finish(-1, String(err)), 1000));
      request.write("{");
    });
  try {
    const page = await fetch(`${base}/`);
    const pageText = await page.text();
    console.log(`GET / -> ${page.status} ${page.headers.get("content-type")}, ${pageText.length} characters`);
    assert.equal(page.status, 200);
    assert.ok(pageText.includes('id="hold"') && pageText.includes('id="retake"') && pageText.includes("Read now"));
    const phrases = (await (await fetch(`${base}/phrases`)).json()) as any;
    assert.equal(phrases.phrases.length, 20);
    assert.deepEqual(phrases.recognizer_lang, { en: "en-US", zh: "zh-CN" });

    const created = await post("/run", { browser: "Stand-in 1", on_device: { en: "unavailable", zh: null } });
    const run = created.body.run as string;
    console.log(`POST /run -> ${created.status} ${run}`);
    assert.equal(created.status, 200);
    assert.match(run, /^[0-9T-]+Z-[0-9a-f]{6}$/);
    const runDir = path.join(dataDir, "runs", run);
    assert.equal(JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8")).phrases.length, 20);

    const audio = Buffer.from("stand-in audio bytes").toString("base64");
    const take = (over: object) => ({
      type: "take", run, phrase: "e1", attempt: 1, mime: "audio/webm;codecs=opus", audio,
      recognizer: "used", lang: "en-US", process_locally: false,
      browser_text: "good morning did you sleep well last night", browser_ms: 120, browser_error: null,
      recorder_ms: 15, duration_ms: 2500, peak: 0.2, silence_level: 0.01, ...over,
    });

    // Saved: the audio under a name the server builds, a Mandarin result intact in UTF-8.
    const kept = await post("/event", take({}));
    const mandarinText = "早上好，昨晚睡好了吗？";
    const keptZh = await post("/event", take({ phrase: "z1", lang: "zh-CN", browser_text: mandarinText }));
    const withoutRecognizer = await post("/event", take({ phrase: "z2", lang: "zh-CN", recognizer: "not-available", browser_text: null, browser_ms: null }));
    const noSpeech = await post("/event", take({ phrase: "e2", browser_text: "", browser_error: "no-speech" }));
    console.log(`takes saved: ${[kept, keptZh, withoutRecognizer, noSpeech].map((r) => `${r.status} ${r.body.saved}`).join(", ")}`);
    assert.deepEqual([kept, keptZh, withoutRecognizer, noSpeech].map((r) => r.body.saved), ["e1-1.webm", "z1-1.webm", "z2-1.webm", "e2-1.webm"]);
    assert.equal(readFileSync(path.join(runDir, "e1-1.webm"), "utf8"), "stand-in audio bytes");

    // The practice phrases: the count the page shows, and the English gate (at least 3 of 5 words).
    const practice = [
      await post("/event", take({ phrase: "p-en", browser_text: "This is a practice sentence." })),
      await post("/event", take({ phrase: "p-en", attempt: 2, browser_text: "this is" })),
      await post("/event", take({ phrase: "p-zh", lang: "zh-CN", browser_text: "这是一句练习" })),
    ].map((r) => r.body.practice);
    console.log(`practice: ${JSON.stringify(practice)}`);
    assert.deepEqual(practice, [{ heard: 5, of: 5, enough: true }, { heard: 2, of: 5, enough: false }, { heard: 6, of: 6, enough: null }]);

    // Refused: anything outside the rules, and nothing is written for it.
    // Each runs on its own, in order, so one result cannot change another.
    const refusals: [string, () => Promise<{ status: number; body: any }>, number][] = [
      ["unknown phrase id", () => post("/event", take({ phrase: "e99", attempt: 9 })), 400],
      ["a path as the phrase id", () => post("/event", take({ phrase: "../e1", attempt: 9 })), 400],
      ["a run this server did not make", () => post("/event", take({ run: "2026-12-16T00-00-00-000Z-abcdef", attempt: 9 })), 404],
      ["a path as the run id", () => post("/event", take({ run: "../../x", attempt: 9 })), 404],
      ["attempt 0", () => post("/event", take({ attempt: 0 })), 400],
      ["attempt 1.5", () => post("/event", take({ attempt: 1.5 })), 400],
      ["audio that is not base64", () => post("/event", take({ attempt: 9, audio: "abc$" })), 400],
      ["audio over the size cap", () => post("/event", take({ attempt: 9, audio: "A".repeat(2_000_004) })), 400],
      ["a body over the server's limit", () => overLimit(3_400_000), 413],
      ["not an audio type", () => post("/event", take({ attempt: 9, mime: "text/plain" })), 400],
      ["the wrong language for the phrase", () => post("/event", take({ attempt: 9, lang: "zh-CN" })), 400],
      ["used, but no browser result", () => post("/event", take({ attempt: 9, browser_text: null })), 400],
      ["not used, but a browser result", () => post("/event", take({ attempt: 9, recognizer: "not-available", browser_ms: null })), 400],
      ["an error other than no-speech", () => post("/event", take({ attempt: 9, browser_error: "network" })), 400],
      ["the same attempt saved twice", () => post("/event", take({})), 409],
      ["a void with an unknown reason", () => post("/event", { type: "void", run, phrase: "e3", attempt: 1, reason: "other", detail: "" }), 400],
      ["a run with no browser line", () => post("/run", { on_device: { en: null, zh: null } }), 400],
    ];
    for (const [name, send, expected] of refusals) {
      const { status } = await send();
      console.log(`${name}: ${status} (expected ${expected})`);
      assert.equal(status, expected, name);
    }

    // The other events, appended in order; no line carries audio.
    for (const event of [
      { type: "void", run, phrase: "e3", attempt: 1, reason: "recognizer", detail: "network" },
      { type: "void", run, phrase: "e3", attempt: 2, reason: "sound", detail: "peak 0.0010, silence 0.0100" },
      { type: "void", run, phrase: "e3", attempt: 3, reason: "early-release", detail: "released before Read now" },
      { type: "retake", run, phrase: "e1", attempt: 1 },
      { type: "done", run },
    ]) assert.equal((await post("/event", event)).status, 200);
    const lines = readFileSync(path.join(runDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    console.log(`events.jsonl: ${lines.map((l) => `${l.type}${l.phrase ? ":" + l.phrase : ""}`).join(", ")}`);
    assert.deepEqual(lines.map((l) => l.type), ["take", "take", "take", "take", "take", "take", "take", "void", "void", "void", "retake", "done"]);
    assert.ok(lines.every((l) => !("audio" in l)), "no audio in the event lines");
    assert.equal(lines.find((l) => l.phrase === "z1").browser_text, mandarinText);
    const files = readdirSync(runDir).sort();
    console.log(`files: ${files.join(", ")}`);
    assert.deepEqual(files, ["e1-1.webm", "e2-1.webm", "events.jsonl", "p-en-1.webm", "p-en-2.webm", "p-zh-1.webm", "run.json", "z1-1.webm", "z2-1.webm"]);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
  assert.ok(!existsSync(dataDir), "the check's data folder is removed");
});

console.log("\n=== 2. The page does what the run needs, in a browser with stand-ins for the microphone, the recorder and the recognizer");
console.log("builder's run in a browser, with a stand-in script that is not part of this repository.");
results.push("UNKNOWN  2. The page does what the run needs, in a browser with stand-ins (builder's run, not part of this script)");

console.log("\n=== 3. A person's recording run: 20 kept takes with the browser's results, and the run's own rule");
console.log("manual: needs a person and a microphone. The result goes into the README's measured numbers after the run.");
results.push("UNKNOWN  3. A person's recording run: 20 kept takes and the run's own rule (manual)");

console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
