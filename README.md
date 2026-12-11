# Voice interviewer

A small AI interviewer for user research.
- A researcher writes a study: a goal and up to five guide questions.
- A participant opens the study's link and answers by voice or by typing. Voice is push to talk, or hands-free if the participant chooses it at the start.
- The interviewer asks each guide question in order, with at most one follow-up per question.
- Every turn is saved in PostgreSQL.
- An analysis groups the completed interviews into themes, each backed by quotes found word for word in the answers.

TypeScript on Node.js, Fastify, PostgreSQL, Claude through the Anthropic SDK, and the browser's own speech recognition and speech synthesis. It runs on one computer (127.0.0.1), for a researcher and the people they interview there.

## The parts

```mermaid
flowchart LR
  P["Participant's browser<br/>interview page<br/>speech to text, text to speech"] -- "answers, stage timings" --> S["Node.js server<br/>(Fastify)"]
  R["Researcher's browser<br/>studies and results pages"] -- "studies, analysis" --> S
  S -- "one model call per answer,<br/>three tools" --> C["Claude API"]
  S -- "one call per analysis,<br/>JSON schema" --> C
  S -- "studies, turns, state,<br/>events, themes" --> D[("PostgreSQL")]
```

| Part | Files |
|---|---|
| Schema | `migrations/001_initial_schema.sql`, `migrations/002_theme_quotes.sql`, run by `src/migrate.ts` |
| HTTP routes | `src/app.ts`; `src/server.ts` starts it |
| The interview agent | `src/agent.ts` (one answer, one model call, one action), `src/tools.ts` (the three tools as guarded updates) |
| The model | `src/model.ts` (Claude, behind a small interface) |
| Theme analysis | `src/analysis.ts` |
| Pages | `public/studies.html` (researcher), `public/index.html` (participant), `public/results.html` (results), `public/echo_check.html` (speaker test) |
| Hands-free turn logic | `public/turn_taking.js`, loaded by the participant page and tested by a check |
| Checks | `checks/` (a fake model, a fake analyst and a local stand-in for the API, so no key is needed) |
| Latency benchmark | `bench/latency.ts`: the same scripted interview, streamed and not streamed |

## Design rules
1. **State lives in the database, not in memory.** The server rebuilds the conversation from `turns` on every answer. Stop the server in the middle of an interview, start it again, and the interview continues.
2. **The model asks; the server decides.** Each answer gets one action from three tools: `ask_followup`, `next_question` and `end_interview`. Each tool is an update guarded by the interview's rules.
3. **One follow-up per question.** The server counts. A second follow-up is refused, and the refusal goes back to the model as a tool error.
4. **Every write is safe to retry.** A turn is unique by interview and sequence number. A repeated answer returns the saved reply without calling the model again.
5. **Every model call and tool call is logged** in `agent_events` with its latency. The model call is streamed, and also logs when the first data arrived and when the reply's first word was known. The browser adds its speech-to-text and text-to-speech times.
6. **Keys only in environment variables.** Never in files, logs or git.
7. **Participants:** first name only, and consent before the first question.
8. **Themes keep only real quotes.** A quote is saved only if it appears word for word in a participant's answer in a completed interview of that study. A theme left without a quote is not saved.

## Measured numbers
From the author's own test runs: one person, small samples. Not yet from other participants.

