// Gives the connector role stockroom_app a new random password on one Neon
// branch, and prints the connection string to log in as it.
//
//   npm run db:app-password                          the branch in DATABASE_URL (.dev.vars: your dev branch)
//   DATABASE_URL="<step-06 owner string>" npm run db:app-password    the production branch
//
// DATABASE_URL is the OWNER role's string (it may change roles); the string
// this prints is for the CONNECTOR role, the only one the Worker uses:
// - dev branch: put it in .dev.vars as CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
// - step-06 branch: give it to `wrangler hyperdrive create` (or `update`).
//
// Migration 005 created the role without a password, because a password must
// never be committed. Running this again changes the password, so update the
// place that uses it (.dev.vars or the Hyperdrive config) afterwards.

import { randomBytes } from "node:crypto";
import pg from "pg";
import { fileURLToPath } from "node:url";

export const APP_ROLE = "stockroom_app";

export async function setAppPassword(ownerConnectionString: string): Promise<string> {
  // 32 random bytes: far above Neon's 60-bit minimum for SQL-created roles.
  const password = randomBytes(32).toString("base64url");
  const client = new pg.Client({ connectionString: ownerConnectionString });
  await client.connect();
  try {
    // ALTER ROLE can't take a $1 parameter, so the password is quoted as a literal.
    await client.query(`ALTER ROLE ${APP_ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
  const url = new URL(ownerConnectionString);
  // Hyperdrive does the pooling, so it wants Neon's DIRECT host, not the
  // pooler ("ep-...-pooler.region..." becomes "ep-....region...").
  url.hostname = url.hostname.replace("-pooler.", ".");
  // Hyperdrive makes its own TLS connection and doesn't take libpq's
  // channel_binding option, so leave it out of the string.
  url.searchParams.delete("channel_binding");
  url.username = APP_ROLE;
  url.password = password;
  return url.toString();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Put the owner role's connection string in .dev.vars, or run DATABASE_URL=... npm run db:app-password.");
    process.exit(1);
  }
  setAppPassword(url)
    .then((appUrl) => {
      console.log(`New password set for ${APP_ROLE} on ${new URL(url).hostname}.`);
      console.log("Connection string for the connector role (keep it secret, never commit it):");
      console.log(appUrl);
    })
    .catch((error: unknown) => {
      console.error((error as Error).message);
      process.exit(1);
    });
}
