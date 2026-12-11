// Card 9: the phrases read aloud for the speech-to-text comparison, fixed in the card's plan
// before any recording. Shared by the recording server (which gives them to the page), the scoring
// and the checks.

export type Lang = "en" | "zh";
export interface Phrase {
  id: string;
  lang: Lang;
  text: string;
}

// The language the browser's recognizer is told for each phrase (Whisper is told "en" or "zh").
export const RECOGNIZER_LANG: Record<Lang, string> = { en: "en-US", zh: "zh-CN" };

// Read first, not scored: they check that the recording and the recognizer both capture.
export const PRACTICE: Phrase[] = [
  { id: "p-en", lang: "en", text: "This is a practice sentence." },
  { id: "p-zh", lang: "zh", text: "这是一句练习。" },
];

// The English practice phrase must give at least this many of its 5 words, or the preflight runs once
// more. The Mandarin count is shown and saved, but it does not stop the run.
export const PRACTICE_MIN_ENGLISH_WORDS = 3;

// Short everyday phrases a carer might say to an older person: no numbers, names or contractions, and
// in Mandarin none of the sound-alike particles 的/地/得, 他/她/它 or 在/再.
export const PHRASES: Phrase[] = [
  { id: "e1", lang: "en", text: "Good morning, did you sleep well last night?" },
  { id: "e2", lang: "en", text: "Would you like a cup of tea?" },
  { id: "e3", lang: "en", text: "Let me help you stand up slowly." },
  { id: "e4", lang: "en", text: "Please take your medicine with some water." },
  { id: "e5", lang: "en", text: "Are you feeling warm enough today?" },
  { id: "e6", lang: "en", text: "Your daughter is coming to visit this afternoon." },
  { id: "e7", lang: "en", text: "Shall we go for a short walk outside?" },
  { id: "e8", lang: "en", text: "Tell me if anything hurts." },
  { id: "e9", lang: "en", text: "I can open the window for some fresh air." },
  { id: "e10", lang: "en", text: "Lunch is ready, are you hungry?" },
  { id: "z1", lang: "zh", text: "早上好，昨晚睡好了吗？" },
  { id: "z2", lang: "zh", text: "您想喝杯茶吗？" },
  { id: "z3", lang: "zh", text: "我扶您慢慢站起来。" },
  { id: "z4", lang: "zh", text: "请用温水把药吃了。" },
  { id: "z5", lang: "zh", text: "今天您冷不冷？" },
  { id: "z6", lang: "zh", text: "您女儿下午来看您。" },
  { id: "z7", lang: "zh", text: "我们去外面走一走吧。" },
  { id: "z8", lang: "zh", text: "哪里不舒服就告诉我。" },
  { id: "z9", lang: "zh", text: "我把窗户打开透透气。" },
  { id: "z10", lang: "zh", text: "该吃午饭了，您饿不饿？" },
];

// How many of a practice phrase's words (English) or characters (Mandarin) a result contains, each
// counted once. Case and punctuation are ignored. Only for the preflight: the scoring is in stt/score.ts.
export function practiceHeard(phrase: Phrase, result: string): { heard: number; of: number } {
  const units = (text: string) =>
    phrase.lang === "en"
      ? text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean)
      : Array.from(text.normalize("NFKC").replace(/[^\p{Script=Han}]/gu, ""));
  const wanted = new Set(units(phrase.text));
  const got = new Set(units(result));
  return { heard: [...wanted].filter((unit) => got.has(unit)).length, of: wanted.size };
}
