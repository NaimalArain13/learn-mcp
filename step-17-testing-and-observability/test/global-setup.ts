// Runs once, in Node.js, around the whole test run: creates this run's own
// two databases (shared and dedicated), applies the migrations to both with
// the same script `npm run db:migrate:all` runs, creates a throwaway login
// role in stockroom_app for the Worker (both Hyperdrive bindings), and drops
// the databases and the role when the tests finish (even if they fail).
import pg from "pg";
import { migrateAll } from "../scripts/migrate-all.ts";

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
  const dedicatedUrl = process.env.TEST_RUN_DEDICATED_DATABASE_URL!;
  const appLogin = new URL(process.env.TEST_APP_LOGIN_URL!);
  // The names are ours (learn_mcp_test_ + a timestamp), so quoting them is
  // safe. The password is random base64url: no quote can appear in it.
  const name = new URL(url).pathname.slice(1);
  const dedicatedName = new URL(dedicatedUrl).pathname.slice(1);
  const role = appLogin.username;
  await onServer(`CREATE DATABASE "${name}"`);
  await onServer(`CREATE DATABASE "${dedicatedName}"`);
  // The same script `npm run db:migrate:all` runs: every tenant database.
  await migrateAll(
    [
      { name: "shared", url },
      { name: "dedicated ENTERPRISE", url: dedicatedUrl },
    ],
    () => {},
  );
  // A member of stockroom_app: the connector's privileges, and like it no
  // BYPASSRLS (a role attribute is never inherited through membership).
  await onServer(
    `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT ` +
      `PASSWORD '${decodeURIComponent(appLogin.password)}' IN ROLE stockroom_app`,
  );
  return async () => {
    await onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await onServer(`DROP DATABASE IF EXISTS "${dedicatedName}" WITH (FORCE)`);
    await onServer(`DROP ROLE IF EXISTS "${role}"`);
  };
}
