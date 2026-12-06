// Applies the numbered SQL files in db/migrations/ to a Postgres database, in
// order, each one once.
//
//   npm run db:migrate          uses DATABASE_URL from .dev.vars (your dev branch)
//   DATABASE_URL=... npm run db:migrate    any other branch, such as step-09
//
// Always with the OWNER role's connection string: migrations change the
// schema, which the connector role stockroom_app may not do.
//
// Each file runs inside its own transaction: either all of it applies, or
// none of it does. The table schema_migrations records which files ran and a
// checksum of each one. If an applied file is later edited, the runner stops:
// a migration that already ran must never change. Add a new numbered file
// instead (book lesson 19.6).

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

export async function runMigrations(connectionString: string, log: (line: string) => void = console.log): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const applied = new Map<string, string>();
    for (const row of (await client.query<{ filename: string; checksum: string }>("SELECT filename, checksum FROM schema_migrations")).rows) {
      applied.set(row.filename, row.checksum);
    }

    // 001_..., 002_...: the zero-padded number makes name order the run order.
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    const ran: string[] = [];
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = applied.get(file);
      if (previous) {
        if (previous !== checksum) {
          throw new Error(`${file} was changed after it ran on this database. Undo the edit and put the change in a new numbered migration.`);
        }
        continue;
      }
      log(`Applying ${file} ...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
      }
      ran.push(file);
    }
    log(ran.length ? `Applied ${ran.length} migration(s).` : "Nothing to apply: the database is up to date.");
    return ran;
  } finally {
    await client.end();
  }
}

// Run from the command line (not when the tests import this file).
// (import.meta.main would say this too, but only from Node 24.2.)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Put your dev branch's connection string in .dev.vars, or run DATABASE_URL=... npm run db:migrate.");
    process.exit(1);
  }
  runMigrations(url).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
