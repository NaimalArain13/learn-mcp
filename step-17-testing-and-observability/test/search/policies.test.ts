// Step 08: search by meaning over each company's own policies and products.
//
// The Worker runs with EMBEDDER=test (vitest.config.ts), so every vector here
// comes from the deterministic test embedder: no network, same answer every
// run. The real model is measured by `npm run eval:retrieval` instead.
import { beforeAll, describe, expect, it } from "vitest";
import { BGE_M3, DIMENSIONS, TEST_EMBEDDER, bgeM3, checkVectors, testEmbedVector, toVectorLiteral } from "../../src/embedding.js";
import { MAX_DOCUMENT_CHARS, codesQuery, splitIntoPassages } from "../../src/policies.js";
import { asOwner, seedDemoSales, setRole, signUpAndConnect, type Connected } from "../helpers.js";
// The real policy files from db/policies/, as text (Vite's ?raw import).
import aliDiscounts from "../../db/policies/shared-company/discounts.md?raw";
import aliReturns from "../../db/policies/shared-company/returns.md?raw";
import lahoreDiscounts from "../../db/policies/lahore-mega-retail/discounts.md?raw";
import lahoreReturns from "../../db/policies/lahore-mega-retail/returns.md?raw";

/** Loads one policy document through the admin tool, as an admin would. */
async function addDocument(who: Connected, document_id: string, title: string, content: string) {
  const res = await who.confirmCall("add_policy_document", { document_id, title, content });
  expect(res.isError, JSON.stringify(res)).toBeFalsy();
  return res.structuredContent.document;
}

describe("embeddings", () => {
  it("the test embedder gives 1,024 numbers, the same every time, of length 1", () => {
    const a = testEmbedVector("Can I give a 15% discount?");
    expect(a).toHaveLength(DIMENSIONS);
    expect(testEmbedVector("Can I give a 15% discount?")).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 10);
    // Even a text with no words has a direction (no all-zero vector).
    expect(Math.hypot(...testEmbedVector("the and of"))).toBeCloseTo(1, 10);
  });

  it("fails loudly on a vector that isn't 1,024 numbers, or a missing one", async () => {
    expect(() => checkVectors([new Array(768).fill(0.1)], 1, BGE_M3)).toThrow(/768 numbers.*expected 1024/);
    expect(() => checkVectors([], 1, BGE_M3)).toThrow(/0 vector\(s\) for 1 text/);
    expect(() => checkVectors([[...new Array(1023).fill(0), Number.NaN]], 1, BGE_M3)).toThrow(/non-number/);
    // bge-m3 through a fake transport that answers with the wrong length.
    const wrong = bgeM3(async (texts) => ({ data: texts.map(() => new Array(768).fill(0)) }));
    await expect(wrong.embed(["hello"])).rejects.toThrow(/expected 1024/);
  });

  it("the vector(1024) column itself refuses another length", async () => {
    const { orgId } = await signUpAndConnect("Dims");
    await asOwner(orgId, "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'd', 'D')", [orgId]);
    await expect(
      asOwner(orgId, "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, model) VALUES ($1, 'd', 1, 'x', $2::vector, 'm')", [
        orgId,
        toVectorLiteral(new Array(768).fill(0.1)),
      ]),
    ).rejects.toThrow(/expected 1024 dimensions, not 768/);
  });
});

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, cited by its line in the file", () => {
    const split = splitIntoPassages(aliDiscounts);
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    expect(split.passages).toHaveLength(5);
    // Line 1 is the title and line 2 is blank, so rule 3 is on line 5.
    expect(split.passages[2]).toEqual({ line: 5, content: "No discount may be higher than 10% of the order total, for any customer, whoever approves it." });
  });

  it("refuses lines that aren't numbered rules, saying which line, and documents that are too large", () => {
    const bad = splitIntoPassages("# Title\n\n1. A rule.\nA loose paragraph.");
    expect(bad).toEqual({ ok: false, message: expect.stringContaining("Line 4 isn't a numbered rule") });
    expect(splitIntoPassages("# Only a title")).toEqual({ ok: false, message: expect.stringContaining("no numbered rules") });
    expect(splitIntoPassages("1. x\n".repeat(5000))).toEqual({ ok: false, message: expect.stringContaining(`the most is ${MAX_DOCUMENT_CHARS}`) });
  });

  it("searches codes by words with nothing the user typed able to change the query", () => {
    expect(codesQuery("Do you have RIC-SEL-05K in stock?")).toBe("ric-sel-05k");
    expect(codesQuery("something to make roti with")).toBeNull();
    expect(codesQuery("x' | !(a & b) <-> RIC-SEL-05K")).toBe("ric-sel-05k");
  });
});

