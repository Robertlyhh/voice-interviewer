// The real app with the fake model, as its own process. Check 2 stops and restarts it.
// It prints each model input on one line, so the check can see what the model received.
import { buildApp } from "../src/app.ts";
import { createPool } from "../src/db.ts";
import { fakeModel } from "./fake_model.ts";

const pool = createPool();
const model = fakeModel((input) => console.log(`MODEL_INPUT ${JSON.stringify(input.messages)}`));
const app = buildApp(pool, { model });
await app.listen({ port: Number(process.env.PORT), host: "127.0.0.1" });
console.log(`LISTENING pid=${process.pid}`);
