// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` and `npm run deploy` (`config: true`
// below; step 19 moved from wrangler.jsonc to the Cloudflare CLI).
//
// The tests use a real Postgres, not a mock, because a mock can't catch a
// wrong SQL statement. Each run gets its own empty database on the server in
// TEST_DATABASE_URL (a Neon branch, or a local Postgres): test/global-setup.ts
// creates it and applies db/migrations/ before the tests, and drops it after.
// Step 07: two of them, like production. One plays the SHARED database, the
// other a company's DEDICATED database (the TENANT_DB_ENTERPRISE binding).
//
// Two logins, like production:
// - DATABASE_URL is the OWNER role (the one in TEST_DATABASE_URL). Only the
//   tests' own setup and checks use it.
// - HYPERDRIVE, the binding the Worker uses, logs in as a throwaway role that
//   is a member of the connector role stockroom_app (no BYPASSRLS), made by
//   test/global-setup.ts. So every tool call in the tests meets row-level
//   security exactly as it does behind the real Hyperdrive.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations in Node.js; test/apply-migrations.ts applies them.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  // TEST_DATABASE_URL comes from the environment, or else from .dev.vars.
  const devVars = path.join(import.meta.dirname, ".dev.vars");
  if (!process.env.TEST_DATABASE_URL && existsSync(devVars)) process.loadEnvFile(devVars);
  const server = process.env.TEST_DATABASE_URL;
  if (!server) {
    throw new Error("Set TEST_DATABASE_URL in .dev.vars (see .dev.vars.example): the tests need a Postgres server to create their database on.");
  }
  // This run's own database, on the same server: same address, new name.
  const testDb = new URL(server);
  testDb.pathname = `/learn_mcp_test_${Date.now()}`;
  process.env.TEST_RUN_DATABASE_URL = testDb.toString();
  // The dedicated database: same server, its own name.
  const dedicatedDb = new URL(testDb);
  dedicatedDb.pathname = `${testDb.pathname}_dedicated`;
  process.env.TEST_RUN_DEDICATED_DATABASE_URL = dedicatedDb.toString();

  // This run's own login for the Worker. Roles belong to the whole server,
  // so the name is unique per run too; global-setup creates and drops it.
  const appLogin = new URL(testDb);
  appLogin.username = `${testDb.pathname.slice(1)}_app`;
  appLogin.password = randomBytes(24).toString("base64url");
  process.env.TEST_APP_LOGIN_URL = appLogin.toString();
  // The binding reads its local connection string from this variable.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = appLogin.toString();
  // The same login on the dedicated database (a role belongs to the server).
  const appLoginDedicated = new URL(appLogin);
  appLoginDedicated.pathname = dedicatedDb.pathname;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_ENTERPRISE = appLoginDedicated.toString();

  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No remote bindings: the AI binding would otherwise call the real
        // Workers AI, which needs the network and a Cloudflare login. The
        // tests embed with the offline test embedder instead (EMBEDDER below),
        // so they run the same on a laptop and in CI.
        remoteBindings: false,
        miniflare: {
          // Step 16: the tests make hundreds of calls a minute as a few users
          // from one address, so the two limiters get room here. Their
          // behaviour (429 with Retry-After) is tested with a limiter that
          // always says no (test/security/limits.test.ts).
          ratelimits: {
            MCP_CALLS: { namespace_id: "1901", simple: { limit: 1_000_000, period: 60 } },
            AUTH_ATTEMPTS: { namespace_id: "1902", simple: { limit: 1_000_000, period: 60 } },
          },
          hyperdrives: { HYPERDRIVE: appLogin.toString(), TENANT_DB_ENTERPRISE: appLoginDedicated.toString() },
          bindings: {
            TEST_MIGRATIONS: migrations,
            // The SQL the seed script runs, so tests can give a company the demo data.
            TEST_SEED_SQL: readFileSync(path.join(import.meta.dirname, "db", "seed", "copy-demo-company.sql"), "utf8"),
            // Test-only values: a fixed secret, localhost as the issuer and
            // resource (test requests go to http://localhost), and the OWNER
            // role on this run's own database, for the tests' own setup and
            // checks (the Worker's code never reads DATABASE_URL).
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
            // Step 16: the confirmations' HMAC key (32+ bytes), test-only.
            REQUEST_STATE_SECRET: "test-request-state-key-0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
            // The deterministic test embedder (src/embedding.ts), never bge-m3.
            EMBEDDER: "test",
            DATABASE_URL: testDb.toString(),
            // The OWNER role on the dedicated database, likewise.
            TENANT_DATABASE_URL_ENTERPRISE: dedicatedDb.toString(),
          },
        },
      }),
    ],
    // The same alias as vite.config.ts: one copy of Zod (see the comment there).
    resolve: { alias: { "zod/v4": "zod" } },
    test: {
      globalSetup: ["./test/global-setup.ts"],
      // One test file at a time: the query check (test/isolation.test.ts)
      // briefly locks every business table while it switches FORCE off in a
      // transaction it rolls back, and must not deadlock with another file.
      fileParallelism: false,
      setupFiles: ["./test/apply-migrations.ts"],
      // Generous, because against a remote Neon branch every query is a
      // round trip across the internet, and the data matrix and the paging
      // test make a few hundred of them. Locally they take a few seconds.
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  };
});
