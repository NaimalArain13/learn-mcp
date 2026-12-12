// The embedder a Node script uses (npm run embed, npm run eval:retrieval):
// - EMBEDDER=test (or --embedder test): the offline test embedder;
// - otherwise bge-m3 on Workers AI over its REST API, with an account id and
//   an API token from .dev.vars (git-ignored):
//     WORKERS_AI_ACCOUNT_ID   your Cloudflare account id
//     WORKERS_AI_API_TOKEN    a token with only "Workers AI: Read" permission
//   Not CLOUDFLARE_API_TOKEN: Wrangler reads that name too, and would then use
//   this narrow token for deploys instead of your login.
//
// The Worker itself never uses a token: it has the AI binding (src/ai.ts).
// Both call the same model, so stored passages and live questions compare.
import { BGE_M3, bgeM3, testEmbedder, type Embedder } from "../src/embedding.ts";

export function scriptEmbedder(choice: string | undefined = process.env.EMBEDDER): Embedder {
  if (choice === "test") return testEmbedder;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) {
    throw new Error(
      "Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .dev.vars (see .dev.vars.example) to embed with bge-m3, or use the test embedder (EMBEDDER=test).",
    );
  }
  return bgeM3(async (texts) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: texts }),
    });
    const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: number[][] }; errors?: { message: string }[] } | null;
    if (!response.ok || !body?.success) {
      // The error text from Cloudflare (never the token) says what to fix.
      throw new Error(`Workers AI answered ${response.status}: ${body?.errors?.map((e) => e.message).join("; ") ?? "no details"}`);
    }
    return body.result;
  });
}
