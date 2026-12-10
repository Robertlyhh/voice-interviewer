// Card 8b-1 checks: the talk-over test. Check 1 runs the test's scoring, rule and order from the
// page's own file (public/turn_taking.js). Check 2a runs the server. 2b, the page in a browser with
// stand-ins, is the builder's run, and 3 is a person's run with speakers and a microphone, so both are
// reported as UNKNOWN here, with where their results are. No database is needed.
import assert from "node:assert/strict";
import { buildApp } from "../src/app.ts";
import type { Pool } from "pg";

// The same file the browser loads. A computed path, so TypeScript does not need its types.
const tt: any = await import(new URL("../public/turn_taking.js", import.meta.url).href);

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

await check("1. The test's scoring, rule and order are right", async () => {
  const { sentence, phrase } = tt.TALK_OVER;
  const words = (text: string) => text.toLowerCase().split(" ");
  const shared = words(phrase).filter((w) => words(sentence).includes(w));
  console.log(`sentence: ${new Set(words(sentence)).size} words; phrase: ${new Set(words(phrase)).size} words; shared: ${shared.length}`);
  assert.equal(new Set(words(sentence)).size, 13);
  assert.equal(new Set(words(phrase)).size, 8);
  assert.equal(shared.length, 0);

  // Counting: case and punctuation ignored, each word once, part of a word not counted.
  const counts = [
    tt.wordsHeard(phrase, "purple KITES, drift!"),
    tt.wordsHeard(phrase, "purple purple purple"),
    tt.wordsHeard(phrase, "kit lake silv"),
    tt.wordsHeard(sentence, "nothing like it at all"),
    tt.wordsHeard(sentence, "7 green"),
  ];
  console.log(`counts: ${JSON.stringify(counts)}`);
  assert.deepEqual(counts, [3, 1, 0, 0, 1]);
  assert.ok(!/\d/.test(sentence + phrase), "no digits in either text");

  // Other words: in neither text, each once; a word heard wrong and a numeral count.
  const others = [
    tt.otherWords("Several green turtle, purple kites! hello hello 7"),
    tt.otherWords("Several green turtles purple kites"),
    tt.otherWords(""),
  ];
  console.log(`other words: ${JSON.stringify(others)}`);
  assert.deepEqual(others, [3, 0, 0]);

  // The rule, on scripted results for the setup "own".
  const runOf = (run: number, voice: number, person: number, overPerson: number, overPage: number) => [
    { run, setup: "own", cell: "voice", pageWords: voice, personWords: 0 },
    { run, setup: "own", cell: "person", pageWords: 0, personWords: person },
    { run, setup: "own", cell: "over", pageWords: overPage, personWords: overPerson },
  ];
  const cases: [string, any[], boolean][] = [
    ["both runs pass", [...runOf(1, 0, 8, 7, 0), ...runOf(2, 1, 5, 5, 1)], true],
    ["run 2: only 4 of the person's words over the voice", [...runOf(1, 0, 8, 7, 0), ...runOf(2, 0, 8, 4, 0)], false],
    ["run 1: 2 of the voice's words heard with the voice alone", [...runOf(1, 2, 8, 7, 0), ...runOf(2, 0, 8, 7, 0)], false],
    ["run 2: 2 of the voice's words heard over the person", [...runOf(1, 0, 8, 7, 0), ...runOf(2, 0, 8, 7, 2)], false],
    ["run 2 missing", runOf(1, 0, 8, 7, 0), false],
    ["a part that did not run", [...runOf(1, 0, 8, 7, 0), ...runOf(2, 0, 8, 7, 0).map((r) => (r.cell === "voice" ? { ...r, pageWords: null } : r))], false],
  ];
  for (const [name, rows, expected] of cases) {
    const got = tt.qualifies(rows, "own");
    console.log(`${name}: qualifies ${got} (expected ${expected})`);
    assert.equal(got, expected, name);
  }
  assert.equal(tt.qualifies([...runOf(1, 0, 8, 7, 0), ...runOf(2, 0, 8, 7, 0)], "all"), false, "another setup's results do not count");

  // The order: two runs, the second with the setups reversed, three parts each.
  const plan = tt.talkOverPlan().map((p: any) => `${p.run}:${p.setup}:${p.cell}`);
  console.log(`order: ${plan.join(", ")}`);
  assert.deepEqual(plan, [
    "1:own:voice", "1:own:person", "1:own:over", "1:all:voice", "1:all:person", "1:all:over",
    "2:all:voice", "2:all:person", "2:all:over", "2:own:voice", "2:own:person", "2:own:over",
  ]);
});

await check("2a. The server serves the talk-over test and its logic", async () => {
  // The pages need no database; a stand-in pool is enough for these two routes.
  const app = buildApp({} as Pool);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const page = await fetch(`${base}/echo-check`);
    const pageText = await page.text();
    const script = await fetch(`${base}/turn_taking.js`);
    const scriptText = await script.text();
    console.log(`GET /echo-check -> ${page.status} ${page.headers.get("content-type")}, ${pageText.length} characters`);
    console.log(`GET /turn_taking.js -> ${script.status} ${script.headers.get("content-type")}, ${scriptText.length} characters`);
    assert.equal(page.status, 200);
    assert.ok(pageText.includes('id="run"') && pageText.includes('id="prompt"'), "the test's button and prompt");
    assert.ok(pageText.includes('from "/turn_taking.js"') && pageText.includes("talkOverPlan()"), "the page runs the shared order");
    assert.equal(script.status, 200);
    assert.ok(scriptText.includes("export function qualifies") && scriptText.includes("export const TALK_OVER"), "the shared rule");
  } finally {
    await app.close();
  }
});

console.log("\n=== 2b. The page runs its parts in order, in a browser with stand-ins for the microphone, the recognizer and the voice");
console.log("builder's run in a browser, with a stand-in script that is not part of this repository.");
results.push("UNKNOWN  2b. The page runs its parts in order, in a browser with stand-ins (builder's run, not part of this script)");

console.log("\n=== 3. A talk-over run by a person: the counts, the browser version, and which setup qualifies");
console.log("manual: needs a person, speakers and a microphone. The result is in the README's measured numbers.");
results.push("UNKNOWN  3. A talk-over run by a person: the counts, the browser version, and which setup qualifies (manual)");

console.log(`\n${results.join("\n")}`);
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
