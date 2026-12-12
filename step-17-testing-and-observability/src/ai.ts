// The Worker's embedder: bge-m3 through the AI binding, or the deterministic
// test embedder when the EMBEDDER variable says "test" (only the tests set
// it, in vitest.config.ts; production never does).
import { env } from "cloudflare:workers";
import { BGE_M3, bgeM3, testEmbedder, type Embedder } from "./embedding.js";

export function workerEmbedder(): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder;
  return bgeM3(async (texts) => (await env.AI.run(BGE_M3, { text: texts })) as { data?: number[][] });
}
