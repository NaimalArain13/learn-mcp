// Step 16, SECURITY.md risk V1: strict input. Every tool's input schema is
// bounded (strings, numbers, arrays), so oversized or malformed input fails
// early with a clear error, before the tool's code or the database runs.
import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type Connected } from "../helpers.js";

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  format?: string;
  maxLength?: number;
  maximum?: number;
  exclusiveMaximum?: number;
  minimum?: number;
  exclusiveMinimum?: number;
  maxItems?: number;
  maxProperties?: number;
  additionalProperties?: boolean | Schema;
};

/** Every place in a JSON Schema that accepts unbounded input. */
let checked = 0;
function unbounded(schema: Schema, path: string, out: string[]): void {
  checked++;
  if (schema.anyOf) for (const [i, s] of schema.anyOf.entries()) unbounded(s, `${path}|${i}`, out);
  const types = [schema.type ?? []].flat();
  if (schema.enum || schema.const !== undefined) return;
  if (types.includes("string")) {
    const boundedFormat = ["uuid", "date", "email", "date-time"].includes(schema.format ?? "");
    if (schema.maxLength === undefined && !schema.pattern && !boundedFormat) out.push(`${path}: string without maxLength, pattern or format`);
  }
  if (types.includes("number") || types.includes("integer")) {
    if (schema.maximum === undefined && schema.exclusiveMaximum === undefined) out.push(`${path}: number without a maximum`);
    if (schema.minimum === undefined && schema.exclusiveMinimum === undefined) out.push(`${path}: number without a minimum`);
  }
  if (types.includes("array")) {
    if (schema.maxItems === undefined) out.push(`${path}: array without maxItems`);
    if (schema.items) unbounded(schema.items, `${path}[]`, out);
  }
  if (types.includes("object") || schema.properties) {
    for (const [key, s] of Object.entries(schema.properties ?? {})) unbounded(s, `${path}.${key}`, out);
    if (typeof schema.additionalProperties === "object") out.push(`${path}: open-ended object`);
  }
}

describe("V1. input validation", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("ValidationAli");
  });

  it("every string, number and array in every tool's input schema is bounded", async () => {
    const { result } = await ali.rpc("tools/list");
    const problems: string[] = [];
    for (const tool of result.tools) unbounded(tool.inputSchema, tool.name, problems);
    expect(problems).toEqual([]);
    // It really walked the schemas (31 tools, most with several fields).
    expect(checked).toBeGreaterThan(80);
    // And it does catch an unbounded field.
    const caught: string[] = [];
    unbounded({ type: "object", properties: { note: { type: "string" }, n: { type: "number" }, tags: { type: "array", items: { type: "string", maxLength: 5 } } } }, "probe", caught);
    expect(caught).toHaveLength(4);
  });

  it("refuses oversized and malformed input with a clear error, before anything runs", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["list_orders", { limit: 10_000_000 }],
      ["list_orders", { customer: "x".repeat(10_000) }],
      ["get_order", { order_ref: "'; DROP TABLE orders; --" }],
      ["create_order", { customer: "a@b.co", items: Array.from({ length: 500 }, () => ({ product: "Cooking Oil 5L", quantity: 1 })) }],
      ["create_order", { customer: "a@b.co", items: [{ product: "Cooking Oil 5L", quantity: -5 }] }],
      ["get_sales_summary", { by: "everything" }],
      ["search_sales_policy", { question: "q".repeat(5_000) }],
      ["remove_member", { email: "not an email" }],
      ["list_audit_log", { tool: "DROP TABLE", limit: 5 }],
    ];
    for (const [tool, args] of cases) {
      const res = await ali.call(tool, args);
      expect(res.isError, `${tool} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
      expect(res.content[0].text, tool).toMatch(/^Input validation error/);
    }
  });
});
