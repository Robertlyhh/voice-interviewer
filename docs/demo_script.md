# Demo script (about 2 minutes)

For a screen recording. It uses the real model, so one run costs a few cents.

## Before recording
- Start the server in a window that has both variables loaded (see the README), then open `http://127.0.0.1:3000/`.
- Use made-up names and answers. Don't show a real participant's interview.
- Keep the terminal with environment variables off screen. No key, password or database address on screen.
- Use Chrome or Edge, with a microphone.

## Script
| Time | On screen | What to say |
|---|---|---|
| 0:00 | The studies page | "This is a small voice interviewer. A researcher writes a short guide, sends a link, and an AI interviewer asks the questions, one follow-up at most, and saves every turn." |
| 0:15 | Create a study: a title, a goal, three questions. Copy its participant link. | "A study is a goal and a few guide questions. Each study gets its own link." |
| 0:30 | Open the link. Tick consent, type a first name, press Start. The first question is spoken. | "The participant agrees first. Only a first name is stored." |
| 0:40 | Hold to talk, answer, let go. The transcript appears and the reply is spoken. | "Push to talk: the browser turns speech into text, the model chooses one action, and the server checks it before anything changes." |
| 1:05 | Answer the other questions. One follow-up appears; the closing line ends it. | "The server allows one follow-up per question and keeps the order. A refused action goes back to the model as an error." |
| 1:25 | The study's results page: the interview is completed. Open its transcript. | "Everything is in PostgreSQL. The server can restart in the middle of an interview, and it continues." |
| 1:35 | Press "Run the analysis". Themes appear with quotes and first names. | "The analysis groups the answers into themes. A quote is kept only if it appears word for word in an answer." |
| 1:50 | The README's numbers table | "Each model call and each voice stage is timed. Most of the wait is the model call; streaming is the next step." |
| 2:00 | End | |

## After recording
- Check the video for names, answers, keys or addresses before sharing it.
- The interview and its themes stay in the database. There is no delete button yet.
