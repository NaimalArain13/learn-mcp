// The Neon connection string is a secret (`wrangler secret put DATABASE_URL`,
// and .dev.vars locally), so it isn't in wrangler.jsonc. Declaring it here
// keeps `env.DATABASE_URL` typed even before `wrangler types` has seen a
// .dev.vars file.
declare namespace Cloudflare {
  interface Env {
    DATABASE_URL: string;
  }
}
