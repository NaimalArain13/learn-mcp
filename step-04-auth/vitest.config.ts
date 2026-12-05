// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`.
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations in Node.js; test/apply-migrations.ts applies them.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values: a fixed secret, and localhost as the issuer and
            // resource, because test requests go to http://localhost.
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
            BETTER_AUTH_URL: "http://localhost",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request starts the runtime, which can take a few seconds.
      testTimeout: 20_000,
    },
  };
});
