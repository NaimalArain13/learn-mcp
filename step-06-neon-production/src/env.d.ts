// BETTER_AUTH_SECRET is a secret (`wrangler secret put`, and .dev.vars
// locally), so it isn't in wrangler.jsonc. Declaring it here keeps it typed
// even before `wrangler types` has seen a .dev.vars file.
//
// There is deliberately no DATABASE_URL here: the Worker reaches Neon only
// through the HYPERDRIVE binding, as the connector role. (DATABASE_URL in
// .dev.vars is the OWNER's string, for the scripts and the tests only.)
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
interface Env {
  BETTER_AUTH_SECRET: string;
}
