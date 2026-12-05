// The one place the Worker opens a connection to Neon.
//
// pg (node-postgres) is the driver Neon recommends from Workers once Hyperdrive
// sits in front of it (step 6); here it connects straight to Neon over TCP.
// A Worker keeps nothing between requests, so each call opens a connection,
// runs its queries and closes it. Step 6's Hyperdrive keeps a pool warm so
// this stops costing a round trip.

import pg from "pg";

/** The subset of a pg client the query code needs. */
export type Db = Pick<pg.Client, "query">;

export async function withDb<T>(connectionString: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  // Without a listener, a dropped connection (Neon scaling to zero, a network
  // blip) is an unhandled 'error' event that crashes the whole request. With
  // one, it is logged, and the query that was waiting fails with a normal
  // error the tool can turn into a clear message.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
