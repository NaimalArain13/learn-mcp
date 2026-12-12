// Search by meaning over each company's policies and products (book lessons
// 19.13 to 19.16).
//
// Every function here takes a Db that is already inside forTenant() (the
// company set for the transaction, so row-level security applies) AND filters
// by org_id itself: two locks on the same door, as in every other query.
// None of them reads a company from anywhere but its orgId argument, which
// the tools fill from the verified tenant context.
//
// No Cloudflare imports (and ".ts" imports, which Node needs): the eval script (scripts/eval-retrieval.ts) runs
// these exact queries from Node, so what CI measures is what the tools do.

import { z } from "zod";
import type { Db } from "./db.js";
import { BGE_M3, TEST_EMBEDDER, toVectorLiteral, type ModelName } from "./embedding.ts";

// ---------------------------------------------------------------------------
// Thresholds: the lowest similarity (1 - cosine distance) a result may have.
// Below it the search ABSTAINS instead of offering the closest wrong rule.
// A threshold belongs to a model: similarities from bge-m3 and from the test
// embedder live on different scales, so each has its own, chosen by running
// `npm run eval:retrieval` (see NOTES.md for the run that set them).
export const THRESHOLDS: Record<ModelName, { policies: number; products: number }> = {
  [BGE_M3]: { policies: 0.5, products: 0.45 },
  [TEST_EMBEDDER]: { policies: 0.3, products: 0.3 },
};

/** How many passages a search returns at most. */
export const TOP_K = 3;

// ---------------------------------------------------------------------------
// Splitting a document into passages: one passage per numbered rule.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARS = 1_000;

export interface Passage {
  /** The rule's line number in the document, 1-based: what a citation names. */
  line: number;
  content: string;
}

export type SplitResult = { ok: true; passages: Passage[] } | { ok: false; message: string };

/**
 * One passage per rule. A rule is a line that starts with its number, like
 * "3. No discount may be higher than 10%." Headings (# ...) and blank lines
 * are skipped but still counted, so the line numbers match the document a
 * person opens. Any other line is refused with its number, because a
 * paragraph split at random would give citations nobody can check.
 */
export function splitIntoPassages(text: string): SplitResult {
  if (text.length > MAX_DOCUMENT_CHARS) {
    return { ok: false, message: `The document is ${text.length} characters; the most is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.` };
  }
  const passages: Passage[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const rule = /^\d{1,3}[.)]\s+(\S.*)$/.exec(line);
    if (!rule) {
      return { ok: false, message: `Line ${i + 1} isn't a numbered rule ("${line.slice(0, 60)}"). Write each rule on its own line, starting with its number, like "1. ...".` };
    }
    const content = rule[1]!.trim();
    if (content.length > MAX_RULE_CHARS) {
      return { ok: false, message: `The rule on line ${i + 1} is ${content.length} characters; the most is ${MAX_RULE_CHARS}. Split it into two rules.` };
    }
    passages.push({ line: i + 1, content });
  }
  if (passages.length === 0) return { ok: false, message: 'The document has no numbered rules. Write each rule on its own line, starting with its number, like "1. ...".' };
  if (passages.length > MAX_RULES) return { ok: false, message: `The document has ${passages.length} rules; the most is ${MAX_RULES}. Split it into smaller documents.` };
  return { ok: true, passages };
}

/**
 * The text that is embedded for a passage: the document's title, then the
 * rule. The title gives a short rule its context ("Returns policy: ...").
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}

// ---------------------------------------------------------------------------
// Searching policies.

export const PolicyHitSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  line: z.number().int(),
  content: z.string(),
  similarity: z.number(),
});
export type PolicyHit = z.infer<typeof PolicyHitSchema>;

export interface PolicySearch {
  /** The passages at or above the threshold, closest first (at most TOP_K). */
  passages: PolicyHit[];
  abstained: boolean;
  /** The closest passage's similarity, even when below the threshold (for tuning). */
  best_similarity: number | null;
  /** The company has no passages embedded with this model at all. */
  no_documents: boolean;
}

export const SEARCH_POLICIES_SQL = `
  SELECT p.document_id, d.title, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 AS similarity
    FROM policy_passages p
    JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
   WHERE p.org_id = $1 AND p.model = $3
   ORDER BY p.embedding <=> $2::vector
   LIMIT ${TOP_K}`;

