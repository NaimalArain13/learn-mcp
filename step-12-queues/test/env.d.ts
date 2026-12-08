// The test-only bindings vitest.config.ts adds, so `env.TEST_MIGRATIONS`,
// `env.TEST_SEED_SQL`, `env.DATABASE_URL` and `env.TENANT_DATABASE_URL_ENTERPRISE`
// (the OWNER role on the shared and the dedicated test database, for the
// tests' own setup and checks) type-check. The Worker's code never reads them.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    TEST_SEED_SQL: string;
    DATABASE_URL: string;
    TENANT_DATABASE_URL_ENTERPRISE: string;
  }
}
