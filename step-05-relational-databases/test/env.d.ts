// The test-only bindings vitest.config.ts adds, so `env.TEST_MIGRATIONS` and
// `env.TEST_SEED_SQL` type-check.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    TEST_SEED_SQL: string;
  }
}
