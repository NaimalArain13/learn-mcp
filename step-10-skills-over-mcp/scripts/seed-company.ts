// Copies the demo company's sales into your own company, so the tools have
// data to answer from when you sign in.
//
//   npm run db:seed -- <your company id>
//
// Find your company id in the auth database (D1):
//   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"
//
// It connects as the OWNER role (DATABASE_URL in .dev.vars), never as the
// Worker's connector role, and sets the company it acts for in the SQL itself,
// because row-level security applies to the owner too.
//
// Safe to run twice: rows that are already there are skipped.
//
// A dedicated-tier company's data goes into ITS database: name the database
// after the company id, and the owner string comes from that database's
// TENANT_DATABASE_URL_<NAME> (the same migrations put the demo company there
// too, so there is something to copy):
//   npm run db:seed -- <its company id> ENTERPRISE
//   npm run db:seed:production -- <its company id> ENTERPRISE   (.dev.vars.production)

import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { fileURLToPath } from "node:url";

const SEED_SQL = path.join(import.meta.dirname, "..", "db", "seed", "copy-demo-company.sql");

export async function seedCompany(connectionString: string, orgId: string): Promise<void> {
  const sql = await readFile(SEED_SQL, "utf8");
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    // One statement per query, because a parameter ($1) can't be used in a
    // multi-statement query. Statements are separated by ";" at a line end.
    // Only statements that use $1 get the company id.
    for (const statement of splitStatements(sql)) await client.query(statement, statement.includes("$1") ? [orgId] : []);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

/** Splits the seed file into statements, dropping comment-only chunks. */
export function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter((s) => s.length > 0);
}

// (import.meta.main would say this too, but only from Node 24.2.)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const orgId = process.argv[2];
  const dedicated = process.argv[3];
  const url = dedicated ? process.env[`TENANT_DATABASE_URL_${dedicated}`] : process.env.DATABASE_URL;
  if (!url || !orgId) {
    console.error(
      "Usage: npm run db:seed -- <company id> [DEDICATED NAME]\n" +
        "(DATABASE_URL, or TENANT_DATABASE_URL_<NAME> for a dedicated database, comes from .dev.vars or the environment)",
    );
    process.exit(1);
  }
  seedCompany(url, orgId)
    .then(() => console.log(`Copied the demo sales into company ${orgId}, in the ${dedicated ? `dedicated ${dedicated}` : "shared"} database.`))
    .catch((error: unknown) => {
      console.error((error as Error).message);
      process.exit(1);
    });
}
