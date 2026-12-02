import pg from "pg";
import type { Pool } from "pg";

// The connection string comes only from the environment, never from a file.
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  // Checked here so a bad value fails with this message, not a parse error that prints the password.
  if (!URL.canParse(url)) {
    throw new Error("DATABASE_URL is not a valid URL. Percent-encode special characters in the password.");
  }
  return url;
}

export function createPool(connectionString: string = databaseUrl()): Pool {
  return new pg.Pool({ connectionString });
}
