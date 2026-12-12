// Embeddings: text in, 1,024 numbers out (book lesson 19.13, field guide F4).
//
// This file has no Cloudflare imports, so the Worker, the Node scripts
// (npm run embed, npm run eval:retrieval) and the tests all share it:
// - bge-m3 on Workers AI, the real model. The Worker calls it through the AI
//   binding (src/ai.ts); the scripts call the same model over the REST API.
// - a deterministic TEST embedder, for unit tests and CI: no network, no
//   Cloudflare login, and the same text always gives the same vector.
//
// The question and the passages must be embedded by the SAME model. Each
// model places meanings in its own space, so a vector from one model is
// meaningless next to a vector from another, even when both have 1,024
// numbers. That is why every stored vector records its model, and a search
// only compares vectors of the model it embedded the question with.

/** The model the server uses in production. */
export const BGE_M3 = "@cf/baai/bge-m3";
/** The test embedder's name, stored like a model name so the two never mix. */
export const TEST_EMBEDDER = "test-embedder-v1";
/** bge-m3's dimensions, and the column type vector(1024). */
export const DIMENSIONS = 1024;

export type ModelName = typeof BGE_M3 | typeof TEST_EMBEDDER;

export interface Embedder {
  model: ModelName;
  /** One vector per text, in the same order. */
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * Fails loudly unless there is one vector per text and every vector has
 * exactly 1,024 finite numbers. A wrong length would be refused by the
 * vector(1024) column anyway, but this catches it before any write, with a
 * message that says what went wrong.
 */
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vector(s) for ${expected} text(s).`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS) {
      throw new Error(`${model} returned a vector of ${Array.isArray(v) ? v.length : "unknown"} numbers for text ${i + 1}; expected ${DIMENSIONS}.`);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) throw new Error(`${model} returned a vector with a non-number for text ${i + 1}.`);
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', for a query parameter cast to ::vector. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Texts per request to bge-m3. Small batches keep each call well inside its limits. */
export const BATCH_SIZE = 50;

/**
 * bge-m3 through any transport: `run` sends one batch and returns the raw
 * output. The Worker passes the AI binding; the scripts pass a REST call.
 */
export function bgeM3(run: (texts: string[]) => Promise<{ data?: number[][] } | undefined>): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        const batch = texts.slice(i, i + BATCH_SIZE);
        const result = await run(batch);
        out.push(...checkVectors(result?.data, batch.length, BGE_M3));
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// The test embedder.
//
// It is NOT a model of meaning: it hashes each word into one of 1,024 slots
// ("feature hashing"), so two texts are close when they share words. That is
// enough to test the plumbing (dimensions, storage, the company filter, the
// threshold, citations, the eval in CI) deterministically and offline. It
// misses synonyms the real model catches ("PO" for "purchase order"), so the
// measured numbers in NOTES.md come from bge-m3, not from this.

const STOP_WORDS = new Set(
  "a an and are as at be but by can could do does for from has have how i if in into is it its may me my no not of on or our so than that the their them then there these they this to us was we were what when where which who why will with would you your".split(
    " ",
  ),
);

/** Lower-case words, stop words dropped, with a crude plural/-ing/-ed stem. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => {
      if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
      if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
      if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
      return w;
    });
}

/** FNV-1a, a small, fast, well-known string hash. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function testEmbedVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  // A small constant part, so a text with no words still has a direction
  // (cosine distance to an all-zero vector is undefined).
  vector[0] = 0.05;
  for (const word of words(text)) {
    const hash = fnv1a(word);
    // Slot 0 is the constant part; words use slots 1 to 1023.
    vector[1 + (hash % (DIMENSIONS - 1))]! += 1;
  }
  const length = Math.hypot(...vector);
  return vector.map((x) => x / length);
}

export const testEmbedder: Embedder = {
  model: TEST_EMBEDDER,
  async embed(texts) {
    return checkVectors(texts.map(testEmbedVector), texts.length, TEST_EMBEDDER);
  },
};
