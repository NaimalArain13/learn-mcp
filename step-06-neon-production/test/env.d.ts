// The test-only bindings vitest.config.ts adds, so `env.TEST_MIGRATIONS`,
// `env.TEST_SEED_SQL` and `env.DATABASE_URL` (the OWNER role, for the tests'
// own setup and checks) type-check. The Worker's code never reads DATABASE_URL.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    TEST_SEED_SQL: string;
    DATABASE_URL: string;
  }
}
