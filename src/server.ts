// Starts the API and the chat page on PORT (default 3000).
// DATABASE_URL and ANTHROPIC_API_KEY must be set in the environment.
import { buildApp } from "./app.ts";
import { createPool } from "./db.ts";
import { claudeAnalyst, claudeModel } from "./model.ts";

if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");

const pool = createPool();
const app = buildApp(pool, { model: claudeModel({ stream: true }), analyst: claudeAnalyst(), logger: true });
const port = Number(process.env.PORT ?? 3000);

await app.listen({ port, host: "127.0.0.1" });
