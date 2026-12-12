// Step 17: the ARCHITECTURE.md rules a text search can't check
// (scripts/check-architecture.sh checks the rest). Here the server itself is
// asked: no tool lets the caller name a company or a user.
import { describe, expect, it } from "vitest";
import { signUpAndConnect } from "../helpers.js";

/** Every property name anywhere in a JSON Schema (nested objects and arrays too). */
function propertyNames(schema: unknown, out: string[] = []): string[] {
  if (!schema || typeof schema !== "object") return out;
  const s = schema as { properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] };
  for (const [name, sub] of Object.entries(s.properties ?? {})) {
    out.push(name);
    propertyNames(sub, out);
  }
  for (const sub of [s.items, ...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])]) propertyNames(sub, out);
  return out;
}

// org_id, orgId, organization_id, company_id, tenant, user_id, userId, member_id...
const IDENTITY = /^(org|organi[sz]ation|company|tenant|user|member|account)(_?id)?$/i;

describe("Rule: the company and the user come only from the verified token", () => {
  it("no tool's input schema has a company, tenant or user id field", async () => {
    const user = await signUpAndConnect("BoundaryChecker");
    const tools = (await user.rpc("tools/list", {})).result.tools as Array<{ name: string; inputSchema: unknown }>;
    expect(tools.length).toBeGreaterThan(25);
    const offenders = tools.flatMap((t) => propertyNames(t.inputSchema).filter((n) => IDENTITY.test(n)).map((n) => `${t.name}.${n}`));
    expect(offenders).toEqual([]);
  });

  it("the pattern catches the names it is meant to catch", () => {
    for (const bad of ["orgId", "org_id", "company_id", "tenant", "userId", "user_id", "organization_id"]) expect(bad).toMatch(IDENTITY);
    for (const fine of ["customer", "order_ref", "report_id", "email", "import_id"]) expect(fine).not.toMatch(IDENTITY);
  });
});
