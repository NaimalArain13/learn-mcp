// Loads one company's sales policies and embeds its products.
//
//   npm run embed -- <company id> <policy folder>                 shared database
//   npm run embed -- <company id> <policy folder> ENTERPRISE      its dedicated database
//   npm run embed:production -- ...                               the same, on .dev.vars.production
//
// <policy folder> is a folder in db/policies/, for example shared-company or
// lahore-mega-retail. Every document in it replaces that company's previous
// version of the same document. Then every product of the company whose
// description has no embedding from this model yet gets one.
//
// It connects as the OWNER role (DATABASE_URL, or TENANT_DATABASE_URL_<NAME>
// for a dedicated database) and sets the company in the transaction, because
// row-level security applies to the owner too. Safe to run again: documents
// are replaced, and products already embedded are skipped.
//
// It calls bge-m3 on Workers AI with WORKERS_AI_API_TOKEN (see
// scripts/embedders.ts). EMBEDDER=test uses the offline test embedder, whose
// vectors only a server running with EMBEDDER=test can search.

import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Embedder } from "../src/embedding.ts";
import { passageText, replaceDocument } from "../src/policies.ts";
import { scriptEmbedder } from "./embedders.ts";
import { readPolicyFolder } from "./policy-files.ts";

type Client = pg.Client;

/** Runs `work` in one transaction with the company set, like forTenant(). */
export async function asCompany<T>(client: Client, orgId: string, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Embeds and stores every document of a policy folder for one company. Runs in the caller's transaction. */
export async function loadPolicies(client: Client, orgId: string, folder: string, embedder: Embedder, log: (line: string) => void): Promise<number> {
  let total = 0;
  for (const doc of await readPolicyFolder(folder)) {
    const vectors = await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content)));
    const stored = await replaceDocument(
      client,
      orgId,
      "npm run embed",
      doc,
      doc.passages.map((p, i) => ({ ...p, embedding: vectors[i]! })),
      embedder.model,
    );
    log(`  ${stored.document_id}: ${stored.passages} passage(s), version ${stored.version}`);
    total += stored.passages;
  }
  return total;
}

/** The text embedded for a product: its name, then its description. */
export function productText(name: string, description: string): string {
  return `${name}: ${description}`;
}

/** Embeds the company's products that have a description but no vector from this model. Runs in the caller's transaction. */
export async function embedProducts(client: Client, orgId: string, embedder: Embedder): Promise<number> {
  const { rows } = await client.query<{ product_id: string; name: string; description: string }>(
    `SELECT product_id, name, description FROM products
      WHERE org_id = $1 AND description IS NOT NULL AND description_model IS DISTINCT FROM $2
      ORDER BY product_id`,
    [orgId, embedder.model],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => productText(r.name, r.description)));
  for (const [i, row] of rows.entries()) {
    await client.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
      orgId,
      row.product_id,
      `[${vectors[i]!.join(",")}]`,
      embedder.model,
    ]);
  }
  return rows.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [orgId, folder, dedicated] = process.argv.slice(2);
  const url = dedicated ? process.env[`TENANT_DATABASE_URL_${dedicated}`] : process.env.DATABASE_URL;
  if (!orgId || !folder || !url) {
    console.error(
      "Usage: npm run embed -- <company id> <policy folder> [DEDICATED NAME]\n" +
        "  for example: npm run embed -- <company id> shared-company\n" +
        "(DATABASE_URL, or TENANT_DATABASE_URL_<NAME> for a dedicated database, comes from .dev.vars or the environment)",
    );
    process.exit(1);
  }
  const run = async () => {
    const embedder = scriptEmbedder();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      console.log(`Embedding with ${embedder.model} for company ${orgId} (${dedicated ? `dedicated ${dedicated}` : "shared"} database):`);
      // Each part in one transaction: all of a folder's documents, or none.
      const passages = await asCompany(client, orgId, () => loadPolicies(client, orgId, folder, embedder, console.log));
      const products = await asCompany(client, orgId, () => embedProducts(client, orgId, embedder));
      console.log(`Done: ${passages} passage(s) stored, ${products} product description(s) embedded.`);
      if (products === 0) console.log("(No products to embed: either they are done already, or this company has no products yet. Run npm run db:seed first.)");
    } finally {
      await client.end();
    }
  };
  run().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
