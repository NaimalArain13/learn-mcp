// Proof that companies stay apart (book lessons 19.8 to 19.12).
//
// 1. The roles: the connector has no BYPASSRLS and can't change the schema.
// 2. The catalog: every business table has row-level security forced, with
//    the same company check in USING and WITH CHECK; no TRUNCATE right, no
//    SECURITY DEFINER function, no view that skips the policies.
// 3. The data matrix: acting as company B, try every business table and every
//    tool, and find nothing of company A's, while still finding B's own rows.
// 4. The query check: every tool query gives the same answer with row-level
//    security turned OFF, which proves each query filters by company itself.
//    Row-level security hides a missing org_id filter, so only this check
//    catches one (see NOTES.md: which check catches which bug).
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, withDb, type Db } from "../src/db.js";
import { FIND_CUSTOMER_SQL, FIND_ORDER_BY_DRAFT_SQL, FIND_PRODUCTS_SQL, NEXT_ORDER_REF_SQL, SUMMARY_GROUP_NAMES, getOrder, listOrders, salesSummary } from "../src/orders.js";
import { ASKABLE_QUESTION_NAMES, QUESTION_NAMES, answerQuestion } from "../src/sales.js";
import { TEST_EMBEDDER, testEmbedVector, toVectorLiteral } from "../src/embedding.js";
import { findProducts, searchPolicies } from "../src/policies.js";
import { MARKER_RULE, addPolicyMarker, asOwner, seedDemoSales, signUpAndConnect, type Connected } from "./helpers.js";
import { orderFormOptions } from "../src/order-form.js";
import { readPlaybook } from "../src/playbook.js";
import { FIND_DRAFT_PRODUCTS_SQL } from "../src/drafts.js";
import { FIND_IMPORT_PRODUCTS_SQL, FIND_IMPORT_SQL, ROWS_WITH_OUTCOME_SQL, importStatus } from "../src/imports.js";
import { activeReports, findReport, listReports, readOrdersPage, countOrders } from "../src/reports.js";
import { eventsAfter, headSeq, pollEvents, recentEvents } from "../src/events.js";

// Every table that holds company rows: any table with an org_id column.
// Found from the catalog, so a table added later is in the matrix at once.
async function businessTables(): Promise<string[]> {
  const rows = await asOwner<{ t: string }>(
    null,
    `SELECT table_schema || '.' || table_name AS t
       FROM information_schema.columns
      WHERE column_name = 'org_id' AND table_schema IN ('public', 'staging')
      ORDER BY 1`,
  );
  return rows.map((r) => r.t);
}

/** The tables the connector role may read, from its grants. */
async function connectorReadable(): Promise<Set<string>> {
  const rows = await asOwner<{ t: string }>(
    null,
    `SELECT table_schema || '.' || table_name AS t FROM information_schema.role_table_grants
      WHERE grantee = 'stockroom_app' AND privilege_type = 'SELECT'`,
  );
  return new Set(rows.map((r) => r.t));
}

/**
 * True when the owner role itself has BYPASSRLS (a Neon owner made in the
 * console may). Then no policy, forced or not, applies to it, so the owner
 * checks below are skipped and only the connector, the Worker's role, is
 * tested. The connector checks never skip.
 */
async function ownerBypassesRls(): Promise<boolean> {
  const [row] = await asOwner<{ b: boolean }>(null, "SELECT rolbypassrls OR rolsuper AS b FROM pg_roles WHERE rolname = current_user");
  return row!.b;
}

/** Runs `work` as the connector for one company, then rolls everything back. */
async function asConnectorThenRollBack<T>(orgId: string | null, work: (db: Db) => Promise<T>): Promise<T> {
  let result: T | undefined;
  const rollBack = new Error("roll back");
  await forTenant({ orgId: orgId ?? "", database: "HYPERDRIVE" }, async (db) => {
    // forTenant always sets a company. "No company" is tested by clearing it.
    if (orgId === null) await db.query("SELECT set_config('app.tenant_id', '', true)");
    result = await work(db);
    throw rollBack;
  }).catch((error) => {
    if (error !== rollBack) throw error;
  });
  return result as T;
}

