// Runs once, in Node.js, around the whole test run: creates this run's own
// database, applies the same migrations `npm run db:migrate` applies, and
// drops the database when the tests finish (even if they fail).
import pg from "pg";
import { runMigrations } from "../scripts/migrate.ts";

async function onServer(sql: string): Promise<void> {
  // CREATE/DROP DATABASE must run while connected to another database.
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export default async function setup() {
  const url = process.env.TEST_RUN_DATABASE_URL!;
  // The name is ours (learn_mcp_test_ + a timestamp), so quoting it is safe.
  const name = new URL(url).pathname.slice(1);
  await onServer(`CREATE DATABASE "${name}"`);
  await runMigrations(url, () => {});
  return async () => {
    await onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  };
}
