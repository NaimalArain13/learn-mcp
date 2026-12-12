// Applies db/migrations/ to EVERY tenant database in one run: the shared
// database and each dedicated one. A dedicated database that is behind the
// others would break the tools for that one company only, which is the
// hardest kind of bug to notice, so migrations never run one database at a
// time by hand (book lesson 19.6).
//
//   npm run db:migrate:all              the databases in .dev.vars (your dev branch)
//   npm run db:migrate:all:production   the databases in .dev.vars.production
//
// Which databases: DATABASE_URL (the shared one) and every variable named
// TENANT_DATABASE_URL_<NAME> (one per dedicated database), each the OWNER
// role's connection string. Both files are git-ignored; never commit them.
//
// It stops at the first database that fails, and says which, so the rest
// can be run again once it's fixed (each migration runs once per database).

import { fileURLToPath } from "node:url";
import { runMigrations } from "./migrate.ts";

/** Every tenant database named in the environment, shared first. */
export function tenantDatabases(environment: NodeJS.ProcessEnv): { name: string; url: string }[] {
  const found: { name: string; url: string }[] = [];
  if (environment.DATABASE_URL) found.push({ name: "shared", url: environment.DATABASE_URL });
  for (const [key, value] of Object.entries(environment).sort()) {
    const match = /^TENANT_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
    if (match && value) found.push({ name: `dedicated ${match[1]}`, url: value });
  }
  return found;
}

export async function migrateAll(databases: { name: string; url: string }[], log: (line: string) => void = console.log): Promise<void> {
  for (const db of databases) {
    log(`\n== ${db.name} (${new URL(db.url).hostname}${new URL(db.url).pathname}) ==`);
    try {
      await runMigrations(db.url, log);
    } catch (error) {
      throw new Error(`${db.name}: ${(error as Error).message}`);
    }
  }
  log(`\nAll ${databases.length} tenant database(s) are up to date.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const databases = tenantDatabases(process.env);
  if (databases.length === 0) {
    console.error("No databases found. Set DATABASE_URL and TENANT_DATABASE_URL_<NAME> in .dev.vars (or .dev.vars.production).");
    process.exit(1);
  }
  migrateAll(databases).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