describe("search_sales_policy", () => {
  let ali: Connected;
  let lahore: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("AliPolicy");
    lahore = await signUpAndConnect("LahorePolicy");
    await addDocument(ali, "discounts", "Discount policy", aliDiscounts);
    await addDocument(ali, "returns", "Returns policy", aliReturns);
    await addDocument(lahore, "discounts", "Discount policy", lahoreDiscounts);
    await addDocument(lahore, "returns", "Returns policy", lahoreReturns);
  });

  it("returns cited passages: document, line, title, rule and similarity", async () => {
    const res = await lahore.call("search_sales_policy", { question: "What's our returns rule for opened items?" });
    expect(res.isError).toBeFalsy();
    const { abstained, passages } = res.structuredContent;
    expect(abstained).toBe(false);
    expect(passages[0]).toEqual({
      document_id: "returns",
      title: "Returns policy",
      line: 4,
      content: "Opened items can be returned within 7 days if at least half is unused, with a 20% restocking fee.",
      similarity: expect.any(Number),
    });
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(res.content[0].text).toContain("[returns, line 4]");
    expect(res.content[0].text).toContain("cite each rule");
  });

  it("abstains on a question the policies don't cover, and tells the model not to answer from memory", async () => {
    const res = await ali.call("search_sales_policy", { question: "What is the office wifi password?" });
    expect(res.structuredContent.abstained).toBe(true);
    expect(res.structuredContent.passages).toEqual([]);
    expect(res.content[0].text).toMatch(/^ABSTAINED\. .*don't cover it.*Don't answer from general knowledge/);
  });

  it("abstains, and says why, for a company with no documents yet", async () => {
    const empty = await signUpAndConnect("NoPolicies");
    const res = await empty.call("search_sales_policy", { question: "Can I give a discount?" });
    expect(res.structuredContent.abstained).toBe(true);
    expect(res.structuredContent.message).toContain("no policy documents yet");
  });

  it("the same question gets each company's own rule (10% for one, 15% for the other)", async () => {
    const question = "What is the highest discount allowed on an order total?";
    const fromAli = (await ali.call("search_sales_policy", { question })).structuredContent.passages;
    const fromLahore = (await lahore.call("search_sales_policy", { question })).structuredContent.passages;
    expect(fromAli.map((p: { content: string }) => p.content).join(" ")).toContain("higher than 10%");
    expect(fromLahore.map((p: { content: string }) => p.content).join(" ")).toContain("The highest discount allowed is 15%");
    expect(JSON.stringify(fromAli)).not.toContain("15% of the order total");
    expect(JSON.stringify(fromLahore)).not.toContain("higher than 10%");
  });

  it("one company's search never returns another company's passage, even asked in that passage's exact words", async () => {
    const lahoreRules = splitIntoPassages(lahoreDiscounts);
    if (!lahoreRules.ok) throw new Error("bad fixture");
    const aliRules = new Set((splitIntoPassages(aliDiscounts) as { ok: true; passages: { content: string }[] }).passages.map((p) => p.content));
    for (const rule of lahoreRules.passages) {
      const res = await ali.call("search_sales_policy", { question: rule.content });
      for (const p of res.structuredContent.passages) {
        expect(aliRules.has(p.content) || p.document_id !== "discounts", `${rule.content} -> ${p.content}`).toBe(true);
        expect(p.content).not.toBe(rule.content);
      }
    }
  });

  it("compares only vectors from its own model: a passage embedded by another model is never returned", async () => {
    const question = "Who may order cheese on Tuesdays?";
    await asOwner(ali.orgId, "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'other-model', 'Other model')", [ali.orgId]);
    // The exact vector of the question, but labelled as another model's.
    await asOwner(
      ali.orgId,
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, model) VALUES ($1, 'other-model', 1, 'From another model', $2::vector, $3)",
      [ali.orgId, toVectorLiteral(testEmbedVector(`Other model: ${question}`)), BGE_M3],
    );
    const res = await ali.call("search_sales_policy", { question });
    expect(JSON.stringify(res)).not.toContain("From another model");
  });
});

