// The test-only binding vitest.config.ts adds, so `env.TEST_MIGRATIONS` type-checks.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
