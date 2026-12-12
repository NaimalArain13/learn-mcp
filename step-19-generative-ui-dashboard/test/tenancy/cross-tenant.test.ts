// The cross-tenant suite (book lesson 19.12, field guides F7 and F9).
//
// Two companies, one on each tier:
// - Alpha is SHARED: its rows sit in the shared database, beside every other
//   shared company's, kept apart by row-level security.
// - Bravo is DEDICATED: its rows sit in its own database (the
//   TENANT_DB_ENTERPRISE binding).
// Each test acts as one company and tries to reach the other's data by every
// route a tool, resource, prompt, key or token offers. Every attempt must
// fail, and each also checks that the caller still sees its OWN data (a test
// that runs as nobody would "pass" by seeing nothing).
import { env, exports } from "cloudflare:workers";
import { userStateNamespace } from "../../src/durable-objects.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { publishEvents } from "../../src/event-consumer.js";
import { dns } from "../../src/webhooks.js";
import { forTenant } from "../../src/db.js";
import { serveMcp } from "../../src/index.js";
import { BASE, MARKER_RULE, addPolicyMarker, asOwnerOn, makeDedicated, mcpRequest, readJsonRpc, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

const ALPHA = { customer: "Alpha Secret Traders", email: "alpha@secret.test", ref: "SR-880001", threshold: 333333 };
const BRAVO = { customer: "Bravo Secret Traders", email: "bravo@secret.test", ref: "SR-880002", threshold: 444444 };

/** One marked customer and order, and a settings row, in a company's own database. */
async function addSecret(databaseUrl: string, orgId: string, mark: typeof ALPHA): Promise<void> {
  await asOwnerOn(
    databaseUrl,
    orgId,
    `WITH c AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Gwadar') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) SELECT $1, $4, customer_id, '2026-11-20' FROM c RETURNING order_id)
     INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 3, 999.00 FROM o, products p WHERE p.org_id = $1 AND p.name = 'Cooking Oil 5L'`,
    [orgId, mark.customer, mark.email, mark.ref],
  );
  await asOwnerOn(databaseUrl, orgId, "INSERT INTO company_settings (org_id, sales_threshold) VALUES ($1, $2)", [orgId, mark.threshold]);
  // Step 08: a marked policy passage and product description.
  await addPolicyMarker(databaseUrl, orgId, mark.customer);
  // Step 10: a marked playbook (sales target and product term).
  await asOwnerOn(databaseUrl, orgId, "INSERT INTO company_playbook (org_id, sales_targets, product_terms) VALUES ($1, ARRAY[$2], ARRAY[$3])", [
    orgId,
    `Keep ${mark.customer} above ${mark.threshold} a month`,
    `${mark.email} pays within 30 days`,
  ]);
}

/** How many rows of a company's orders a database holds, read as that company. */
async function ordersIn(databaseUrl: string, orgId: string): Promise<number> {
  const [row] = await asOwnerOn<{ n: number }>(databaseUrl, orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  return row!.n;
}

describe("tenancy: a shared-tier company and a dedicated-tier company", () => {
  let alpha: Connected;
  let bravo: Connected;
  beforeAll(async () => {
    alpha = await signUpAndConnect("Alpha");
    bravo = await signUpAndConnect("Bravo");
    // Bravo goes on the dedicated tier BEFORE any of its data is loaded, as
    // an enterprise customer would at onboarding.
    await makeDedicated(bravo.orgId);
    await seedDemoSales(alpha.orgId, env.DATABASE_URL);
    await seedDemoSales(bravo.orgId, env.TENANT_DATABASE_URL_ENTERPRISE);
    await addSecret(env.DATABASE_URL, alpha.orgId, ALPHA);
    await addSecret(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId, BRAVO);
  });

  describe("routing", () => {
    it("keeps each company's rows in its own tier's database, and nowhere else", async () => {
      expect(await ordersIn(env.DATABASE_URL, alpha.orgId)).toBeGreaterThan(0);
      expect(await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, alpha.orgId)).toBe(0);
      expect(await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId)).toBeGreaterThan(0);
      expect(await ordersIn(env.DATABASE_URL, bravo.orgId)).toBe(0);
    });

    it("sends a dedicated company's writes to its own database, through the same tool code", async () => {
      const before = await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId);
      const created = await bravo.call("create_order", { customer: BRAVO.email, items: [{ product: "Cooking Oil 5L", quantity: 2 }] });
      expect(created.isError).toBeFalsy();
      expect(await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId)).toBe(before + 1);
      expect(await ordersIn(env.DATABASE_URL, bravo.orgId)).toBe(0);
    });

    it("the same tool answers each company from its own database", async () => {
      const a = await alpha.call("list_orders", { customer: "secret", limit: 5 });
      const b = await bravo.call("list_orders", { customer: "secret", limit: 5 });
      expect(a.structuredContent.orders.map((o: { customer: string }) => o.customer)).toEqual([ALPHA.customer]);
      expect(b.structuredContent.orders.map((o: { customer: string }) => o.customer)).toContain(BRAVO.customer);
      expect(JSON.stringify(b)).not.toContain(ALPHA.customer);
    });
    it("stores a policy document in the company's own tier's database, where only it can search it", async () => {
      const content = "1. Gold members may return opened items within 60 days.";
      for (const me of [alpha, bravo]) {
        const res = await me.confirmCall("add_policy_document", { document_id: "gold-returns", title: "Gold returns", content });
        expect(res.isError, JSON.stringify(res)).toBeFalsy();
      }
      const count = async (url: string, orgId: string) =>
        (await asOwnerOn<{ n: number }>(url, orgId, "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'gold-returns'", [orgId]))[0]!.n;
      expect(await count(env.DATABASE_URL, alpha.orgId)).toBe(1);
      expect(await count(env.TENANT_DATABASE_URL_ENTERPRISE, alpha.orgId)).toBe(0);
      expect(await count(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId)).toBe(1);
      expect(await count(env.DATABASE_URL, bravo.orgId)).toBe(0);
      // Each finds its own marked rule (and the shared one it just added), never the other's.
      for (const [me, mine, theirs] of [
        [alpha, ALPHA, BRAVO],
        [bravo, BRAVO, ALPHA],
      ] as const) {
        const res = JSON.stringify(await me.call("search_sales_policy", { question: `Can ${theirs.customer} order on credit only on Fridays?` }));
        expect(res).not.toContain(`${theirs.customer} may`);
        expect(res).toContain(`${mine.customer} may order on credit`);
      }
    });
  });

  describe("guessed ids and references", () => {
    it("a guessed order reference gets the same 'not found' as one that doesn't exist, both ways", async () => {
      const missing = (c: Connected) => c.call("get_order", { order_ref: "SR-880077" });
      for (const [me, theirs] of [
        [alpha, BRAVO],
        [bravo, ALPHA],
      ] as const) {
        const guessed = await me.call("get_order", { order_ref: theirs.ref });
        expect(guessed.isError).toBe(true);
        expect(guessed.content[0].text.replace(theirs.ref, "X")).toBe((await missing(me)).content[0].text.replace("SR-880077", "X"));
      }
      // Positive control: each can read its own.
      expect((await alpha.call("get_order", { order_ref: ALPHA.ref })).structuredContent.order.customer).toBe(ALPHA.customer);
      expect((await bravo.call("get_order", { order_ref: BRAVO.ref })).structuredContent.order.customer).toBe(BRAVO.customer);
    });

    it("an order can't be placed for the other company's customer", async () => {
      const res = await alpha.call("create_order", { customer: BRAVO.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res).replaceAll(BRAVO.email, "")).not.toContain("Bravo");
    });

    it("every tool, called by each company, shows its own marker and never the other's", async () => {
      const calls: [string, Record<string, unknown>][] = [
        ["answer_business_question", { question: "revenue_by_city", limit: 50 }],
        ["list_orders", { limit: 50 }],
        ["list_orders", { customer: "secret", limit: 50 }],
        ["get_sales_summary", { by: "customer", limit: 50 }],
        ["get_company_settings", {}],
        ["list_company_members", {}],
        ["list_my_companies", {}],
        // Step 08: each company's search finds its own marked rule and product.
        ["search_sales_policy", { question: `Who ${MARKER_RULE}` }],
        ["find_products", { description: "OIL-COK-05L" }],
        // Step 09: the order form lists only the caller's customers.
        ["open_order_form", {}],
        // Step 10: the playbook as a tool (the skill is tested below).
        ["get_company_playbook", {}],
        // Step 19: the dashboard, every panel that reads company data.
        ["show_sales_dashboard", { panels: ["top_customers", "recent_orders", "kpis", "by_category"], period: "all_time" }],
      ];
      // Every tool is either here or covered by its own test in this file
      // (step 11's draft tools: the "Durable Objects" tests below).
      const elsewhere = [
        "get_order", "create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook",
        "add_to_draft", "view_draft", "clear_draft", "submit_draft",
        // Step 12: the "Queues" tests below.
        "bulk_import_orders", "get_import_status",
        // Step 13: the "Workflows" tests below.
        "start_year_end_report", "get_report_status", "approve_report",
        // Step 14: the "Tasks" tests below.
        "generate_sales_report",
        // Step 15: the "Events" tests below.
        "list_recent_events",
        // Step 16: the audit log (test/security/).
        "list_audit_log",
      ];
      const { result } = await alpha.rpc("tools/list");
      expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual([...new Set([...calls.map(([n]) => n), ...elsewhere])].sort());

      for (const [me, mine, theirs] of [
        [alpha, ALPHA, BRAVO],
        [bravo, BRAVO, ALPHA],
      ] as const) {
        const seen = (await Promise.all(calls.map(([tool, args]) => me.call(tool, args)))).map((r) => JSON.stringify(r)).join("\n");
        expect(seen).not.toContain(theirs.customer);
        expect(seen).not.toContain(theirs.email);
        expect(seen).not.toContain(String(theirs.threshold));
        // Positive control: the caller's own rows did come back.
        expect(seen).toContain(String(mine.threshold));
      }
    });
  });

  describe("tool input can't choose the company", () => {
    it("no tool's input schema has a company, tenant or user field", async () => {
      const { result } = await alpha.rpc("tools/list");
      for (const tool of result.tools) {
        const fields = Object.keys(tool.inputSchema.properties ?? {});
        for (const field of fields) expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user_?id|member_?id/i);
      }
    });

    it("an argument naming the other company is ignored: the token's company still decides", async () => {
      const res = await alpha.call("list_orders", { customer: "secret", limit: 5, org_id: bravo.orgId, orgId: bravo.orgId, company_id: bravo.orgId, tenant: bravo.orgId });
      expect(JSON.stringify(res)).not.toContain(BRAVO.customer);
      expect(res.structuredContent.orders.map((o: { customer: string }) => o.customer)).toEqual([ALPHA.customer]);
    });
  });

  describe("resources, prompts and keys", () => {
    it("serves only the five widget pages, the same for both companies, and no URI can name another company's data", async () => {
      // Step 09: the only resources are the ui:// widgets. They are static
      // pages with no data in them; the data comes from tool calls, which
      // resolve the company from the token every time.
      const alphaList = (await alpha.rpc("resources/list")).result.resources;
      const bravoList = (await bravo.rpc("resources/list")).result.resources;
      expect(alphaList.map((r: { uri: string }) => r.uri).sort()).toEqual([
        "ui://stockroom/order-form.html", "ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/sales-dashboard.html",
        "ui://stockroom/task-status.html",
      ]);
      expect(bravoList).toEqual(alphaList);
      for (const { uri } of alphaList) {
        const a = await alpha.rpc("resources/read", { uri });
        const b = await bravo.rpc("resources/read", { uri });
        expect(a.result.contents[0].text, uri).toBe(b.result.contents[0].text);
        for (const secret of [ALPHA.customer, BRAVO.customer, ALPHA.email, BRAVO.email, alpha.orgId, bravo.orgId]) {
          expect(a.result.contents[0].text, uri).not.toContain(secret);
        }
      }
      // Step 10: the one template is the skills extension's skill:// files,
      // with no company in it (the files are served for the caller's own
      // company; test/skills/skills.test.ts tries to read another's).
      const templates = (await alpha.rpc("resources/templates/list")).result.resourceTemplates;
      expect(templates.map((t: { uriTemplate: string }) => t.uriTemplate)).toEqual(["skill://stockroom/{+path}"]);
      expect((await bravo.rpc("resources/templates/list")).result.resourceTemplates).toEqual(templates);
      expect((await alpha.rpc("prompts/list")).result?.prompts ?? [], "prompts/list").toEqual([]);
      for (const uri of [`note://${bravo.orgId}/1`, `order://${bravo.orgId}/${BRAVO.ref}`, `settings://${bravo.orgId}`]) {
        const res = await alpha.rpc("resources/read", { uri });
        expect(res.result, uri).toBeUndefined();
        expect(JSON.stringify(res)).not.toContain(BRAVO.customer);
      }
      const prompt = await alpha.rpc("prompts/get", { name: "summarize_notes", arguments: { org_id: bravo.orgId } });
      expect(prompt.result).toBeUndefined();
    });

    it("caches each company's settings under its own KV key, and no key without a company", async () => {
      // Read both, so both are cached.
      expect((await alpha.call("get_company_settings")).structuredContent.settings.sales_threshold).toBe(ALPHA.threshold);
      expect((await bravo.call("get_company_settings")).structuredContent.settings.sales_threshold).toBe(BRAVO.threshold);
      const { keys } = await env.CONFIG.list();
      const names = keys.map((k) => k.name);
      expect(names).toContain(`org:${alpha.orgId}:settings`);
      expect(names).toContain(`org:${bravo.orgId}:settings`);
      for (const name of names) expect(name).toMatch(/^org:[^:]+:/);
      // What each key holds is that company's own settings.
      expect(((await env.CONFIG.get(`org:${alpha.orgId}:settings`, "json")) as { sales_threshold: number }).sales_threshold).toBe(ALPHA.threshold);
      expect(((await env.CONFIG.get(`org:${bravo.orgId}:settings`, "json")) as { sales_threshold: number }).sales_threshold).toBe(BRAVO.threshold);
    });

    it("an update clears only the updating company's cached settings", async () => {
      await alpha.call("get_company_settings");
      await bravo.call("get_company_settings");
      const saved = await alpha.call("update_company_settings", { currency: "usd" });
      expect(saved.structuredContent.settings.currency).toBe("USD");
      expect(await env.CONFIG.get(`org:${alpha.orgId}:settings`)).toBeNull();
      expect(await env.CONFIG.get(`org:${bravo.orgId}:settings`)).not.toBeNull();
      expect((await bravo.call("get_company_settings")).structuredContent.settings.currency).toBe("PKR");
      expect((await alpha.call("get_company_settings")).structuredContent.settings.currency).toBe("USD");
    });
  });

  // Step 11: per-user state lives in Durable Objects named from the token.
  describe("Durable Objects", () => {
    it("each person's draft is in their own company's object, and the other company sees none of it", async () => {
      const res = await alpha.call("add_to_draft", { customer: ALPHA.email, items: [{ product: "Cooking Oil 5L", quantity: 4 }] });
      expect(res.isError, JSON.stringify(res)).toBeFalsy();
      // Bravo's draft is empty: a different object.
      const bravosView = await bravo.call("view_draft");
      expect(bravosView.structuredContent.draft).toBeNull();
      expect(JSON.stringify(bravosView)).not.toContain(ALPHA.customer);
      // Alpha's draft is in the object named from Alpha's company and user, and only there.
      const alphas = userStateNamespace(env).getByName(`org:${alpha.orgId}:user:${alpha.userId}`);
      expect((await alphas.getDraft())?.customer?.name).toBe(ALPHA.customer);
      const sameUserOtherCompany = userStateNamespace(env).getByName(`org:${bravo.orgId}:user:${alpha.userId}`);
      expect(await sameUserOtherCompany.getDraft()).toBeNull();
      await alpha.confirmCall("clear_draft");
    });

    it("a draft can't take the other company's customer, and is submitted to the company's own tier's database", async () => {
      const theirs = await bravo.call("add_to_draft", { customer: ALPHA.email });
      expect(theirs.isError).toBe(true);
      expect(JSON.stringify(theirs).replaceAll(ALPHA.email, "")).not.toContain("Alpha");

      const before = await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId);
      await bravo.call("add_to_draft", { customer: BRAVO.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
      const submitted = await bravo.call("submit_draft");
      expect(submitted.isError, JSON.stringify(submitted)).toBeFalsy();
      expect(submitted.structuredContent.order.customer).toBe(BRAVO.customer);
      expect(await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId)).toBe(before + 1);
      expect(await ordersIn(env.DATABASE_URL, bravo.orgId)).toBe(0);
    });
  });

  // Step 12: background imports. Each queue message carries the tenant
  // envelope from the token, and the consumer writes through the tenant
  // router, so a dedicated company's import lands in its own database.
  describe("Queues", () => {
    const csvFor = (customerEmail: string, number: string) =>
      `order_number,ordered_on,customer,product,quantity\n${number},2026-10-05,${customerEmail},Cooking Oil 5L,2`;

    async function finished(c: Connected, importId: string) {
      for (let i = 0; i < 120; i++) {
        const res = await c.call("get_import_status", { import_id: importId });
        const status = res.structuredContent?.imports?.[0];
        if (status?.finished) return status;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`import ${importId} didn't finish`);
    }

    it("a dedicated company's import is written in its own database, and the other company can't see it", async () => {
      const started = await bravo.confirmCall("bulk_import_orders", { csv: csvFor(BRAVO.email, "BRAVO-IMPORT-1") });
      expect(started.isError, JSON.stringify(started)).toBeFalsy();
      const importId = started.structuredContent.import_id;
      const status = await finished(bravo, importId);
      expect(status.rows).toMatchObject({ imported: 1, failed: 0 });
      const inDedicated = await asOwnerOn<{ n: number }>(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND import_id = $2", [bravo.orgId, importId]);
      expect(inDedicated[0]!.n).toBe(1);
      const inShared = await asOwnerOn<{ n: number }>(env.DATABASE_URL, bravo.orgId, "SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [bravo.orgId]);
      expect(inShared[0]!.n).toBe(0);

      // Alpha asking for Bravo's import gets the same words as for no import at all.
      const theirs = await alpha.call("get_import_status", { import_id: importId });
      const none = await alpha.call("get_import_status", { import_id: "00000000-0000-4000-8000-000000000000" });
      expect(theirs.isError).toBe(true);
      expect(theirs.content[0].text.replace(importId, "X")).toBe(none.content[0].text.replace("00000000-0000-4000-8000-000000000000", "X"));
      expect(JSON.stringify((await alpha.call("get_import_status")).structuredContent.imports)).not.toContain(importId);
    });

    it("an import naming the other company's customer fails that row with the not-in-your-company words", async () => {
      const started = await alpha.confirmCall("bulk_import_orders", { csv: csvFor(BRAVO.email, "ALPHA-IMPORT-1") });
      const status = await finished(alpha, started.structuredContent.import_id);
      expect(status.rows).toMatchObject({ imported: 0, failed: 1 });
      expect(status.failed_rows[0].reason).toBe(`No customer "${BRAVO.email}" in your company. Use the customer's exact email or exact name.`);
      expect(await ordersIn(env.TENANT_DATABASE_URL_ENTERPRISE, alpha.orgId)).toBe(0);
      // Positive control: Alpha's own customer imports.
      const own = await alpha.confirmCall("bulk_import_orders", { csv: csvFor(ALPHA.email, "ALPHA-IMPORT-2") });
      expect((await finished(alpha, own.structuredContent.import_id)).rows).toMatchObject({ imported: 1, failed: 0 });
    });
  });

  // Step 13: each Workflow run carries the tenant envelope from the token,
  // and every step queries through the tenant router, so a dedicated
  // company's report is built from, and saved in, its own database.
  describe("Workflows", () => {
    async function reportState(c: Connected, reportId: string, states: string[]) {
      for (let i = 0; i < 240; i++) {
        const res = await c.call("get_report_status", { report_id: reportId });
        const report = res.structuredContent?.reports?.[0];
        if (report && states.includes(report.state)) return report;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`report ${reportId} never reached ${states.join("/")}`);
    }

    it("a dedicated company's report is built from its own orders, saved in its own database, and the other company can't read or approve it", async () => {
      const started = await bravo.call("start_year_end_report", { year: 2026 });
      expect(started.isError, JSON.stringify(started)).toBeFalsy();
      const reportId = started.structuredContent.report_id;
      const report = await reportState(bravo, reportId, ["waiting_for_approval"]);
      // Exactly Bravo's own 2026 orders, from its own database; Alpha's never.
      const [own] = await asOwnerOn<{ n: number }>(
        env.TENANT_DATABASE_URL_ENTERPRISE,
        bravo.orgId,
        "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND ordered_on >= '2026-01-01' AND ordered_on < '2027-01-01'",
        [bravo.orgId],
      );
      expect(report.report.orders).toBe(own!.n);
      expect(JSON.stringify(report)).not.toContain(ALPHA.customer);
      const where = async (url: string) =>
        (await asOwnerOn<{ n: number }>(url, bravo.orgId, "SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND report_id = $2", [bravo.orgId, reportId]))[0]!.n;
      expect(await where(env.TENANT_DATABASE_URL_ENTERPRISE)).toBe(1);
      expect(await where(env.DATABASE_URL)).toBe(0);

      // Alpha (an admin of its own company) asking for, or approving, Bravo's
      // report gets the same words as for a report that doesn't exist.
      const none = "00000000-0000-4000-8000-000000000000";
      for (const tool of ["get_report_status", "approve_report"]) {
        const theirs = await alpha.call(tool, { report_id: reportId });
        const missing = await alpha.call(tool, { report_id: none });
        expect(theirs.isError, tool).toBe(true);
        expect(theirs.content[0].text.replace(reportId, "X"), tool).toBe(missing.content[0].text.replace(none, "X"));
      }
      expect(JSON.stringify((await alpha.call("get_report_status")).structuredContent.reports)).not.toContain(reportId);

      // Positive control: Bravo approves its own, and it is published.
      expect((await bravo.confirmCall("approve_report", { report_id: reportId })).isError).toBeFalsy();
      expect((await reportState(bravo, reportId, ["published"])).state).toBe("published");
    });

    it("a shared company's report counts only its own orders, not the other company's", async () => {
      const started = await alpha.call("start_year_end_report", { year: 2026 });
      const report = await reportState(alpha, started.structuredContent.report_id, ["waiting_for_approval"]);
      const [own] = await asOwnerOn<{ n: number }>(
        env.DATABASE_URL,
        alpha.orgId,
        "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND ordered_on >= '2026-01-01' AND ordered_on < '2027-01-01'",
        [alpha.orgId],
      );
      expect(report.report.orders).toBe(own!.n);
      expect(JSON.stringify(report)).not.toContain(BRAVO.customer);
    });
  });

  // Step 14: report tasks. A task id is a report id: tasks/get, tasks/update
  // and tasks/cancel find it only inside the caller's own company (and only
  // for the person who started it), on either tier.
  describe("Tasks", () => {
    async function taskDone(c: Connected, taskId: string) {
      for (let i = 0; i < 240; i++) {
        const task = (await c.tasksRpc("tasks/get", { taskId })).result;
        if (task && ["completed", "failed", "cancelled"].includes(task.status)) return task;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`task ${taskId} never finished`);
    }

    it("each company's task is built from its own orders in its own database, and the other company gets Task not found from tasks/get, tasks/update and tasks/cancel", async () => {
      for (const [me, other, theirs, url] of [
        [bravo, alpha, ALPHA, env.TENANT_DATABASE_URL_ENTERPRISE],
        [alpha, bravo, BRAVO, env.DATABASE_URL],
      ] as const) {
        const created = (await me.tasksRpc("tools/call", { name: "generate_sales_report", arguments: { from_month: "2026-01", to_month: "2026-12" } })).result;
        expect(created.resultType, JSON.stringify(created)).toBe("task");
        const taskId = created.taskId as string;

        // The other company: the same words as an id that doesn't exist, and
        // its tries change nothing.
        for (const [method, params] of [
          ["tasks/get", { taskId }],
          ["tasks/update", { taskId, inputResponses: { confirm_report_size: { action: "accept", content: { confirm: true } } } }],
          ["tasks/cancel", { taskId }],
        ] as const) {
          const res = await other.tasksRpc(method, params);
          expect(res.error, `${method} ${JSON.stringify(res)}`).toEqual(expect.objectContaining({ code: -32602, message: "Task not found" }));
        }

        const done = await taskDone(me, taskId);
        expect(done.status, JSON.stringify(done)).toBe("completed");
        const seen = JSON.stringify(done);
        expect(seen).not.toContain(theirs.customer);
        const [own] = await asOwnerOn<{ n: number }>(url, me.orgId,
          "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND ordered_on >= '2026-01-01' AND ordered_on < '2027-01-01'", [me.orgId]);
        expect(done.result.structuredContent.report.orders).toBe(own!.n);
        // Saved only in the company's own tier's database.
        const where = async (db: string) =>
          (await asOwnerOn<{ n: number }>(db, me.orgId, "SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND report_id = $2", [me.orgId, taskId]))[0]!.n;
        expect(await where(url)).toBe(1);
        expect(await where(url === env.DATABASE_URL ? env.TENANT_DATABASE_URL_ENTERPRISE : env.DATABASE_URL)).toBe(0);
      }
    });
  });

  // Step 15: events. Each company's events are written in its own tier's
  // database, read only inside its own transaction, and delivered only to
  // its own subscribers, whatever cursor, name or arguments the other sends.
  describe("Events", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const newOrder = async (c: Connected) => {
      const res = await c.call("create_order", { customer: "Karachi Foods", ordered_on: "2025-06-15", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
      expect(res.isError, JSON.stringify(res)).toBeFalsy();
      return res.structuredContent.order.order_ref as string;
    };

    it("each company's events are in its own tier's database, and poll, list_recent_events and any cursor show only its own", async () => {
      const startA = (await alpha.rpc("events/poll", { name: "order.created", cursor: null })).result;
      const startB = (await bravo.rpc("events/poll", { name: "order.created", cursor: null })).result;
      const refA = await newOrder(alpha);
      const refB = await newOrder(bravo);
      // Each event is stored in its own company's database only.
      const where = async (db: string, orgId: string, ref: string) =>
        (await asOwnerOn<{ n: number }>(db, orgId, "SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1 AND data->>'order_ref' = $2", [orgId, ref]))[0]!.n;
      expect(await where(env.DATABASE_URL, alpha.orgId, refA)).toBe(1);
      expect(await where(env.TENANT_DATABASE_URL_ENTERPRISE, bravo.orgId, refB)).toBe(1);
      expect(await where(env.DATABASE_URL, bravo.orgId, refB)).toBe(0);
      expect(await where(env.TENANT_DATABASE_URL_ENTERPRISE, alpha.orgId, refA)).toBe(0);

      for (const [me, mine, start, other, otherStart] of [
        [alpha, refA, startA.cursor, bravo, startB.cursor],
        [bravo, refB, startB.cursor, alpha, startA.cursor],
      ] as const) {
        // Its own cursor: its own event (positive control).
        const own = (await me.rpc("events/poll", { name: "order.created", cursor: start })).result;
        expect(own.events.map((e: any) => e.data.order_ref)).toContain(mine);
        // The other company's cursor, and the very start of the stream: still only its own.
        for (const cursor of [otherStart, "ev1_0"]) {
          const seen = (await me.rpc("events/poll", { name: "order.created", cursor, maxEvents: 50 })).result;
          // Never the other company's marked customer (its own may be there: other tests made orders for it).
          expect(JSON.stringify(seen)).not.toContain(me === alpha ? BRAVO.customer : ALPHA.customer);
        }
        const recent = await me.call("list_recent_events", { since_hours: 720, limit: 50 });
        expect(recent.structuredContent.events.map((e: any) => e.data.order_ref)).toContain(mine);
        // Order refs are per company (both may be SR-1xxx), so compare event ids instead.
        const otherIds = (await other.call("list_recent_events", { since_hours: 720, limit: 50 })).structuredContent.events.map((e: any) => e.event_id);
        const myIds = recent.structuredContent.events.map((e: any) => e.event_id);
        expect(myIds.filter((id: string) => otherIds.includes(id))).toEqual([]);
      }
    });

    it("a webhook subscription receives only its own company's events, never the other's", async () => {
      const secret = `whsec_${btoa("s".repeat(32))}`;
      const received: { url: string; body: any }[] = [];
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin === new URL(dns.endpoint).origin) {
          return Response.json({ Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
        }
        if (url.hostname !== "tenancy-hooks.example.com") return realFetch(input, init);
        const body = JSON.parse(String(init?.body));
        received.push({ url: url.toString(), body });
        return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
      });
      // Both companies subscribe the SAME URL: two subscriptions, two ids.
      const hook = "https://tenancy-hooks.example.com/both";
      const subA = (await alpha.rpc("events/subscribe", { name: "order.created", delivery: { url: hook, secret }, cursor: null })).result;
      const subB = (await bravo.rpc("events/subscribe", { name: "order.created", delivery: { url: hook, secret }, cursor: null })).result;
      expect(subA.id).not.toBe(subB.id);

      const refA = await newOrder(alpha);
      await publishEvents({ kind: "publish", envelope: { orgId: alpha.orgId, userId: alpha.userId, requestId: "t" } }, env);
      await publishEvents({ kind: "publish", envelope: { orgId: bravo.orgId, userId: bravo.userId, requestId: "t" } }, env);
      const events = received.filter((r) => r.body.eventId);
      expect(events.map((r) => r.body.data.order_ref)).toEqual([refA]);
      // Bravo's unsubscribe can't remove Alpha's subscription (same URL, name, arguments).
      expect((await bravo.rpc("events/unsubscribe", { name: "order.created", delivery: { url: hook } })).result.resultType).toBe("complete");
      expect((await bravo.rpc("events/unsubscribe", { name: "order.created", delivery: { url: hook } })).error.code).toBe(-32023);
      expect((await alpha.rpc("events/unsubscribe", { name: "order.created", delivery: { url: hook } })).result.resultType).toBe("complete");
    });
  });

  describe("a query with its WHERE clause removed", () => {
    it("row-level security still shows each company only its own rows, on both tiers", async () => {
      // As the connector, through the router, with no org_id filter at all.
      const unfiltered = (c: Connected, database: string) =>
        forTenant({ orgId: c.orgId, database }, async (db) => (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders")).rows.map((r) => r.org_id));
      expect(await unfiltered(alpha, "HYPERDRIVE")).toEqual([alpha.orgId]);
      // The dedicated database also holds the demo company's rows (migration
      // 001 loads them everywhere); Bravo still sees only its own.
      expect(await unfiltered(bravo, "TENANT_DB_ENTERPRISE")).toEqual([bravo.orgId]);
      const [demo] = await asOwnerOn<{ n: number }>(env.TENANT_DATABASE_URL_ENTERPRISE, "org_demo_stockroom", "SELECT count(*)::int AS n FROM orders");
      expect(demo!.n).toBeGreaterThan(0);
    });

    it("pointing one company's context at the other's database shows nothing of the other's", async () => {
      // Even if the router were wrong, Alpha's context in Bravo's database sees no rows.
      const rows = await forTenant({ orgId: alpha.orgId, database: "TENANT_DB_ENTERPRISE" }, async (db) =>
        (await db.query("SELECT order_ref FROM orders")).rows,
      );
      expect(rows).toEqual([]);
    });
  });

  describe("switching to a company you don't belong to", () => {
    it("the choose-company step refuses a company the user isn't in", async () => {
      // Give Alpha's user a second company, so the choose-company page shows.
      const second = await signUpAndConnect("AlphaTwo");
      await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
        .bind(crypto.randomUUID(), second.orgId, alpha.userId, Date.now())
        .run();
      await expect(signUpAndConnect("Alpha", { existing: { email: alpha.email, password: alpha.password }, chooseOrgId: bravo.orgId })).rejects.toThrow(/set-active failed \(403\)/);
      // Positive control: picking one of their own companies works.
      const ok = await signUpAndConnect("Alpha", { existing: { email: alpha.email, password: alpha.password }, chooseOrgId: second.orgId });
      expect(ok.orgId).toBe(second.orgId);
    });

    it("a token whose company the user doesn't belong to is refused before any tool runs", async () => {
      // serveMcp() is what runs after the token's signature has been checked,
      // so these claims stand for a validly signed token naming Bravo.
      const res = await serveMcp(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        { sub: alpha.userId, org_id: bravo.orgId, azp: "forged" },
      );
      expect(res.status).toBe(403);
      expect((await readJsonRpc(res)).error.message).toMatch(/no longer a member/);
    });

    it("a request with no token is refused, and a page can't stand in for one", async () => {
      expect((await mcpRequest(null, 1, "tools/list")).status).toBe(401);
      expect((await exports.default!.fetch(`${BASE}/mcp?org_id=${bravo.orgId}`)).status).toBe(401);
    });
  });
});