describe("add_policy_document", () => {
  let admin: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("PolicyAdmin");
  });

  it("stores one passage per rule, 1,024 numbers each, tagged with the model", async () => {
    const doc = await addDocument(admin, "Delivery-Terms", "Delivery terms", "# Delivery terms\n\n1. We deliver in Lahore within two working days.\n2. Deliveries outside Lahore take five working days.");
    expect(doc).toEqual({ document_id: "delivery-terms", title: "Delivery terms", version: 1, passages: 2, replaced_version: null });
    const rows = await asOwner<{ line: number; dims: number; model: string }>(
      admin.orgId,
      "SELECT line, vector_dims(embedding) AS dims, model FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery-terms' ORDER BY line",
      [admin.orgId],
    );
    expect(rows).toEqual([
      { line: 3, dims: DIMENSIONS, model: TEST_EMBEDDER },
      { line: 4, dims: DIMENSIONS, model: TEST_EMBEDDER },
    ]);
  });

  it("replaces the previous version: old rules gone, version up, searches see only the new ones", async () => {
    await addDocument(admin, "warranty", "Warranty", "1. Kettles have a one-year warranty.\n2. Toasters have a six-month warranty.");
    const doc = await addDocument(admin, "warranty", "Warranty", "1. Kettles have a two-year warranty.");
    expect(doc).toMatchObject({ version: 2, passages: 1, replaced_version: 1 });
    const res = await admin.call("search_sales_policy", { question: "How long is the kettle warranty?" });
    const text = JSON.stringify(res.structuredContent.passages);
    expect(text).toContain("two-year");
    expect(text).not.toContain("one-year");
    expect(text).not.toContain("Toasters");
  });

  it("refuses a member, a document that isn't numbered rules, and one that is too large", async () => {
    const bad = await admin.confirmCall("add_policy_document", { document_id: "notes", title: "Notes", content: "Just a paragraph of text." });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Line 1 isn't a numbered rule");
    const big = await admin.confirmCall("add_policy_document", { document_id: "big", title: "Big", content: "1. A rule that is long enough.\n".repeat(1000) });
    expect(big.isError).toBe(true);
    expect(big.content[0].text).toContain(`the most is ${MAX_DOCUMENT_CHARS}`);

    await setRole(admin.orgId, admin.userId, "member");
    try {
      const member = await admin.confirmCall("add_policy_document", { document_id: "sneaky", title: "Sneaky", content: "1. Everything is free." });
      expect(member.isError).toBe(true);
      expect(member.content[0].text).toMatch(/^403 Forbidden: only an admin/);
      const [row] = await asOwner<{ n: number }>(admin.orgId, "SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1 AND document_id = 'sneaky'", [admin.orgId]);
      expect(row!.n).toBe(0);
    } finally {
      await setRole(admin.orgId, admin.userId, "admin");
    }
  });
});

