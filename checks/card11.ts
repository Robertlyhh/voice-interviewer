// Card 11 checks: push to talk keeps listening when the pointer slides off the held button. Check 1 is a
// text check of the button's wiring in public/index.html. Check 2, real pointer input in the built-in
// browser, is the builder's run (its script is not part of the repository), and check 3 is a person's run, so both are
// reported as UNKNOWN here. No database and no key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const recordingPage = readFileSync(new URL("../stt/record.html", import.meta.url), "utf8");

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

await check("1. The button keeps the pointer while it is held, and only letting go ends the turn (a text check)", async () => {
  // The press: the pointer is captured inside a guard, so a failed capture still starts the turn.
  const press = /talk\.addEventListener\("pointerdown", \(event\) => \{\s*try \{\s*talk\.setPointerCapture\(event\.pointerId\);\s*\} catch \{\}[^\n]*\n\s*startTalking\(\);\s*\}\);/.test(page);
  // The end: let go (wherever the pointer is), cancelled by the browser, or the capture lost.
  const ends = /for \(const type of (\["pointerup", "pointercancel", "lostpointercapture"\]\)) talk\.addEventListener\(type, stopTalking\);/.exec(page);
  // Every listener on the button, and any listener for the pointer leaving it.
  const listeners = [...page.matchAll(/talk\.addEventListener\(("\w+"|\w+)/g)].map((m) => m[1]);
  const leave = page.includes("pointerleave");
  // The recording page (Card 9a) ends a take on the same three events.
  const sameAsRecording = ends !== null && recordingPage.includes(`for (const type of ${ends[1].slice(0, -1)})`);
  console.log(`capture on press, in a guard: ${press}; ends on ${ends ? ends[1].slice(0, -1) : "(not found)"}; listeners on the button: ${JSON.stringify(listeners)}; pointerleave anywhere in the page: ${leave}; same three events as the recording page: ${sameAsRecording}`);
  assert.ok(press, "the press captures the pointer inside a guard, then starts the turn");
  assert.ok(ends, "the turn ends on pointerup, pointercancel and lostpointercapture");
  assert.deepEqual(listeners, ['"pointerdown"', "type"]);
  assert.equal(leave, false);
  assert.ok(sameAsRecording);
});

console.log("\n=== 2. The page with real pointer input");
console.log("the builder's run in a browser, with real pointer input; its script is not part of the repository.");
results.push("UNKNOWN  2. The page with real pointer input (the builder's run)");

console.log("\n=== 3. A person slides off the held button while talking");
console.log("manual: needs a person at the microphone.");
results.push("UNKNOWN  3. A person slides off the held button while talking (manual)");

console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