| What | Result | When, sample |
|---|---|---|
| Model call per answer, text interview | 983 to 3871 ms, mean 2030 ms (the whole call, not the time to the first word) | 2026-11-24, 1 interview, 5 calls |
| Cost of that interview | about $0.03, computed from the logged tokens at list prices | 2026-11-24, 1 interview |
| Voice: speech to text, from letting go to the final text | 82 to 147 ms | 2026-11-24, 3 spoken answers |
| Voice: model call | 1190 to 2659 ms | 2026-11-24, 3 spoken answers |
| Voice: text to speech, from the reply arriving to the voice starting | 103 to 116 ms | 2026-11-24, 3 spoken answers |
| Voice: the four logged stages added up, from letting go to the voice starting (network time between them not included) | 1.4 to 2.8 s, of which the model call is 84 to 93% | 2026-11-24, 3 spoken answers |
| Speech recognition, one test sentence | the number was heard correctly; an unusual name was not | 2026-11-24, 1 sentence |
| Scripted benchmark: model call per answer, streamed / not streamed (medians) | follow-up 1696 / 1788 ms; next question 1454 / 1571 ms; ending 1832 / 2318 ms | 2026-12-09, 6 interviews, 30 calls |
| Streamed follow-ups: how long before the call's end the first word was known | 329 ms (median), from 274 to 416 ms | 2026-12-09, 5 calls |
| Speaking a follow-up from its first phrase break instead of its end (estimate) | the voice would start about 56 ms sooner (median); 0 ms for 5 of the 12 questions | 2026-12-09, 12 follow-up questions |
| Hands-free with a 1.5 s silence wait | all 6 answers ended by silence, and several were cut off mid-thought | 2026-12-09, 1 person, 6 answers |
| Hands-free with a 5 s wait: the longest pause inside each answer | 0.5 to 3.0 s; 3 of the 6 answers had a pause longer than 1.5 s | 2026-12-09, 1 person, 6 answers |
| Hands-free with the 4 s default | all 6 answers ended by silence, none cut off; the longest pause inside each answer was 0.3 to 2.1 s | 2026-12-09, 1 person, 6 answers |
| Speaker test: how many of the page's own 13 spoken words the recognizer heard back through the speakers | the recognizer's own microphone 0 (this did not hold: the talk-over test below heard 12 and 13); a microphone track with echo cancellation on 11; with echo cancellation "all" 0 | 2026-12-09, Chrome 158, 1 run per setup |
| Talk-over test: the voice's 13 words and a person's 8 words heard, with the voice alone, the person alone, and the person over the voice (two runs) | the recognizer's own microphone: 12 and 13 of the voice's words with the voice alone, and the person's 6 and 2 alone. A track with echo cancellation "all": none of the voice's words, but the person's 3 and 1 alone, and 0 and 4 over the voice. No setup met the rule fixed before the run (at least 5 of the person's 8 words, at most 1 of the voice's 13, in both runs) | 2026-12-10, 1 person, Chrome 158, speakers |
| Speech to text, error rate: the browser's recognizer beside Whisper `large-v3-turbo` (faster-whisper 1.2.1) run on this computer. This is a separate test page in `stt/`; the interview page still uses `en-US` only | English (word error rate): the browser (Chrome, `en-US`) 3 errors in 71 words (4.2%); Whisper 1 (1.4%) on the CPU and 0 on the GPU. Mandarin (character error rate): the browser (`zh-CN`) 7 errors in 81 characters (8.6%); Whisper 5 (6.2%) on both devices, all in one phrase | 2026-12-10, 1 person, 20 phrases (10 per language), Chrome 158 |
| The same comparison: the delay from letting go to the final text (median) | the browser 105 ms (English) and 71 ms (Mandarin); it recognizes while the person speaks. Whisper ran afterwards on the saved recordings, not live: about 0.25 s on the GPU (RTX 4070 Laptop, float16) and 5.3 to 5.4 s on the CPU (int8, 8 threads) | 2026-12-10, 1 person, 20 phrases |

The theme analysis has no measured number yet: it has run only with the fake analyst.

## Limits
- **Push to talk by default.** An opt-in hands-free mode ends a turn after a silence: 4 s by default, set from one person's measured pauses, and a link can change it. That wait is added to every reply, so the reply starts about 5.4 to 6.8 s after the participant stops speaking (an estimate: 4 s plus the stages measured on 2026-11-24). A pause longer than the wait still ends the answer. There is no interruption by voice: in hands-free the microphone is off while the voice speaks, and a button stops the voice. It was not built: a talk-over test found no browser setup that hears the participant over the voice without hearing the voice itself (one person, Chrome 158, speakers).
- **The reply is spoken only once the whole model call ends.** The server streams the call and logs when the reply's first word is known, but the browser still waits for the whole reply. Streaming the reply on to the browser was not built: speaking from the first phrase break was estimated to start the voice only about 56 ms sooner. In the benchmark, most of the wait came before the model sent anything.
- **No login.** Anything that can reach the server can use it. It listens on 127.0.0.1 only. Don't put it on the internet: it would spend the API key, and anyone with the link could use it.
- **The browser's speech service** may send the audio to the browser maker. On-device recognition is used only when the browser offers it. Unusual names are often heard wrongly.
- **A page reload loses the interview,** and an interview left half-way stays "live". The results page shows its last activity.
- **Starting an interview is not safe to retry:** a repeated start creates a second interview.
- **Two identical answers sent at the same moment** both call the model. Only one reply is saved, but the second call is paid for.
- **Consent is stored as a time,** not as the wording the participant saw.
- **Quotes must match exactly.** A quote the model reworded is dropped and counted.

## How to run it
You need Node.js 22.6 or later (tested with 22.11.0) and PostgreSQL 16.

1. Install the packages:
   ```
   npm ci
   ```
2. Create an empty database, for example `voice_interviewer`. Set the environment variable `DATABASE_URL` to its address, in your own shell or your system settings, not in a file.
3. Create the tables and the example study:
   ```
   npm run migrate
   npm run seed
   ```
4. Run the type check and every card's checks:
   ```
   npm run check
   ```
   They use a fake model and a local stand-in for the API, and need no key. They drop and recreate the databases `voice_interviewer_check` and `voice_interviewer_bench` on the same server, and never touch the database `DATABASE_URL` names.
5. Set `ANTHROPIC_API_KEY` in the environment, then start the server:
   ```
   npm start
   ```
   Open `http://127.0.0.1:3000/`. Create a study, open its participant link, and see the answers on its results page.

To compare streamed and non-streamed model calls on the same scripted interview:
- `npm run bench` uses the real model. It needs the key and costs a few cents per interview.
- `npm run bench:fake` uses a local stand-in for the API.

The GitHub workflow in `.github/workflows/checks.yml` runs step 4 on every push. It uses a PostgreSQL service and the fake model. The database address written in that file points at a throwaway database that exists only during the run.

## How it was built
In small steps, each with three checks named before it was built. The checks are in `checks/`, and `npm run check` runs them all.
