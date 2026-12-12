// Runs before the tests: creates Better Auth's tables in the test D1 database
// from the same migration files `wrangler d1 migrations apply` uses.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