describe("1. the roles", () => {
  it("the connector role stockroom_app has no BYPASSRLS, and isn't a superuser", async () => {
    const [role] = await asOwner<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
      null,
      "SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'",
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("the Worker really logs in as a member of stockroom_app, with no BYPASSRLS", async () => {
    const [me] = await forTenant({ orgId: "org_any", database: "HYPERDRIVE" }, async (db) =>
      (
        await db.query<{ rolbypassrls: boolean; rolsuper: boolean; member: boolean }>(
          `SELECT rolbypassrls, rolsuper, pg_has_role(current_user, 'stockroom_app', 'USAGE') AS member
             FROM pg_roles WHERE rolname = current_user`,
        )
      ).rows,
    );
    expect(me).toEqual({ rolbypassrls: false, rolsuper: false, member: true });
  });

  it("the connector can't change the schema, read the migration log, or TRUNCATE", async () => {
    for (const statement of [
      "CREATE TABLE public.sneaky (id int)",
      "ALTER TABLE orders DISABLE ROW LEVEL SECURITY",
      "DROP POLICY tenant_isolation ON orders",
      "SELECT * FROM schema_migrations",
      "TRUNCATE order_items",
      "SELECT * FROM staging.orders_2nf",
    ]) {
      await expect(asConnectorThenRollBack("org_any", (db) => db.query(statement)), statement).rejects.toThrow(
        /permission denied|must be owner/,
      );
    }
  });
});

describe("2. the catalog", () => {
  it("forces row-level security on every business table, with one company check for reads and writes", async () => {
    const tables = await businessTables();
    expect(tables.length).toBeGreaterThanOrEqual(10);
    const rows = await asOwner<{ t: string; enabled: boolean; forced: boolean; policies: number; qual: string | null; with_check: string | null; roles: string[] }>(
      null,
      `SELECT n.nspname || '.' || c.relname AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              count(p.policyname)::int AS policies, min(p.qual) AS qual, min(p.with_check) AS with_check,
              min(p.roles::text)::text[] AS roles
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
        WHERE n.nspname || '.' || c.relname = ANY ($1::text[])
        GROUP BY 1, 2, 3`,
      [tables],
    );
    expect(rows).toHaveLength(tables.length);
    const check = "(org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))";
    for (const row of rows) {
      expect({ ...row, t: row.t }).toEqual({ t: row.t, enabled: true, forced: true, policies: 1, qual: check, with_check: check, roles: ["public"] });
    }
  });

  it("gives no role TRUNCATE on any table", async () => {
    const rows = await asOwner<{ t: string; grantee: string }>(
      null,
      `SELECT n.nspname || '.' || c.relname AS t, a.grantee::regrole::text AS grantee
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace,
              aclexplode(c.relacl) a
        WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r' AND a.privilege_type = 'TRUNCATE'`,
    );
    expect(rows).toEqual([]);
  });

  it("has no SECURITY DEFINER function, and no view the connector reads that skips the policies", async () => {
    const definers = await asOwner(
      null,
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
    );
    expect(definers).toEqual([]);
    // A view runs with its OWNER's rights unless it is security_invoker, and a
    // materialized view is a copy with no policies at all.
    const views = await asOwner(
      null,
      `SELECT n.nspname || '.' || c.relname AS v, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging')
          AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
    );
    expect(views).toEqual([]);
  });
});

// Two companies with the same demo data, plus one marked row each, so a leak
// of A's rows into B's answers shows up by name. Each also gets its own
// settings row (step 07), marked by its sales threshold, and a marked policy
// and product description (step 08).
const A_MARK = { customer: "Alpha Marker Traders", email: "alpha@marker.test", ref: "SR-990001", threshold: 111111, importId: "0a0a0a0a-0000-4000-8000-0000000000a1", reportId: "0a0a0a0a-0000-4000-8000-0000000000a2" };
const B_MARK = { customer: "Bravo Marker Traders", email: "bravo@marker.test", ref: "SR-990002", threshold: 222222, importId: "0b0b0b0b-0000-4000-8000-0000000000b1", reportId: "0b0b0b0b-0000-4000-8000-0000000000b2" };
/** Step 11: the draft id on A's marked order in the query check. */
const A_DRAFT_ID = "0a0a0a0a-0000-4000-8000-00000000000a";

async function addMarker(orgId: string, mark: typeof A_MARK): Promise<void> {
  await asOwner(
    orgId,
    `WITH c AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Quetta') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) SELECT $1, $4, customer_id, '2026-11-15' FROM c RETURNING order_id)
     INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 7, 1234.00 FROM o, products p WHERE p.org_id = $1 AND p.name = 'Cooking Oil 5L'`,
    [orgId, mark.customer, mark.email, mark.ref],
  );
  await asOwner(orgId, "INSERT INTO company_settings (org_id, sales_threshold) VALUES ($1, $2)", [orgId, mark.threshold]);
  // Step 08: a marked policy passage, and the marker in a product description.
  await addPolicyMarker(env.DATABASE_URL, orgId, mark.customer);
  // Step 10: a playbook with the marker in a sales target.
  await asOwner(orgId, "INSERT INTO company_playbook (org_id, sales_targets) VALUES ($1, ARRAY[$2])", [orgId, `${mark.customer} target: 50 orders a month`]);
  // Step 12: an import with one failed row that names the marker.
  await asOwner(
    orgId,
    "INSERT INTO imports (org_id, import_id, started_by, request_id, total_rows, total_orders, message_count) VALUES ($1, $2, 'marker-user', 'marker', 1, 1, 1)",
    [orgId, mark.importId],
  );
  await asOwner(orgId, "INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason) VALUES ($1, $2, 2, 'failed', $3)", [
    orgId,
    mark.importId,
    `No customer "${mark.customer} Two" in your company.`,
  ]);
  // Step 13: a published year-end report whose top customer is the marker.
  const report = {
    year: 2026, orders: 1, units: 7, revenue: 8638, products_sold: 1, customers_buying: 1,
    by_month: Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, orders: i === 10 ? 1 : 0, revenue: i === 10 ? 8638 : 0 })),
    top_products: [{ name: "Cooking Oil 5L", orders: 1, units: 7, revenue: 8638 }],
    top_customers: [{ name: mark.customer, orders: 1, units: 7, revenue: 8638 }],
  };
  await asOwner(
    orgId,
    `INSERT INTO sales_reports (org_id, report_id, started_by, request_id, year, state, current_step, report, approved_by, published_at)
     VALUES ($1, $2, 'marker-user', 'marker', 2026, 'published', 'published', $3::jsonb, 'marker-user', now())`,
    [orgId, mark.reportId, JSON.stringify(report)],
  );
  // Step 15: an order.created event for the marked customer.
  await asOwner(
    orgId,
    `INSERT INTO event_outbox (org_id, event_id, name, data, caused_by, request_id)
     VALUES ($1, gen_random_uuid(), 'order.created', $2::jsonb, 'marker-user', 'marker')`,
    [orgId, JSON.stringify({ order_ref: mark.ref, total: 8638, customer_name: mark.customer, ordered_on: "2026-11-15" })],
  );
  // Step 16: an audit row whose user id carries the marker.
  await asOwner(
    orgId,
    `INSERT INTO audit_log (org_id, user_id, client_id, request_id, tool, outcome, duration_ms)
     VALUES ($1, $2, 'marker-client', 'marker', 'marker_tool', 'ok', 1)`,
    [orgId, `${mark.customer} user`],
  );
}

describe("3. the data matrix: company B against everything of company A's", () => {
  let a: Connected;
  let b: Connected;
  beforeAll(async () => {
    a = await signUpAndConnect("Alpha");
    b = await signUpAndConnect("Bravo");
    await seedDemoSales(a.orgId);
    await seedDemoSales(b.orgId);
    await addMarker(a.orgId, A_MARK);
    await addMarker(b.orgId, B_MARK);
  });

  it("reads: as B, every table shows rows, and none of them is another company's", async () => {
    const readable = await connectorReadable();
    const ownerExempt = await ownerBypassesRls();
    for (const table of await businessTables()) {
      // As the connector where it has SELECT, and as the owner on every table
      // (row-level security is forced on the owner too).
      const counts = await asOwner<{ mine: number; others: number }>(
        b.orgId,
        `SELECT count(*) FILTER (WHERE org_id = $1)::int AS mine, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
        [b.orgId],
      );
      if (!ownerExempt) expect(counts[0], `owner as B on ${table}`).toEqual({ mine: expect.any(Number), others: 0 });
      if (readable.has(table)) {
        const viaConnector = await asConnectorThenRollBack(b.orgId, async (db) =>
          (await db.query(`SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others, count(*)::int AS rows FROM ${table}`, [b.orgId])).rows[0],
        );
        expect(viaConnector.others, `connector as B on ${table}`).toBe(0);
        expect(viaConnector.rows, `connector as B on ${table} sees its own rows`).toBeGreaterThan(0);
      }
    }
  });

  it("reads with no company set see nothing at all (failing closed)", async () => {
    const readable = await connectorReadable();
    const ownerExempt = await ownerBypassesRls();
    for (const table of await businessTables()) {
      const [owner] = await asOwner<{ n: number }>(null, `SELECT count(*)::int AS n FROM ${table}`);
      if (!ownerExempt) expect(owner!.n, `owner, no company, ${table}`).toBe(0);
      if (readable.has(table)) {
        const n = await asConnectorThenRollBack(null, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);
        expect(n, `connector, no company, ${table}`).toBe(0);
      }
    }
  });

  it("updates and deletes: as B, A's rows can't be touched", async () => {
    // The connector has no DELETE at all on these (migrations 007 and 008).
    const noDelete = ["public.company_settings", "public.policy_documents", "public.company_playbook", "public.imports", "public.import_rows", "public.sales_reports", "public.event_outbox"];
    for (const table of [
      "public.customers", "public.categories", "public.products", "public.orders", "public.order_items", "public.company_settings",
      "public.policy_documents", "public.policy_passages", "public.company_playbook", "public.imports", "public.import_rows", "public.sales_reports",
      "public.event_outbox",
    ]) {
      const touched = await asConnectorThenRollBack(b.orgId, async (db) => {
        const updated = await db.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [a.orgId]);
        if (noDelete.includes(table)) return updated.rowCount ?? 0;
        const deleted = await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [a.orgId]);
        return (updated.rowCount ?? 0) + (deleted.rowCount ?? 0);
      });
      expect(touched, table).toBe(0);
    }
    for (const table of noDelete) {
      await expect(asConnectorThenRollBack(b.orgId, (db) => db.query(`DELETE FROM ${table}`)), table).rejects.toThrow(/permission denied/);
    }
    // Step 16: the audit log is append-only for the connector: no UPDATE, no DELETE, even of B's own rows.
    for (const statement of ["UPDATE audit_log SET outcome = 'ok'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
      await expect(asConnectorThenRollBack(b.orgId, (db) => db.query(statement)), statement).rejects.toThrow(/permission denied/);
    }
  });

  it("inserts: as B, no row can be written for A (WITH CHECK)", async () => {
    // Real ids of A's rows, read as A, so the only thing that can refuse the
    // insert is the policy (foreign keys and unique keys would accept it).
    const [ids] = await asOwner<{ category_id: string; customer_id: string; order_id: string; product_id: string }>(
      a.orgId,
      `SELECT (SELECT category_id FROM categories WHERE org_id = $1 LIMIT 1)::text AS category_id,
              (SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1)::text AS customer_id,
              (SELECT order_id FROM orders WHERE org_id = $1 AND order_ref = $2)::text AS order_id,
              (SELECT product_id FROM products WHERE org_id = $1 AND name = 'Basmati Rice 5kg')::text AS product_id`,
      [a.orgId, A_MARK.ref],
    );
    const probes: Record<string, [string, unknown[]]> = {
      "public.categories": ["INSERT INTO categories (org_id, name) VALUES ($1, 'Probe category')", [a.orgId]],
      "public.customers": ["INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Probe', 'probe@matrix.test', 'X')", [a.orgId]],
      "public.products": ["INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Probe product', 1)", [a.orgId, ids!.category_id]],
      "public.orders": ["INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ($1, 'SR-990099', $2, '2026-12-01')", [a.orgId, ids!.customer_id]],
      "public.order_items": ["INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)", [a.orgId, ids!.order_id, ids!.product_id]],
      // A already has a settings row, so as A this does nothing; as B the
      // policy refuses the proposed row before the conflict is looked at.
      "public.company_settings": ["INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [a.orgId]],
      // Step 08. A's marker-policy document exists, so the foreign key would
      // accept the passage: only the policy can refuse it.
      "public.policy_documents": ["INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'probe-doc', 'Probe')", [a.orgId]],
      "public.policy_passages": [
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, model) VALUES ($1, 'marker-policy', 99, 'Probe', $2::vector, $3)",
        [a.orgId, toVectorLiteral(testEmbedVector("probe")), TEST_EMBEDDER],
      ],
      // Step 10. A already has a playbook, so as A this does nothing; as B
      // the policy refuses it, like company_settings.
      "public.company_playbook": ["INSERT INTO company_playbook (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [a.orgId]],
      // Step 12. A's marked import exists, so the foreign key would accept
      // the row: only the policy can refuse it.
      "public.imports": [
        "INSERT INTO imports (org_id, import_id, started_by, request_id, total_rows, total_orders, message_count) VALUES ($1, gen_random_uuid(), 'probe', 'probe', 1, 1, 1)",
        [a.orgId],
      ],
      "public.import_rows": ["INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason) VALUES ($1, $2, 99, 'failed', 'probe')", [a.orgId, A_MARK.importId]],
      // Step 13.
      "public.sales_reports": ["INSERT INTO sales_reports (org_id, report_id, started_by, request_id, year) VALUES ($1, gen_random_uuid(), 'probe', 'probe', 2026)", [a.orgId]],
      // Step 15: an event for A can't be written as B (so it could never be delivered to A's subscribers).
      "public.event_outbox": ["INSERT INTO event_outbox (org_id, event_id, name, data, caused_by, request_id) VALUES ($1, gen_random_uuid(), 'order.created', '{}', 'probe', 'probe')", [a.orgId]],
      // Step 16: an audit row can't be written into A's log as B.
      "public.audit_log": ["INSERT INTO audit_log (org_id, user_id, client_id, request_id, tool, outcome, duration_ms) VALUES ($1, 'probe', 'probe', 'probe', 'probe', 'ok', 1)", [a.orgId]],
    };
    // Every table the connector may write has a probe: a new table needs one.
    const writable = await asOwner<{ t: string }>(
      null,
      `SELECT DISTINCT table_schema || '.' || table_name AS t FROM information_schema.role_table_grants
        WHERE grantee = 'stockroom_app' AND privilege_type IN ('INSERT', 'UPDATE') ORDER BY 1`,
    );
    expect(writable.map((w) => w.t)).toEqual(Object.keys(probes).sort());
    for (const [table, [statement, params]] of Object.entries(probes)) {
      await expect(asConnectorThenRollBack(b.orgId, (db) => db.query(statement, params)), table).rejects.toThrow(/row-level security policy/);
      // The same insert as A itself is accepted: the probe is valid, only the company is wrong.
      await expect(asConnectorThenRollBack(a.orgId, (db) => db.query(statement, params)), `${table} as A`).resolves.toBeDefined();
    }
  });

  it("every tool, called by B, shows B's marker and never A's", async () => {
    // Each call, and whether B's own marker must be in its answer (the
    // positive control: a tool that ran as nobody would pass the "never A's"
    // check by returning nothing, so where B's marker can show up, it must).
    const own = (args: Record<string, unknown>, mark = "Bravo Marker Traders") => ({ args, own: mark });
    const any = (args: Record<string, unknown>) => ({ args, own: null });
    const calls: Record<string, { args: Record<string, unknown>; own: string | null }[]> = {
      // Rankings moved to get_sales_summary in step 17; its by-customer
      // call below is the positive control for B's customer name.
      answer_business_question: ASKABLE_QUESTION_NAMES.map((question) => any({ question, limit: 50 })),
      list_orders: [any({ limit: 50 }), own({ customer: "marker", limit: 50 }), own({ product: "oil", from: "2026-11-15", to: "2026-11-15", limit: 50 })],
      get_order: [own({ order_ref: B_MARK.ref }), any({ order_ref: A_MARK.ref })],
      get_sales_summary: SUMMARY_GROUP_NAMES.map((by) => (by === "customer" ? own({ by, limit: 50 }) : any({ by, limit: 50 }))),
      create_order: [any({ customer: A_MARK.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] })],
      list_company_members: [any({})],
      // Step 07's tools. The settings show B's threshold, never A's.
      list_my_companies: [any({})],
      get_company_settings: [own({}, String(B_MARK.threshold))],
      update_company_settings: [own({ fiscal_year_start_month: 7 }, String(B_MARK.threshold))],
      invite_member: [any({ email: "someone-new@marker.test" })],
      remove_member: [any({ email: A_MARK.email })],
      // Step 08's tools: B's marked rule and product come back, never A's.
      search_sales_policy: [own({ question: `Who ${MARKER_RULE}` }), own({ question: "Can Alpha Marker Traders order on credit on Fridays?" })],
      find_products: [own({ description: "OIL-COK-05L" }), any({ description: "cooking oil for frying" })],
      add_policy_document: [any({ document_id: "matrix-probe", title: "Probe", content: "1. A probe rule about returns." })],
      // Step 09: the order form lists B's customers, B's marked one included.
      open_order_form: [own({})],
      // Step 19: B's dashboard shows B's marked customer, never A's.
      show_sales_dashboard: [
        own({ panels: ["recent_orders", "top_customers", "kpis"], from: "2026-11-15", to: "2026-11-15" }),
        any({ panels: ["my_draft", "imports", "reports", "by_category"], period: "all_time" }),
      ],
      // Step 10: the playbook shows B's marked target, never A's. The update
      // changes only the sign-off steps, so B's target comes back with it.
      get_company_playbook: [own({})],
      update_company_playbook: [own({ sign_off_steps: ["Regional manager approves the review"] })],
      // Step 11: B's draft, in B's own Durable Object. A's customer can't go
      // in it (same words as a customer that doesn't exist); B's own can, and
      // submitting it makes an order for B's marked customer.
      add_to_draft: [any({ customer: A_MARK.email }), own({ customer: B_MARK.email, items: [{ product: "Cooking Oil 5L", quantity: 2 }] })],
      view_draft: [own({})],
      submit_draft: [own({})],
      clear_draft: [any({})],
      // Step 12: B imports a file naming A's customer (each row fails with
      // the not-in-your-company words), and asks for A's import by its id.
      bulk_import_orders: [any({ csv: `order_number,ordered_on,customer,product,quantity\nM-1,2026-10-01,${A_MARK.email},Cooking Oil 5L,1` })],
      get_import_status: [any({}), any({ import_id: A_MARK.importId })],
      // Step 13: B's own published report shows B's marked customer; A's
      // report id finds nothing, to read or to approve. Starting a report
      // reads only B's orders.
      start_year_end_report: [any({ year: 2026 })],
      get_report_status: [any({}), own({ report_id: B_MARK.reportId }), any({ report_id: A_MARK.reportId })],
      approve_report: [any({ report_id: A_MARK.reportId })],
      // Step 14: a report over months reads only B's orders (as a plain
      // tool call; the task side is in test/tasks/report-tasks.test.ts).
      generate_sales_report: [any({ from_month: "2026-01", to_month: "2026-06" })],
      // Step 15: B's recent events show B's marked order event, never A's.
      list_recent_events: [own({ since_hours: 720, limit: 50 }), own({ name: "order.created", since_hours: 720, limit: 50 })],
      // Step 16: B's audit log shows B's marked row, never A's.
      list_audit_log: [own({ tool: "marker_tool", limit: 100 }), any({ limit: 100 })],
    };
    // Every tool is in the matrix: a tool added later fails here until it is.
    const { result } = await b.rpc("tools/list");
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(calls).sort());

    for (const [tool, list] of Object.entries(calls)) {
      for (const { args, own: mustShowOwn } of list) {
        const label = `${tool} ${JSON.stringify(args)}`;
        // Leave out what the caller typed: a tool may echo its own input
        // ("No customer alpha@... in your company"), which leaks nothing.
        // Step 16: destructive tools are confirmed, as B's user would (two calls).
        let answer = JSON.stringify(await b.confirmCall(tool, args));
        for (const typed of JSON.stringify(args).match(/"[^"]*"/g) ?? []) answer = answer.replaceAll(typed.slice(1, -1), "");
        expect(answer, label).not.toContain("Alpha Marker");
        expect(answer, label).not.toContain(A_MARK.email);
        expect(answer, label).not.toContain(a.email);
        expect(answer, label).not.toContain(String(A_MARK.threshold));
        if (mustShowOwn) expect(answer, `${label} must show B's own rows`).toContain(mustShowOwn);
      }
    }
  }, 600_000); // dozens of calls one after another: on a remote Neon branch this takes minutes

  it("'not found' is word for word the same for A's order and for one that doesn't exist", async () => {
    const theirs = await b.call("get_order", { order_ref: A_MARK.ref });
    const missing = await b.call("get_order", { order_ref: "SR-990077" });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace(A_MARK.ref, "X")).toBe(missing.content[0].text.replace("SR-990077", "X"));
    const theirCustomer = await b.call("create_order", { customer: A_MARK.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const noCustomer = await b.call("create_order", { customer: "ghost@marker.test", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(theirCustomer.content[0].text.replace(A_MARK.email, "X")).toBe(noCustomer.content[0].text.replace("ghost@marker.test", "X"));
  });

  it("B's new orders are numbered from B's own orders, not A's", async () => {
    // SR-990003 is the order the matrix above made with B's submit_draft.
    const created = await b.call("create_order", { customer: B_MARK.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(created.structuredContent.order.order_ref).toBe("SR-990004");
    const aNext = await a.call("create_order", { customer: A_MARK.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(aNext.structuredContent.order.order_ref).toBe("SR-990002");
  });
});

describe("4. the query check: every tool query filters by company by itself", () => {
  let a: Connected;
  let b: Connected;
  beforeAll(async () => {
    a = await signUpAndConnect("Alpha2");
    b = await signUpAndConnect("Bravo2");
    await seedDemoSales(a.orgId);
    await seedDemoSales(b.orgId);
    await addMarker(a.orgId, { ...A_MARK, email: "alpha2@marker.test" });
    // Step 11: A's marked order came from a draft, so B's look-up by that
    // draft id has a row of A's to (not) find.
    await asOwner(a.orgId, "UPDATE orders SET draft_id = $2 WHERE org_id = $1 AND order_ref = $3", [a.orgId, A_DRAFT_ID, A_MARK.ref]);
    // B has a policy too, so its searches return rows to compare.
    await addPolicyMarker(env.DATABASE_URL, b.orgId, "Bravo Marker Traders");
  });

  /** Every data function the tools call, as B, on a given connection. */
  async function everyQuery(db: Db, orgId: string) {
    const out: Record<string, unknown> = {};
    for (const q of QUESTION_NAMES) out[`question:${q}`] = await answerQuestion(db, orgId, q, { from: null, to: null }, 50);
    for (const by of SUMMARY_GROUP_NAMES) out[`summary:${by}`] = await salesSummary(db, orgId, by, { from: null, to: null }, 50);
    out["list_orders"] = await listOrders(db, orgId, { from: null, to: null, customer: null, product: null }, null, 50);
    out["list_orders:filtered"] = await listOrders(db, orgId, { from: "2026-11-01", to: null, customer: "marker", product: "oil" }, null, 50);
    out["get_order:A's ref"] = await getOrder(db, orgId, A_MARK.ref);
    out["create_order:find A's customer"] = (await db.query(FIND_CUSTOMER_SQL, [orgId, "alpha2@marker.test"])).rows;
    out["create_order:find products"] = (await db.query(FIND_PRODUCTS_SQL, [orgId, ["cooking oil 5l"]])).rows.length;
    out["create_order:next ref"] = (await db.query(NEXT_ORDER_REF_SQL, [orgId])).rows;
    // Step 08: the searches, with a question aimed at A's marked rule.
    const question = testEmbedVector(`Alpha Marker Traders ${MARKER_RULE}`);
    out["search_sales_policy"] = await searchPolicies(db, orgId, question, TEST_EMBEDDER, -1);
    out["find_products"] = await findProducts(db, orgId, "OIL-COK-05L cooking oil", question, TEST_EMBEDDER, 10, "hybrid", -1);
    // Step 09: the order form's customers and products.
    out["open_order_form"] = await orderFormOptions(db, orgId);
    // Step 10: the playbook behind the company-playbook skill.
    out["company_playbook"] = await readPlaybook(db, orgId);
    // Step 11: the draft tools' product check, and the look-up that makes
    // submit_draft safe to retry, asked for A's draft id.
    out["add_to_draft:find products"] = (await db.query(FIND_DRAFT_PRODUCTS_SQL, [orgId, ["cooking oil 5l"]])).rows;
    out["submit_draft:A's draft"] = (await db.query(FIND_ORDER_BY_DRAFT_SQL, [orgId, A_DRAFT_ID])).rows;
    // Step 12: B's own imports, A's import asked for by id (as A's starter
    // and as B's), and the consumer's look-ups for A's import.
    out["get_import_status:own"] = await importStatus(db, orgId, "marker-user", null, 5);
    out["get_import_status:A's"] = await importStatus(db, orgId, "marker-user", A_MARK.importId, 1);
    out["consumer:find A's import"] = (await db.query(FIND_IMPORT_SQL, [orgId, A_MARK.importId, "marker-user"])).rows;
    out["consumer:A's rows"] = (await db.query(ROWS_WITH_OUTCOME_SQL, [orgId, A_MARK.importId, [2]])).rows;
    out["consumer:products"] = (await db.query(FIND_IMPORT_PRODUCTS_SQL, [orgId, ["cooking oil 5l"]])).rows.length;
    // Step 13: the report tools' look-ups (A's report by id, the lists, the
    // runs still going) and the Workflow's page read.
    out["get_report_status:A's"] = await findReport(db, orgId, A_MARK.reportId);
    out["get_report_status:list"] = await listReports(db, orgId, { userId: "marker-user", isAdmin: true }, 5);
    out["start_year_end_report:active"] = await activeReports(db, orgId, 2026);
    out["workflow:page"] = await readOrdersPage(db, orgId, 2026, "0");
    // Step 14: the period's order count and a page read over months.
    out["task:count"] = await countOrders(db, orgId, { from: "2025-07", to: "2026-12" });
    out["task:page"] = await readOrdersPage(db, orgId, { from: "2025-07", to: "2026-12" }, "0");
    // Step 15: every events read: the head, a poll from the very start, the
    // publisher's read and list_recent_events.
    out["events:head"] = await headSeq(db, orgId);
    out["events:poll"] = await pollEvents(db, orgId, { name: "order.created", args: {}, afterSeq: 0, maxEvents: 50 }, new Date("2026-12-31T00:00:00Z"));
    out["events:after"] = (await eventsAfter(db, orgId, 0, new Date("2000-01-01T00:00:00Z"), 100)).map((e) => e.event_id);
    out["events:recent"] = (await recentEvents(db, orgId, { name: null, since: new Date("2000-01-01T00:00:00Z"), limit: 50 })).map((e) => e.event_id);
    return out;
  }

  it("gives the same answers with row-level security switched off", async () => {
    // With the policies on: the normal way, as the connector, for B.
    const withRls = await asConnectorThenRollBack(b.orgId, (db) => everyQuery(db, b.orgId));

    // With the policies off: as the owner, in a transaction that switches
    // FORCE off (so the table owner skips the policies), sets no company, and
    // is rolled back at the end, so nothing changes for anyone else. If a
    // query lost its org_id filter, A's rows would now pour in.
    const tables = await businessTables();
    const withoutRls = await withDb(env.DATABASE_URL, async (db) => {
      await db.query("BEGIN");
      try {
        for (const t of tables) await db.query(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`);
        // Make sure the policies really are off for this connection: with no
        // company set, a policy would hide every row.
        const [seen] = (await db.query<{ n: number }>("SELECT count(DISTINCT org_id)::int AS n FROM orders")).rows;
        expect(seen!.n).toBeGreaterThan(1);
        return await everyQuery(db, b.orgId);
      } finally {
        await db.query("ROLLBACK");
      }
    });

    for (const key of Object.keys(withRls)) {
      expect(withoutRls[key], key).toEqual(withRls[key]);
    }
  });
});
