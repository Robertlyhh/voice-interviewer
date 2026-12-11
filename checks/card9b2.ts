// Card 9b-2 checks: Whisper on this computer. Check 1 compares the project's Python environment with the
// pinned lists and finds the model inside stt_local/. Check 2 is a smoke test, not data: Windows' built-in
// voices read the 20 phrases (no person's voice), stt/whisper_run.py transcribes them on the CPU and, if it
// loads, on the GPU, and the scorer reads the result. Both need this computer's Python environment, model
// and voices, so elsewhere (on GitHub) they print UNKNOWN. Check 3, the table from a person's recording
// run, is manual. The smoke test's folder inside stt_local/ (which git ignores) is removed afterwards.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PHRASES } from "../stt/phrases.ts";
import { readRun, readWhisper, report, runProblems, score, spread } from "../stt/score.ts";

const ROOT = path.join(import.meta.dirname, "..");
const LOCAL = path.join(ROOT, "stt_local");
const python = path.join(LOCAL, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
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
const ignored = (file: string) => {
  try {
    execFileSync("git", ["check-ignore", "-q", file]);
    return true;
  } catch {
    return false;
  }
};

const name1 = "1. The Python environment is as pinned, and the model is inside stt_local/";
const name2 = "2. Smoke test, not data: Whisper transcribes phrases read by Windows' voices, and the scorer reads the result";
if (!existsSync(python) || process.platform !== "win32") {
  for (const name of [name1, name2]) {
    console.log(`\n=== ${name}\nnot here: needs this computer's Python environment (stt_local/venv), the model and Windows' voices.`);
    results.push(`UNKNOWN  ${name} (this computer only)`);
  }
} else {
  await check(name1, async () => {
    const normalize = (line: string) => line.trim().toLowerCase().replace(/_/g, "-");
    const pinned = (file: string) => readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#")).map(normalize);
    const installed = execFileSync(python, ["-m", "pip", "freeze"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean).map(normalize).sort();
    const gpu = installed.some((l) => l.startsWith("nvidia-cudnn-cu12=="));
    const expected = [...pinned("stt/requirements.txt"), ...(gpu ? pinned("stt/requirements-gpu.txt") : [])].sort();
    console.log(`installed: ${installed.length} packages; pinned: ${expected.length} (GPU part installed: ${gpu})`);
    console.log(`not pinned: ${installed.filter((l) => !expected.includes(l)).join(", ") || "none"}; pinned, not installed: ${expected.filter((l) => !installed.includes(l)).join(", ") || "none"}`);
    assert.deepEqual(installed, expected);

    const snapshots = path.join(LOCAL, "models", "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo", "snapshots");
    const revisions = readdirSync(snapshots);
    const size = statSync(path.join(snapshots, revisions[0], "model.bin")).size;
    console.log(`model: mobiuslabsgmbh/faster-whisper-large-v3-turbo, revision ${revisions.join(", ")}, model.bin ${(size / 1e6).toFixed(1)} MB`);
    assert.equal(revisions.length, 1);
    assert.ok(size > 1.6e9);
    assert.ok(ignored("stt_local/venv/x") && ignored("stt_local/models/x") && ignored("stt_local/hf_home/x"), "git ignores the environment and the model");
  });

  await check(name2, async () => {
    const base = path.join(LOCAL, "check_card9b2");
    const dir = path.join(base, "runs", "2026-01-01T00-00-00-000Z-000000");
    rmSync(base, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      // The clips. e2-1 is a wrong take, retaken; "long" is about 10 s, against the short phrases, because
      // Whisper works on 30-second windows.
      const english = "Microsoft Zira Desktop";
      const clips = [
        { file: "e2-1.wav", voice: english, text: "This take is the wrong one." },
        ...PHRASES.map((p) => ({ file: `${p.id}-${p.id === "e2" ? 2 : 1}.wav`, voice: p.lang === "en" ? english : "Microsoft Huihui Desktop", text: p.text })),
        { file: "long-1.wav", voice: english, text: PHRASES.filter((p) => p.lang === "en").slice(0, 5).map((p) => p.text).join(" ") },
      ];
      const list = path.join(base, "clips.json");
      writeFileSync(list, JSON.stringify(clips), "utf8");
      const script = [
        "Add-Type -AssemblyName System.Speech",
        `$clips = Get-Content -Raw -Encoding UTF8 -Path '${list}' | ConvertFrom-Json`,
        `foreach ($c in $clips) { $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoice($c.voice); $s.SetOutputToWaveFile((Join-Path '${dir}' $c.file)); $s.Speak($c.text); $s.Dispose() }`,
      ].join("\n");
      execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);

      const take = (phrase: string, attempt: number, lang: string) => ({
        type: "take", phrase, attempt, file: `${phrase}-${attempt}.wav`, recognizer: "not-available", lang, process_locally: false,
        browser_text: null, browser_ms: null, browser_error: null, recorder_ms: 20, duration_ms: 2000, peak: 0.2, silence_level: 0.005,
      });
      // The English practice take, as if the browser had heard it: the run's own rule asks for it. Whisper skips it.
      const practice = { ...take("p-en", 1, "en-US"), recognizer: "used", browser_text: "this is a practice sentence", browser_ms: 100 };
      const events = [
        practice,
        take("e2", 1, "en-US"),
        { type: "retake", phrase: "e2", attempt: 1 },
        ...PHRASES.map((p) => take(p.id, p.id === "e2" ? 2 : 1, p.lang === "en" ? "en-US" : "zh-CN")),
        take("long", 1, "en-US"),
        { type: "done" },
      ];
      writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      writeFileSync(path.join(dir, "run.json"), JSON.stringify({ browser: "none (smoke test)", on_device: { en: null, zh: null } }), "utf8");
      console.log(`clips: ${clips.length} WAV files read by ${english} and Microsoft Huihui Desktop`);

      const env = { ...process.env, TMP: path.join(LOCAL, "tmp"), TEMP: path.join(LOCAL, "tmp") };
      const transcribe = (device: string) => spawnSync(python, [path.join(ROOT, "stt", "whisper_run.py"), "--device", device, "--run", dir], { encoding: "utf8", env });
      const cpu = transcribe("cpu");
      console.log(`CPU: ${cpu.stdout.trim() || cpu.stderr.trim().split("\n").at(-1)}`);
      assert.equal(cpu.status, 0, "Whisper runs on the CPU");
      const gpu = transcribe("cuda");
      console.log(`GPU: ${gpu.status === 0 ? gpu.stdout.trim() : `did not run: ${gpu.stderr.trim().split("\n").at(-1)}`}`);

      const rows = readWhisper(dir);
      const run = readRun(dir);
      for (const row of rows) {
        const lines = readFileSync(path.join(dir, `whisper_${row.label}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        const found = lines.filter((l) => l.type === "result");
        assert.equal(found.length, 21, `${row.label}: one result per kept take`);
        assert.ok(found.every((r) => r.text.length > 0), `${row.label}: text came back for every clip`);
        assert.equal(found.find((r) => r.phrase === "e2").attempt, 2, `${row.label}: the retaken take is not transcribed`);
        // The result is lazy: most of the time is spent reading the text out, and the timer includes it.
        const call = found.reduce((n, r) => n + r.call_ms, 0);
        const work = found.reduce((n, r) => n + r.transcribe_ms, 0);
        const long = found.find((r) => r.phrase === "long");
        const short = found.filter((r) => r.phrase !== "long" && r.language === "en");
        const shortTimes = spread(short.map((r) => r.transcribe_ms));
        const shortAudio = spread(short.map((r) => r.audio_s));
        console.log(`${row.label}: the calls took ${Math.round(call)} ms of ${Math.round(work)} ms in all; the ${long.audio_s} s clip took ${Math.round(long.transcribe_ms)} ms, the English phrases (${shortAudio.min} to ${shortAudio.max} s) a median of ${Math.round(shortTimes.median!)} ms`);
        assert.ok(call < work / 2, `${row.label}: the timer covers the work done while the text is read`);
        // A sanity bound only: a synthetic voice is not a person, so these rates are not results.
        for (const lang of ["en", "zh"] as const) {
          const phrases = PHRASES.filter((p) => p.lang === lang);
          const s = score(phrases.map((p) => ({ phrase: p, text: row.results.get(`${p.id}#${run.kept.get(p.id)!.attempt}`)!.text })));
          console.log(`${row.label} ${lang}: ${s.errors} errors in ${s.units} (smoke test only)`);
          assert.ok(s.errors / s.units <= 0.25, `${row.label} ${lang}: the text is in the right language and mostly right`);
        }
      }
      assert.ok(rows.some((r) => r.label === "cpu-int8"), "a CPU row");
      assert.deepEqual(runProblems(run, rows), []);
      const table = report(run, 0, rows);
      console.log(`The table from the smoke test (a synthetic voice, so not data):\n${table}`);
      assert.equal(PHRASES.filter((p) => table.includes(p.text)).length, 0, "no phrase text in the table");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

console.log("\n=== 3. The table from a person's recording run, with Whisper's rows, by the rules fixed before the run");
console.log("manual: needs a person's recording run. The result goes into the README's measured numbers after the run.");
results.push("UNKNOWN  3. The table from a person's recording run, with Whisper's rows (manual)");

console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
