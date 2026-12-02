# Voice interviewer

A small AI interviewer for user research.
- A researcher writes a study: a goal and up to five guide questions.
- A participant opens the study's link and answers by voice (push to talk) or by typing.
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
| Pages | `public/studies.html` (researcher), `public/index.html` (participant), `public/results.html` (results) |
| Checks | `checks/` (a fake model and a fake analyst, so no key is needed) |

## Design rules
1. **State lives in the database, not in memory.** The server rebuilds the conversation from `turns` on every answer. Stop the server in the middle of an interview, start it again, and the interview continues.
2. **The model asks; the server decides.** Each answer gets one action from three tools: `ask_followup`, `next_question` and `end_interview`. Each tool is an update guarded by the interview's rules.
3. **One follow-up per question.** The server counts. A second follow-up is refused, and the refusal goes back to the model as a tool error.
4. **Every write is safe to retry.** A turn is unique by interview and sequence number. A repeated answer returns the saved reply without calling the model again.
5. **Every model call and tool call is logged** in `agent_events` with its latency. The browser adds its speech-to-text and text-to-speech times.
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
| Voice: wait after letting go, until the reply starts speaking | 1.4 to 2.8 s, of which the model call is 84 to 93% | 2026-11-24, 3 spoken answers |
| Speech recognition, one test sentence | the number was heard correctly; an unusual name was not | 2026-11-24, 1 sentence |

The theme analysis has no measured number yet: it has run only with the fake analyst.

## Limits
- **Push to talk only.** There is no end-of-turn detection and no interruption, except that pressing the button stops the voice.
- **No streaming.** The reply is spoken only once the whole model call ends, so the time to the first word is not measured.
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
   They use a fake model and need no key. They drop and recreate a database named `voice_interviewer_check` on the same server, and never touch the database `DATABASE_URL` names.
5. Set `ANTHROPIC_API_KEY` in the environment, then start the server:
   ```
   npm start
   ```
   Open `http://127.0.0.1:3000/`. Create a study, open its participant link, and see the answers on its results page.

The GitHub workflow in `.github/workflows/checks.yml` runs step 4 on every push. It uses a PostgreSQL service and the fake model. The database address written in that file points at a throwaway database that exists only during the run.

## How it was built
In small steps, each with three checks named before it was built. The checks are in `checks/`, and `npm run check` runs them all.
