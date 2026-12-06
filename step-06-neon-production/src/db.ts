// The one place the Worker opens a connection to Neon.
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

/** The subset of a pg client the query code needs. */
export type Db = Pick<pg.Client, "query">;

/** Whose data a call may touch: the company from the verified token. */
export interface TenantContext {
  orgId: string;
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
 * comes only from the verified token (ctx), never from tool input.
 */
export async function forTenant<T>(ctx: TenantContext, work: (db: Db) => Promise<T>): Promise<T> {
  return withDb(env.HYPERDRIVE.connectionString, async (db) => {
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
  });
}
