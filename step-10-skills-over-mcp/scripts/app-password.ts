// Gives the connector role stockroom_app a new random password on one Neon
// branch, and prints the connection string to log in as it.
//
//   npm run db:app-password                          the branch in DATABASE_URL (.dev.vars: your dev branch)
//   DATABASE_URL="<step-10 owner string>" npm run db:app-password    the production branch
//   npm run db:app-password -- stockroom_enterprise  also print a string for that database
//   npm run db:app-password:production -- stockroom_enterprise   the branch in .dev.vars.production
//
// A Neon role belongs to the whole BRANCH, not to one database, so one
// password covers the shared database and the dedicated one on the same
// branch. Name the extra databases on the same run: running it again would
// change the password and break the strings you already used.
//
// DATABASE_URL is the OWNER role's string (it may change roles); the string
// this prints is for the CONNECTOR role, the only one the Worker uses:
// - dev branch: put it in .dev.vars as CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
// - step-10 branch: give it to `wrangler hyperdrive create` (or `update`).
//
// Migration 005 created the role without a password, because a password must
// never be committed. Running this again changes the password, so update the
// place that uses it (.dev.vars or the Hyperdrive config) afterwards.

import { randomBytes } from "node:crypto";
import pg from "pg";
import { fileURLToPath } from "node:url";

export const APP_ROLE = "stockroom_app";

export async function setAppPassword(ownerConnectionString: string, extraDatabases: string[] = []): Promise<string[]> {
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
  // The same login, for each database named after the first.
  return [url.toString(), ...extraDatabases.map((name) => Object.assign(new URL(url), { pathname: `/${name}` }).toString())];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Put the owner role's connection string in .dev.vars, or run DATABASE_URL=... npm run db:app-password.");
    process.exit(1);
  }
  const extra = process.argv.slice(2);
  for (const name of extra) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
      console.error(`"${name}" isn't a database name (lowercase letters, digits and _).`);
      process.exit(1);
    }
  }
  setAppPassword(url, extra)
    .then((appUrls) => {
      console.log(`New password set for ${APP_ROLE} on ${new URL(url).hostname}.`);
      console.log("Connection string(s) for the connector role, one per database (keep them secret, never commit them):");
      for (const appUrl of appUrls) console.log(`${new URL(appUrl).pathname.slice(1)}: ${appUrl}`);
    })
    .catch((error: unknown) => {
      console.error((error as Error).message);
      process.exit(1);
    });
}
