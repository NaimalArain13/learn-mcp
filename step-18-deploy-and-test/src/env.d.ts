// BETTER_AUTH_SECRET and REQUEST_STATE_SECRET (step 16) are secrets (`wrangler secret put`, and .dev.vars
// locally), so it isn't in wrangler.jsonc. Declaring it here keeps it typed
// even before `wrangler types` has seen a .dev.vars file.
//
// There is deliberately no DATABASE_URL here: the Worker reaches Neon only
// through the HYPERDRIVE binding, as the connector role. (DATABASE_URL in
// .dev.vars is the OWNER's string, for the scripts and the tests only.)
//
// EMBEDDER is set to "test" by the tests only (vitest.config.ts), to use the
// offline test embedder instead of bge-m3. Production leaves it unset.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    REQUEST_STATE_SECRET: string;
    EMBEDDER?: string;
  }
}
interface Env {
  BETTER_AUTH_SECRET: string;
  REQUEST_STATE_SECRET: string;
  EMBEDDER?: string;
}

