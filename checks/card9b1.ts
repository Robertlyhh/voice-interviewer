// Card 9b-1 checks: the scoring of the speech-to-text comparison. Check 1 runs the measures on scripted
// texts. Check 2 makes runs through the recording server (9a), adds a scripted Whisper file, and scores
// them, in a data folder inside stt_local/ (which git ignores) that is removed afterwards. Check 3 is the
// table from a person's recording run, so it is reported as UNKNOWN here. No database, key or model needed.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildRecorder } from "../stt/record_server.ts";
import { PHRASES } from "../stt/phrases.ts";
import { editDistance, pickRun, readRun, readWhisper, report, runProblems, score, spread, units } from "../stt/score.ts";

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
const phrase = (id: string) => PHRASES.find((p) => p.id === id)!;

await check("1. The measures are right on scripted texts", async () => {
  // Normalization: case, punctuation and hyphens in English; punctuation, spaces, full-width forms and
  // Traditional characters in Mandarin. Digits are not turned into words.
  const e1 = phrase("e1");
  const english: [string, number][] = [
    ["Good morning, did you sleep well last night?", 0],
    ["GOOD morning! Did you sleep-well, last night", 0],
    ["good morning did you sleep last night", 1], // a deletion
    ["good morning did you sleep well last night tonight", 1], // an insertion
    ["good mourning did you sleep well last night", 1], // a substitution
    ["", 8], // empty: all deletions
  ];
  for (const [text, expected] of english) {
    const got = editDistance(units("en", e1.text), units("en", text));
    console.log(`e1 against "${text}": ${got} (expected ${expected})`);
    assert.equal(got, expected);
  }
  assert.equal(editDistance(units("en", phrase("e9").text), units("en", "I can open the window for 2 fresh air")), 1, "a digit counts as an error");
  const z1 = phrase("z1");
  const mandarinCases: [string, number][] = [
    ["早上好，昨晚睡好了吗？", 0],
    ["早上好，昨晚睡好了嗎？", 0], // Traditional 嗎
    ["早上好 昨晚睡好了吗", 0], // spaces, no punctuation
    ["早上好！昨晚睡好了吗?", 0], // full-width and half-width punctuation
    ["早上好昨晚睡得好吗", 2],
    ["", 9],
  ];
  for (const [text, expected] of mandarinCases) {
    const got = editDistance(units("zh", z1.text), units("zh", text));
    console.log(`z1 against "${text}": ${got} (expected ${expected})`);
    assert.equal(got, expected);
  }
  assert.equal(units("zh", "ＯＫ").join(""), "OK", "full-width letters become half-width");
  assert.equal(units("zh", "哪裡不舒服就告訴我").join(""), "哪里不舒服就告诉我", "Traditional to Simplified");

  // The references: 71 English words; 81 Mandarin characters, which the converter leaves unchanged.
  const english71 = PHRASES.filter((p) => p.lang === "en").reduce((n, p) => n + units("en", p.text).length, 0);
  const mandarin = PHRASES.filter((p) => p.lang === "zh");
  const unchanged = mandarin.every((p) => units("zh", p.text).join("") === p.text.replace(/[，。？]/g, ""));
  const mandarin81 = mandarin.reduce((n, p) => n + units("zh", p.text).length, 0);
  console.log(`references: ${english71} English words; ${mandarin81} Mandarin characters, unchanged by the converter: ${unchanged}`);
  assert.deepEqual([english71, mandarin81, unchanged], [71, 81, true]);

  // Pooled: total errors over total units; exact phrases counted.
  const pooled = score([
    { phrase: e1, text: "good morning did you sleep last night" },
    { phrase: phrase("e8"), text: "Tell me if anything hurts." },
    { phrase: phrase("e10"), text: "" },
  ]);
  console.log(`pooled: ${JSON.stringify(pooled)}`);
  assert.deepEqual(pooled, { errors: 7, units: 19, exact: 1, phrases: 3 });

  const spreads = [spread([3, 1, 2]), spread([4, 1, 3, 2]), spread([])];
  console.log(`spreads: ${JSON.stringify(spreads)}`);
  assert.deepEqual(spreads, [{ n: 3, median: 2, min: 1, max: 3 }, { n: 4, median: 2.5, min: 1, max: 4 }, { n: 0, median: null, min: null, max: null }]);
});

