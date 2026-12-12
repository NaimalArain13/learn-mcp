// The one place the Worker opens a connection to Neon: the tenant router.
//
// Step 07: a company's data lives either in the SHARED database (most
// companies, kept apart by row-level security) or in its own DEDICATED
// database (the enterprise tier). Each is reached through its own Hyperdrive
// binding. The tenant context says which binding (src/tenant.ts reads it from
// the tenant table); forTenant() below picks the connection from it. Tools
// call forTenant() the same way for both tiers and never know which one they
// are using.
//
// The Worker connects through Cloudflare Hyperdrive (the HYPERDRIVE binding),
// as the least-privileged connector role stockroom_app. Hyperdrive keeps a
// pool of connections to Neon warm near the database, so each request's
// "connect" is a short hop to Hyperdrive instead of a new TLS and Postgres
// handshake all the way to Neon (book lesson 19.17).
//
// A Worker keeps nothing between requests, so each call still makes its own
// pg Client and closes it at the end: Hyperdrive, not the Worker, holds the
// pool.

import { env } from "cloudflare:workers";
import pg from "pg";
import { traced } from "./observability.js";
import { DEDICATED_DATABASE, SHARED_DATABASE, type TenantContext } from "./tenant.js";

/** The subset of a pg client the query code needs. */
export type Db = Pick<pg.Client, "query">;

/**
 * What the router needs from a tenant context: the company, from the verified
 * token, and the binding of the database its rows live in.
 */
export type TenantRoute = Pick<TenantContext, "orgId" | "database">;

/**
 * Turns a binding name into a connection string. Only the shared binding and
 * TENANT_DB_<NAME> bindings are accepted, and a binding that is missing from
 * this Worker fails loudly: a dedicated company's queries must never fall back
 * to the shared database.
 */
export function connectionStringFor(database: string): string {
  if (database !== SHARED_DATABASE && !DEDICATED_DATABASE.test(database)) {
    throw new Error(`Not a tenant database binding: ${database}`);
  }
  const binding = (env as unknown as Record<string, Hyperdrive | undefined>)[database];
  if (!binding?.connectionString) throw new Error(`The Worker has no Hyperdrive binding named ${database}. Add it to wrangler.jsonc.`);
  return binding.connectionString;
}

/**
 * Opens a connection, runs `work` and closes it. Tools never call this
 * directly: they use forTenant() below. Scripts and tests use it with the
 * owner role's connection string.
 */
export async function withDb<T>(connectionString: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  // Without a listener, a dropped connection (Neon scaling to zero, a network
  // blip) is an unhandled 'error' event that crashes the whole request. With
  // one, it is logged (the code only, never a row), and the query that was
  // waiting fails with a normal error the tool turns into a clear message.
  client.on("error", (error: Error & { code?: string }) => console.error("Postgres connection error", { code: error.code ?? "unknown" }));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Runs one tool call's queries as one company, in one transaction.
 *
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)   -- true = this transaction only
 *   ...the tool's queries...
 *   COMMIT   (or ROLLBACK if anything threw)
 *
 * Row-level security reads app.tenant_id, so every query in `work` sees and
 * writes only this company's rows. Because the setting is LOCAL to the
 * transaction, it ends at COMMIT: a pooled connection handed to the next
 * request carries no company over (book lesson 19.9). A plain SET would last
 * for the whole session and leak into whoever gets the connection next.
 *
 * The company is passed as a parameter, never pasted into the SQL, and it
 * comes only from the verified token (ctx), never from tool input. Which
 * database the transaction runs in comes from the tenant context too.
 */
export async function forTenant<T>(ctx: TenantRoute, work: (db: Db) => Promise<T>): Promise<T> {
  // A dedicated database holds one company's rows, but the same migrations
  // (and so the same row-level security) apply there too: the company is set
  // the same way on both tiers, as a second lock.
  // Step 17: one custom span per transaction, so a trace shows how long the
  // call waited for Neon (connecting through Hyperdrive included) and which
  // tier it used. Never the SQL's values: they can be personal data.
  return traced("db transaction", { "db.system.name": "postgresql", "stockroom.database": ctx.database }, () => withDb(connectionStringFor(ctx.database), async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
}