export async function searchPolicies(db: Db, orgId: string, question: number[], model: ModelName, threshold = THRESHOLDS[model].policies): Promise<PolicySearch> {
  const { rows } = await db.query<PolicyHit>(SEARCH_POLICIES_SQL, [orgId, toVectorLiteral(question), model]);
  const passages = rows.filter((r) => r.similarity >= threshold);
  return {
    passages,
    abstained: passages.length === 0,
    best_similarity: rows[0]?.similarity ?? null,
    no_documents: rows.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Replacing a document.

export interface StoredDocument {
  document_id: string;
  title: string;
  version: number;
  passages: number;
  replaced_version: number | null;
}

/**
 * Stores a document and its embedded passages for one company, replacing the
 * previous version (its old passages are deleted) in the caller's
 * transaction, so a search sees either the old document or the new one,
 * never half of each.
 */
export async function replaceDocument(
  db: Db,
  orgId: string,
  updatedBy: string,
  doc: { document_id: string; title: string },
  passages: (Passage & { embedding: number[] })[],
  model: ModelName,
): Promise<StoredDocument> {
  const before = await db.query<{ version: number }>("SELECT version FROM policy_documents WHERE org_id = $1 AND document_id = $2 FOR UPDATE", [
    orgId,
    doc.document_id,
  ]);
  const previous = before.rows[0]?.version ?? null;
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING version`,
    [orgId, doc.document_id, doc.title, updatedBy],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
  // One INSERT for all passages: unnest() turns the arrays into rows.
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, model)
     SELECT $1, $2, line, content, embedding::vector, $6
       FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
    [orgId, doc.document_id, passages.map((p) => p.line), passages.map((p) => p.content), passages.map((p) => toVectorLiteral(p.embedding)), model],
  );
  return { document_id: doc.document_id, title: doc.title, version: rows[0]!.version, passages: passages.length, replaced_version: previous };
}

// ---------------------------------------------------------------------------
// Finding products: by meaning, by words, or both (hybrid).
//
// Search by meaning finds "something to make roti with"; it is poor at exact
// codes like RIC-SEL-05K, which search by words finds at once. Hybrid runs
// both and merges the two rankings with reciprocal rank fusion (each list
// gives a product 1 / (60 + its rank), and the sums are compared), so a
// product near the top of either list comes out near the top. The question
// set (evals/retrieval.json) decides which mode the tool uses: see
// PRODUCT_SEARCH_MODE and NOTES.md.

export type ProductSearchMode = "meaning" | "hybrid";
export const PRODUCT_SEARCH_MODE: ProductSearchMode = "hybrid";

export const ProductHitSchema = z.object({
  name: z.string(),
  sku: z.string().nullable(),
  description: z.string().nullable(),
  list_price: z.number(),
  similarity: z.number().nullable(),
  matched_by: z.enum(["meaning", "words", "both"]),
});
export type ProductHit = z.infer<typeof ProductHitSchema>;

/**
 * The CODES in a search ("RIC-SEL-05K", "05k") as a Postgres OR query, or
 * null if there are none. Only codes are searched by words: they are what
 * search by meaning misses. Ordinary words are left to the meaning search,
 * because a word match has no threshold ("keeping vaccines cold" would match
 * any description with "keep" in it, and nothing could make it abstain).
 * Only letters, digits and hyphens survive, so nothing the user types can
 * change the query's syntax.
 */
export function codesQuery(text: string): string | null {
  const tokens = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  const codes = tokens.filter((t) => t.includes("-") || (/\d/.test(t) && /[a-z]/.test(t)) || /^\d{3,}$/.test(t));
  const terms = [...new Set(codes)].slice(0, 20);
  return terms.length ? terms.join(" | ") : null;
}

export const FIND_PRODUCTS_SQL = `
  WITH meaning AS (
    SELECT product_id, (1 - (description_embedding <=> $2::vector))::float8 AS similarity,
           row_number() OVER (ORDER BY description_embedding <=> $2::vector) AS rank
      FROM products
     WHERE org_id = $1 AND description_model = $3
     ORDER BY description_embedding <=> $2::vector
     LIMIT 20
  ),
  by_words AS (
    SELECT product_id, row_number() OVER (ORDER BY ts_rank(search_words, q) DESC, product_id) AS rank
      FROM products, to_tsquery('simple', $4) AS q
     WHERE org_id = $1 AND $4::text IS NOT NULL AND search_words @@ q
     ORDER BY rank
     LIMIT 20
  )
  SELECT p.name, p.sku, p.description, p.list_price::float8 AS list_price,
         CASE WHEN m.similarity >= $5 THEN m.similarity END AS similarity,
         CASE WHEN m.similarity >= $5 AND w.rank IS NOT NULL THEN 'both'
              WHEN w.rank IS NOT NULL THEN 'words' ELSE 'meaning' END AS matched_by
    FROM products p
    LEFT JOIN meaning m ON m.product_id = p.product_id
    LEFT JOIN by_words w ON w.product_id = p.product_id
   WHERE p.org_id = $1 AND (w.rank IS NOT NULL OR m.similarity >= $5)
   ORDER BY coalesce(1.0 / (60 + w.rank), 0) + CASE WHEN m.similarity >= $5 THEN 1.0 / (60 + m.rank) ELSE 0 END DESC, p.name
   LIMIT $6`;

export async function findProducts(
  db: Db,
  orgId: string,
  text: string,
  vector: number[],
  model: ModelName,
  limit: number,
  mode: ProductSearchMode = PRODUCT_SEARCH_MODE,
  threshold = THRESHOLDS[model].products,
): Promise<ProductHit[]> {
  const query = mode === "hybrid" ? codesQuery(text) : null;
  const { rows } = await db.query<ProductHit>(FIND_PRODUCTS_SQL, [orgId, toVectorLiteral(vector), model, query, threshold, limit]);
  return rows;
}