await check("2. A run is read, chosen and scored by the rules, and the table shows numbers only", async () => {
  const dataDir = path.join(import.meta.dirname, "..", "stt_local", "check_card9b1");
  rmSync(dataDir, { recursive: true, force: true });
  const app = buildRecorder(dataDir);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const post = async (route: string, body: object) => {
    const response = await fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, `${route} ${JSON.stringify(body).slice(0, 80)}`);
    return (await response.json()) as any;
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5)); // runs made a few ms apart sort in order
  const audio = Buffer.from("stand-in audio").toString("base64");
  const take = (run: string, id: string, attempt: number, over: object = {}) => {
    const p = phrase(id) ?? { lang: id === "p-zh" ? "zh" : "en" };
    return post("/event", {
      type: "take", run, phrase: id, attempt, mime: "audio/webm;codecs=opus", audio,
      recognizer: "used", lang: p.lang === "zh" ? "zh-CN" : "en-US", process_locally: false,
      browser_text: (phrase(id)?.text ?? "") , browser_ms: 100, browser_error: null,
      recorder_ms: 20, duration_ms: 2000, peak: 0.2, silence_level: 0.005, ...over,
    });
  };
  const newRun = async () => (await post("/run", { browser: "Stand-in 1", on_device: { en: "unavailable", zh: "unavailable" } })).run as string;
  const practice = async (run: string) => {
    await take(run, "p-en", 1, { browser_text: "this is a practice sentence" });
    await take(run, "p-zh", 1, { browser_text: "这是一句练习" });
  };

  // D (oldest): complete, but one kept take is below the sound rule.
  const d = await newRun();
  await practice(d);
  for (const p of PHRASES) await take(d, p.id, 1, p.id === "e1" ? { peak: 0.01 } : {});
  await post("/event", { type: "done", run: d });
  await pause();
  // A: complete; the Mandarin recognizer could not run from z9 on.
  const a = await newRun();
  await practice(a);
  for (const p of PHRASES) {
    await take(a, p.id, 1, p.id === "z9" || p.id === "z10" ? { recognizer: "not-available", browser_text: null, browser_ms: null } : {});
  }
  await post("/event", { type: "done", run: a });
  await pause();
  // B: complete, with a retake and void attempts: the run that must be chosen.
  const b = await newRun();
  await practice(b);
  const browser: Record<string, string> = {
    e4: "please take your medicine with water", // 1 deletion
    e8: "", // no-speech: 5 deletions
    e9: "I can open the window for 2 fresh air", // 1 substitution
    z3: "我服您慢慢站起来", // 1 substitution
    z5: "今天你冷不冷", // 1 substitution
  };
  const attempts: Record<string, number> = { e2: 2, e3: 2, e5: 3, e7: 2 };
  await take(b, "e1", 1);
  await take(b, "e2", 1);
  await post("/event", { type: "retake", run: b, phrase: "e2", attempt: 1 });
  await post("/event", { type: "void", run: b, phrase: "e3", attempt: 1, reason: "recognizer", detail: "network" });
  await post("/event", { type: "void", run: b, phrase: "e5", attempt: 1, reason: "sound", detail: "" });
  await post("/event", { type: "void", run: b, phrase: "e5", attempt: 2, reason: "sound", detail: "" });
  await post("/event", { type: "void", run: b, phrase: "e7", attempt: 1, reason: "early-release", detail: "" });
  let i = 0;
  for (const p of PHRASES) {
    if (p.id === "e1") continue;
    const zh = p.lang === "zh";
    await take(b, p.id, attempts[p.id] ?? 1, {
      browser_text: browser[p.id] ?? p.text,
      browser_error: p.id === "e8" ? "no-speech" : null,
      browser_ms: zh ? 200 + 10 * (i - 9) : 100 + 10 * (i + 1),
    });
    i += 1;
  }
  await post("/event", { type: "done", run: b });
  await pause();
  // C (newest): a try that stopped after the preflight.
  const c = await newRun();
  await practice(c);
  await app.close();

  // A scripted Whisper file for B: Traditional characters in four Mandarin results, two errors in all.
  const whisperText: Record<string, string> = {
    e6: "Your daughter's coming to visit this afternoon.", // 2 errors
    z1: "早上好，昨晚睡好了嗎？", z2: "您想喝杯茶嗎？", z4: "請用溫水把藥吃了。", z8: "哪裡不舒服就告訴我。", z10: "該吃午飯了，您餓不餓？",
    z7: "我们去外面走走吧。", // 1 deletion
  };
  const bDir = path.join(dataDir, "runs", b);
  const whisperLines = [
    { type: "setup", model: "large-v3-turbo", device: "cpu", compute_type: "int8", cpu_threads: 8, faster_whisper: "1.2.1", load_ms: 3000 },
    ...PHRASES.map((p, k) => ({ type: "result", phrase: p.id, attempt: attempts[p.id] ?? 1, text: whisperText[p.id] ?? p.text, transcribe_ms: (p.lang === "en" ? 500 : 600) + 10 * (k % 10) })),
  ];
  writeFileSync(path.join(bDir, "whisper_cpu-int8.jsonl"), whisperLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  try {
    const { run, others } = pickRun(path.join(dataDir, "runs"));
    console.log(`chosen: ${run?.id === b ? "B, the latest complete run" : run?.id}; other runs: ${others}`);
    assert.equal(run?.id, b);
    assert.equal(others, 3);
    assert.equal(run!.kept.get("e2")!.attempt, 2, "the retaken take is not kept");
    assert.deepEqual(runProblems(run!, readWhisper(bDir)), []);
    assert.deepEqual(runProblems(readRun(path.join(dataDir, "runs", d)), []), ["e1: below the sound rule"]);
    assert.deepEqual(runProblems(readRun(path.join(dataDir, "runs", c)), []).slice(0, 2), ["the run did not reach the end", "e1: no kept take"]);

    const table = report(run!, others, readWhisper(bDir));
    console.log(table);
    const expected = [
      "| Browser (SpeechRecognition, en-US) | the browser's speech service | English | WER 9.9% (7 errors in 71 words) | 7 of 10 | 145 ms (100 ms to 190 ms), n = 10 |",
      "| Whisper large-v3-turbo (faster-whisper 1.2.1) | this computer, CPU, int8 | English | WER 2.8% (2 errors in 71 words) | 9 of 10 | 565 ms (520 ms to 610 ms), n = 10 |",
      "| Browser (SpeechRecognition, zh-CN) | the browser's speech service | Mandarin | CER 2.5% (2 errors in 81 characters) | 8 of 10 | 245 ms (200 ms to 290 ms), n = 10 |",
      "| Whisper large-v3-turbo (faster-whisper 1.2.1) | this computer, CPU, int8 | Mandarin | CER 1.2% (1 error in 81 characters) | 9 of 10 | 665 ms (620 ms to 710 ms), n = 10 |",
      "The run counts: yes",
      "Kept takes: 20 of 20; retakes: 1; void attempts: recognizer 1, sound 2, early release 1; other runs, not scored: 3",
      "Preflight, last round: English practice phrase, 5 of 5 words; Mandarin practice phrase, 6 of 6 characters",
    ];
    for (const line of expected) assert.ok(table.includes(line), `missing: ${line}`);
    const tableA = report(readRun(path.join(dataDir, "runs", a)), 0, []);
    assert.ok(tableA.includes("| Browser (SpeechRecognition) | n/a | Mandarin | not available: 2 of 10 phrases recorded without it | n/a | n/a |"), "a language the browser could not finish");

    // Numbers only: no reference phrase and no recognized text appears in the table.
    const texts = [...PHRASES.map((p) => p.text), ...Object.values(browser).filter(Boolean), ...Object.values(whisperText)];
    const leaked = texts.filter((text) => table.includes(text) || tableA.includes(text));
    console.log(`texts found in the tables: ${leaked.length}`);
    assert.equal(leaked.length, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
  assert.ok(!existsSync(dataDir), "the check's data folder is removed");
});

console.log("\n=== 3. The table from a person's recording run, by the rules fixed before the run");
console.log("manual: needs a person's recording run. The result goes into the README's measured numbers after the run.");
results.push("UNKNOWN  3. The table from a person's recording run (manual)");

console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
