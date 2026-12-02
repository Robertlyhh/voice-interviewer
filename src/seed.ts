import type { Pool } from "pg";
import { createPool } from "./db.ts";

// A fixed id, so running the seed again finds the same study instead of adding a second one.
export const CHAIN_BREAKER_STUDY_ID = "00000000-0000-4000-8000-000000000001";

const guide = [
  "What did you enjoy most?",
  "Where did you get stuck or confused?",
  "What would make you play again?",
];

// Inserts the Chain Breaker study and its three guide questions. Rows that exist are kept.
export async function seed(pool: Pool): Promise<void> {
  await pool.query(
    `insert into studies (id, title, goal) values ($1, $2, $3)
     on conflict (id) do nothing`,
    [
      CHAIN_BREAKER_STUDY_ID,
      "Chain Breaker play-test",
      "Learn what players enjoy, where they get stuck, and what would bring them back.",
    ],
  );
  for (const [index, text] of guide.entries()) {
    await pool.query(
      `insert into guide_questions (study_id, position, text) values ($1, $2, $3)
       on conflict (study_id, position) do nothing`,
      [CHAIN_BREAKER_STUDY_ID, index + 1, text],
    );
  }
}

// Run directly: npm run seed
if (process.argv[1] === import.meta.filename) {
  const pool = createPool();
  await seed(pool);
  console.log(`seeded study ${CHAIN_BREAKER_STUDY_ID}`);
  await pool.end();
}
