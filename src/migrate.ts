import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import { createPool } from "./db.ts";

const migrationsDir = path.join(import.meta.dirname, "..", "migrations");

// Applies each .sql file in migrations/ once, in name order, and returns the names it applied.
// A file and its row in schema_migrations commit together, so a second run skips it.
export async function migrate(pool: Pool): Promise<string[]> {
  await pool.query(
    `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const name of files) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const done = await client.query("select 1 from schema_migrations where name = $1", [name]);
      if (done.rowCount === 0) {
        await client.query(await readFile(path.join(migrationsDir, name), "utf8"));
        await client.query("insert into schema_migrations (name) values ($1)", [name]);
        applied.push(name);
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}

// Run directly: npm run migrate
if (process.argv[1] === import.meta.filename) {
  const pool = createPool();
  const applied = await migrate(pool);
  console.log(applied.length > 0 ? `applied: ${applied.join(", ")}` : "nothing to apply");
  await pool.end();
}