describe("find_products", () => {
  let shop: Connected;
  let other: Connected;
  beforeAll(async () => {
    shop = await signUpAndConnect("ProductShop");
    other = await signUpAndConnect("ProductOther");
    await seedDemoSales(shop.orgId);
    await seedDemoSales(other.orgId);
    // What `npm run embed` does for products, with the test embedder.
    for (const orgId of [shop.orgId, other.orgId]) {
      const products = await asOwner<{ product_id: string; name: string; description: string }>(
        orgId,
        "SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
        [orgId],
      );
      for (const p of products) {
        await asOwner(orgId, "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
          orgId,
          p.product_id,
          toVectorLiteral(testEmbedVector(`${p.name}: ${p.description}`)),
          TEST_EMBEDDER,
        ]);
      }
    }
    // A product only the other company has.
    await asOwner(
      other.orgId,
      `INSERT INTO products (org_id, category_id, name, list_price, sku, description)
       SELECT $1, category_id, 'Saffron Threads 5g', 900, 'SPC-SAF-005', 'Pure saffron threads for biryani colour and aroma.' FROM categories WHERE org_id = $1 LIMIT 1`,
      [other.orgId],
    );
  });

  it("finds a product by its code, by words", async () => {
    const res = await shop.call("find_products", { description: "Do you have RIC-SEL-05K in stock?" });
    expect(res.structuredContent.products[0]).toMatchObject({ name: "Sella Rice 5kg", sku: "RIC-SEL-05K", matched_by: "words" });
  });

  it("finds a product by meaning, from its description", async () => {
    const res = await shop.call("find_products", { description: "rice for biryani" });
    expect(res.structuredContent.products.map((p: { name: string }) => p.name)).toContain("Basmati Rice 5kg");
    expect(res.structuredContent.products[0].similarity).toEqual(expect.any(Number));
  });

  it("returns nothing, rather than an unrelated product, when nothing fits", async () => {
    const res = await shop.call("find_products", { description: "insulated boxes for keeping vaccines cold" });
    expect(res.structuredContent).toEqual({ products: [], abstained: true });
    expect(res.content[0].text).toContain("don't suggest an unrelated product");
  });

  it("never returns another company's product, by code or by meaning", async () => {
    for (const description of ["SPC-SAF-005", "saffron threads for biryani colour"]) {
      const res = await shop.call("find_products", { description });
      expect(JSON.stringify(res), description).not.toContain("Saffron");
    }
    // Positive control: the company that has it finds it.
    expect(JSON.stringify(await other.call("find_products", { description: "SPC-SAF-005" }))).toContain("Saffron Threads 5g");
  });

  it("clears a product's embedding when its description changes, so a stale vector never describes new text", async () => {
    await asOwner(shop.orgId, "UPDATE products SET description = 'Now a different product entirely.' WHERE org_id = $1 AND name = 'Sooji 1kg'", [shop.orgId]);
    const [row] = await asOwner<{ e: boolean; m: string | null }>(
      shop.orgId,
      "SELECT description_embedding IS NULL AS e, description_model AS m FROM products WHERE org_id = $1 AND name = 'Sooji 1kg'",
      [shop.orgId],
    );
    expect(row).toEqual({ e: true, m: null });
  });
});

describe("indexes and EXPLAIN", () => {
  it("has HNSW indexes for cosine distance on passages and product descriptions", async () => {
    const rows = await asOwner<{ indexname: string; indexdef: string }>(
      null,
      "SELECT indexname, indexdef FROM pg_indexes WHERE indexdef LIKE '%hnsw%' ORDER BY indexname",
    );
    expect(rows.map((r) => r.indexname)).toEqual(["policy_passages_embedding_idx", "products_description_embedding_idx"]);
    for (const r of rows) expect(r.indexdef).toContain("vector_cosine_ops");
  });

  it("at this size the planner scans instead of using the index (fast and exact)", async () => {
    const plan = await asOwner<{ "QUERY PLAN": string }>(
      "org_x",
      `EXPLAIN SELECT line FROM policy_passages WHERE org_id = 'org_x' ORDER BY embedding <=> $1::vector LIMIT 3`,
      [toVectorLiteral(testEmbedVector("discount"))],
    );
    const text = plan.map((r) => r["QUERY PLAN"]).join("\n");
    expect(text).not.toContain("policy_passages_embedding_idx");
  });
});
