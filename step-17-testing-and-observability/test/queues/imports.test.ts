// Step 12: bulk order imports through Cloudflare Queues.
//
// 1. The CSV: parsing, the header and size checks, and the batches.
// 2. Through /mcp and the REAL queue: bulk_import_orders answers at once,
//    the Worker's queue() handler writes the rows in the background, and
//    get_import_status reports rows done, rows failed and why.
// 3. The consumer called directly, one message at a time, so the tests
//    control the order of events: a duplicate delivery, a person removed or
//    demoted in the middle of an import, the dead-letter queue, retries, and
//    messages that try to write into another company.
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db.js";
import {
  MAX_CSV_CHARS,
  MAX_IMPORT_ROWS,
  ROWS_PER_MESSAGE,
  parseCsv,
  parseOrdersCsv,
  recordImport,
  splitIntoBatches,
  type ImportMessage,
} from "../../src/imports.js";
import { IMPORT_DEAD_LETTER_QUEUE, IMPORT_QUEUE, consumeDeadLetter, consumeImportMessage, handleQueue } from "../../src/import-consumer.js";
import { asOwner, seedDemoSales, setRole, signUpAndConnect, type Connected } from "../helpers.js";

const HEADER = "order_number,ordered_on,customer,product,quantity,unit_price";

/** A CSV of `orders` good orders, each with 2 lines, numbered from `from`. */
function goodCsv(orders: number, from = 1): string {
  const lines = [HEADER];
  for (let i = from; i < from + orders; i++) {
    lines.push(`IMP-${i},2026-10-0${(i % 9) + 1},orders@karachifoods.pk,Cooking Oil 5L,${i},`);
    lines.push(`IMP-${i},2026-10-0${(i % 9) + 1},orders@karachifoods.pk,Basmati Rice 5kg,1,999.50`);
  }
  return lines.join("\n");
}

async function count(orgId: string, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await asOwner<{ n: number }>(orgId, sql, [orgId, ...params]);
  return row!.n;
}
const importedOrders = (orgId: string, importId: string) => count(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND import_id = $2", [importId]);
const importRows = (orgId: string, importId: string) => count(orgId, "SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2", [importId]);

/**
 * Starts an import WITHOUT the queue: records it exactly as the tool does and
 * returns its messages, so a test can deliver them to the consumer itself,
 * one by one, in the order it chooses.
 */
async function startDirectImport(user: Connected, csv: string): Promise<{ importId: string; messages: ImportMessage[] }> {
  const parsed = parseOrdersCsv(csv);
  if (!parsed.ok) throw new Error(parsed.message);
  const importId = crypto.randomUUID();
  const batches = splitIntoBatches(parsed.rows);
  await forTenant({ orgId: user.orgId, database: "HYPERDRIVE" }, (db) =>
    recordImport(db, user.orgId, { importId, userId: user.userId, requestId: "test-request", rows: parsed.rows.length, orders: parsed.orders, messages: batches.length }),
  );
  const envelope = { orgId: user.orgId, userId: user.userId, requestId: "test-request" };
  return { importId, messages: batches.map((rows, i) => ({ kind: "order-import", envelope, import_id: importId, batch: i + 1, rows })) };
}

/**
 * Polls get_import_status until the import has finished (the real queue runs in the background).
 * Over a real Neon connection each batch can take tens of seconds, and a retried batch waits
 * 10 s, 20 s, 40 s first, so the wait is generous.
 */
async function waitForImport(user: Connected, importId: string, timeoutMs = 240_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await user.call("get_import_status", { import_id: importId });
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
    const status = res.structuredContent.imports[0];
    if (status.finished) return { status, text: res.content[0].text };
    if (Date.now() > deadline) throw new Error(`import ${importId} didn't finish: ${JSON.stringify(status)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe("1. the CSV", () => {
  it("parses quoted cells, commas and quotes inside them, CRLF line ends and blank lines", () => {
    const text = 'a,b,c\r\n"Lahore, Punjab","say ""hi""",3\r\n\r\n"two\nlines",,x\n';
    expect(parseCsv(text)).toEqual([
      ["a", "b", "c"],
      ["Lahore, Punjab", 'say "hi"', "3"],
      ["two\nlines", "", "x"],
    ]);
    expect(parseCsv('a,"never closed\n1')).toBeNull();
  });

  it("checks the header and the size before anything is queued, with an error that says what to fix", () => {
    const fail = (text: string) => {
      const r = parseOrdersCsv(text);
      expect(r.ok).toBe(false);
      return r.ok ? "" : r.message;
    };
    expect(fail("order_number,ordered_on,customer,product")).toMatch(/missing: quantity/);
    // No column can name a company: the company comes only from the token.
    expect(fail("company,order_number,ordered_on,customer,product,quantity\nx,1,2026-01-01,a,b,1")).toMatch(/doesn't know: "company"/);
    expect(fail("order_number,order_number,ordered_on,customer,product,quantity\n1,1,2026-01-01,a,b,1")).toMatch(/appears twice/);
    expect(fail(HEADER)).toMatch(/no order rows/);
    expect(fail("x".repeat(MAX_CSV_CHARS + 1))).toMatch(/limit is 100,000/);
    expect(fail([HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `${i},2026-01-01,a,b,1,`)].join("\n"))).toMatch(/at most 2000/);

    // Columns in any order, unit_price optional; a short row is flagged, not dropped.
    const ok = parseOrdersCsv("Quantity,Product,Customer,Ordered_On,Order_Number\n2,Cooking Oil 5L,Karachi Foods,2026-10-01,A-1\n1,Ghee 1kg,Karachi Foods\n");
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.rows[0]).toEqual({ row: 2, order_number: "A-1", ordered_on: "2026-10-01", customer: "Karachi Foods", product: "Cooking Oil 5L", quantity: "2", unit_price: "", problem: null });
    expect(ok.rows[1]!.problem).toMatch(/Row 3 has 3 value\(s\), but the header has 5 columns/);
  });

  it(`packs rows into batches of at most ${ROWS_PER_MESSAGE}, every order whole in one batch, every row exactly once`, () => {
    const parsed = parseOrdersCsv(goodCsv(60)); // 120 rows, 60 orders of 2
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const batches = splitIntoBatches(parsed.rows);
    expect(batches.length).toBe(3);
    for (const b of batches) expect(b.length).toBeLessThanOrEqual(ROWS_PER_MESSAGE);
    expect(batches.flat().map((r) => r.row).sort((a, b) => a - b)).toEqual(parsed.rows.map((r) => r.row));
    const batchOf = new Map<string, number>();
    batches.forEach((b, i) => b.forEach((r) => {
      expect(batchOf.get(r.order_number) ?? i, r.order_number).toBe(i);
      batchOf.set(r.order_number, i);
    }));
  });
});

describe("2. through /mcp and the real queue", () => {
  let admin: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("Importer");
    await seedDemoSales(admin.orgId);
  });

  it("answers at once with an import id, then the background consumer writes the good rows and reports each bad one", async () => {
    const csv = [
      HEADER,
      "Q-1,2026-10-01,orders@karachifoods.pk,Cooking Oil 5L,3,",
      "Q-1,2026-10-01,orders@karachifoods.pk,Basmati Rice 5kg,2,1500.25",
      "Q-2,2026-10-02,Karachi Foods,Black Tea 900g,4,",
      "Q-3,2026-13-40,orders@karachifoods.pk,Cooking Oil 5L,1,",
      "Q-4,2026-10-03,nobody@nowhere.test,Cooking Oil 5L,1,",
      "Q-5,2026-10-03,orders@karachifoods.pk,Moon Rocks,1,",
      "Q-5,2026-10-03,orders@karachifoods.pk,Cooking Oil 5L,1,",
      "Q-6,2026-10-04,orders@karachifoods.pk,Cooking Oil 5L,0,",
    ].join("\n");
    const started = await admin.confirmCall("bulk_import_orders", { csv });
    expect(started.isError, JSON.stringify(started)).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ rows: 8, orders: 6, batches: 1, not_queued_rows: 0 });
    const importId = started.structuredContent.import_id;
    expect(started.content[0].text).toContain("get_import_status");

    const { status, text } = await waitForImport(admin, importId);
    expect(status).toMatchObject({ state: "finished", finished: true, rows: { total: 8, imported: 3, failed: 5, waiting: 0 }, orders_created: 2, stopped_reason: null });
    const reasons = Object.fromEntries(status.failed_rows.map((f: { row: number; reason: string }) => [f.row, f.reason]));
    expect(reasons[5]).toMatch(/ordered_on "2026-13-40" is not a date/);
    expect(reasons[6]).toMatch(/No customer "nobody@nowhere.test" in your company/);
    expect(reasons[7]).toMatch(/No product called "Moon Rocks"/);
    expect(reasons[8]).toMatch(/Not imported because row 7 of the same order names an unknown product/);
    expect(reasons[9]).toMatch(/quantity "0" must be a whole number/);
    expect(text).toMatch(/Failures by reason/);

    // The orders are real, with the file's price where it gave one and the list price where it didn't.
    const lines = await asOwner<{ source_order_number: string; product: string; quantity: number; unit_price: string }>(
      admin.orgId,
      `SELECT o.source_order_number, p.name AS product, i.quantity, i.unit_price::text
         FROM orders o JOIN order_items i USING (org_id, order_id) JOIN products p USING (org_id, product_id)
        WHERE o.org_id = $1 AND o.import_id = $2 ORDER BY 1, 2`,
      [admin.orgId, importId],
    );
    expect(lines.map((l) => [l.source_order_number, l.product, l.quantity])).toEqual([
      ["Q-1", "Basmati Rice 5kg", 2],
      ["Q-1", "Cooking Oil 5L", 3],
      ["Q-2", "Black Tea 900g", 4],
    ]);
    expect(lines[0]!.unit_price).toBe("1500.25");
    // The imported orders show up in the normal tools.
    const listed = await admin.call("list_orders", { from: "2026-10-01", to: "2026-10-02", limit: 50 });
    expect(listed.structuredContent.orders.length).toBeGreaterThanOrEqual(2);
  });

  it("a larger import in several batches finishes with every row accounted for", async () => {
    const started = await admin.confirmCall("bulk_import_orders", { csv: goodCsv(60, 100) });
    expect(started.structuredContent).toMatchObject({ rows: 120, orders: 60, batches: 3 });
    const { status } = await waitForImport(admin, started.structuredContent.import_id);
    expect(status.rows).toEqual({ total: 120, imported: 120, failed: 0, waiting: 0 });
    expect(status.orders_created).toBe(60);
  }, 300_000);

  it("refuses a member, and a bad header, before anything is recorded or queued", async () => {
    const before = await count(admin.orgId, "SELECT count(*)::int AS n FROM imports WHERE org_id = $1");
    const header = await admin.confirmCall("bulk_import_orders", { csv: "when,who\n1,2" });
    expect(header.isError).toBe(true);
    expect(header.content[0].text).toMatch(/Nothing was imported/);
    await setRole(admin.orgId, admin.userId, "member");
    try {
      const member = await admin.confirmCall("bulk_import_orders", { csv: goodCsv(1, 500) });
      expect(member.isError).toBe(true);
      expect(member.content[0].text).toMatch(/403 Forbidden: only an admin/);
    } finally {
      await setRole(admin.orgId, admin.userId, "admin");
    }
    expect(await count(admin.orgId, "SELECT count(*)::int AS n FROM imports WHERE org_id = $1")).toBe(before);
  });

  it("shows each person only their own imports: another admin's, another company's and a made-up id get the same answer", async () => {
    const mine = await admin.confirmCall("bulk_import_orders", { csv: goodCsv(1, 600) });
    const importId = mine.structuredContent.import_id;
    // A second admin in the SAME company.
    const colleague = await signUpAndConnect("Colleague");
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), admin.orgId, colleague.userId, Date.now())
      .run();
    const inCompany = await signUpAndConnect("Colleague", { existing: { email: colleague.email, password: colleague.password }, chooseOrgId: admin.orgId });
    const other = await signUpAndConnect("Elsewhere");

    const made = "00000000-0000-4000-8000-000000000000";
    const answer = async (who: Connected, id: string) => {
      const res = await who.call("get_import_status", { import_id: id });
      expect(res.isError).toBe(true);
      return res.content[0].text.replace(id, "X");
    };
    const expected = await answer(admin, made);
    expect(await answer(inCompany, importId)).toBe(expected);
    expect(await answer(other, importId)).toBe(expected);
    // Without an id: the colleague and the other company list none of the admin's.
    expect((await inCompany.call("get_import_status")).structuredContent.imports).toEqual([]);
    expect((await other.call("get_import_status")).structuredContent.imports).toEqual([]);
    // Positive control: the admin sees it.
    const own = await admin.call("get_import_status");
    expect(own.structuredContent.imports.map((i: { import_id: string }) => i.import_id)).toContain(importId);
    await waitForImport(admin, importId);
  });
});

describe("3. the consumer, one message at a time", () => {
  let admin: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("Direct");
    await seedDemoSales(admin.orgId);
  });

  it("a message delivered twice (at-least-once delivery) creates no duplicate order and no duplicate row", async () => {
    const { importId, messages } = await startDirectImport(admin, goodCsv(5, 1000));
    expect(messages).toHaveLength(1);
    const first = await consumeImportMessage(messages[0], env);
    expect(first).toEqual({ kind: "written", imported: 10, failed: 0, skipped: 0 });
    const ordersBefore = await count(admin.orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1");

    const again = await consumeImportMessage(messages[0], env);
    expect(again).toEqual({ kind: "written", imported: 0, failed: 0, skipped: 10 });
    expect(await count(admin.orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1")).toBe(ordersBefore);
    expect(await importedOrders(admin.orgId, importId)).toBe(5);
    expect(await importRows(admin.orgId, importId)).toBe(10);

    // Even if the row outcomes were lost, the order key alone stops a duplicate.
    await withRowsForgotten(admin.orgId, importId, async () => {
      const replay = await consumeImportMessage(messages[0], env);
      expect(replay).toMatchObject({ kind: "written", imported: 10, failed: 0 });
    });
    expect(await importedOrders(admin.orgId, importId)).toBe(5);
  });

  it("authority at run time: the person is removed mid-import, and the remaining batches are refused, not written", async () => {
    const person = await signUpAndConnect("Leaver");
    await seedDemoSales(person.orgId);
    const { importId, messages } = await startDirectImport(person, goodCsv(60, 2000));
    expect(messages).toHaveLength(3);

    expect(await consumeImportMessage(messages[0], env)).toMatchObject({ kind: "written", imported: 50 });
    // An admin removes them between two batches.
    await env.DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(person.orgId, person.userId).run();
    const second = await consumeImportMessage(messages[1], env);
    expect(second).toMatchObject({ kind: "stopped", failed: 50, reason: expect.stringMatching(/no longer a member/) });
    // Adding them back doesn't restart a stopped import.
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), person.orgId, person.userId, Date.now())
      .run();
    expect(await consumeImportMessage(messages[2], env)).toMatchObject({ kind: "stopped", failed: 20 });

    expect(await importedOrders(person.orgId, importId)).toBe(25);
    const status = (await person.call("get_import_status", { import_id: importId })).structuredContent.imports[0];
    expect(status).toMatchObject({ state: "stopped", finished: true, rows: { total: 120, imported: 50, failed: 70, waiting: 0 } });
    expect(status.stopped_reason).toMatch(/no longer a member of the company/);
    expect(status.failure_reasons[0].reason).toMatch(/^Not imported: the import was stopped/);
  });

  it("authority at run time: a demoted admin's remaining batches are refused too", async () => {
    const person = await signUpAndConnect("Demoted");
    await seedDemoSales(person.orgId);
    const { importId, messages } = await startDirectImport(person, goodCsv(30, 3000));
    expect(messages).toHaveLength(2);
    expect(await consumeImportMessage(messages[0], env)).toMatchObject({ kind: "written", imported: 50 });
    await setRole(person.orgId, person.userId, "member");
    expect(await consumeImportMessage(messages[1], env)).toMatchObject({ kind: "stopped", reason: expect.stringMatching(/no longer an admin/) });
    expect(await importedOrders(person.orgId, importId)).toBe(25);
  });

  it("a message can't write into another company: the envelope's company decides, and an import id from elsewhere is ignored", async () => {
    const other = await signUpAndConnect("OtherCo");
    await seedDemoSales(other.orgId);
    const { importId, messages } = await startDirectImport(admin, goodCsv(2, 4000));
    const otherOrders = await count(other.orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1");

    // The other company's envelope with this company's import id: not found,
    // nothing written anywhere.
    const forged = { ...messages[0]!, envelope: { orgId: other.orgId, userId: other.userId, requestId: "forged" } };
    expect(await consumeImportMessage(forged, env)).toEqual({ kind: "not_found" });
    // This company, but another person than the one who started it: not found either.
    const otherPerson = { ...messages[0]!, envelope: { ...messages[0]!.envelope, userId: other.userId } };
    expect(await consumeImportMessage(otherPerson, env)).toEqual({ kind: "not_found" });
    expect(await importRows(admin.orgId, importId)).toBe(0);
    expect(await count(other.orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1")).toBe(otherOrders);

    // The other company's own import naming THIS company's customer: refused
    // row by row with the same words as a customer that doesn't exist.
    const theirs = await startDirectImport(other, `${HEADER}\nX-1,2026-10-01,Direct Only Customer,Cooking Oil 5L,1,`);
    await asOwner(admin.orgId, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Direct Only Customer', 'direct-only@customer.test', 'Multan')", [admin.orgId]);
    expect(await consumeImportMessage(theirs.messages[0], env)).toMatchObject({ kind: "written", imported: 0, failed: 1 });
    const [row] = await asOwner<{ reason: string }>(other.orgId, "SELECT reason FROM import_rows WHERE org_id = $1", [other.orgId]);
    expect(row!.reason).toBe('No customer "Direct Only Customer" in your company. Use the customer\'s exact email or exact name.');
  });

  it("the dead-letter consumer fails only the rows still waiting, so the import finishes", async () => {
    const { importId, messages } = await startDirectImport(admin, goodCsv(30, 5000));
    expect(await consumeImportMessage(messages[0], env)).toMatchObject({ kind: "written", imported: 50 });
    // Both messages end up in the dead-letter queue (the first one, say,
    // after a retry whose ack was lost).
    expect(await consumeDeadLetter(messages[0], env)).toMatchObject({ kind: "written", failed: 50 });
    expect(await consumeDeadLetter(messages[1], env)).toMatchObject({ kind: "written", failed: 10 });
    const status = (await admin.call("get_import_status", { import_id: importId })).structuredContent.imports[0];
    // The first batch's rows keep their outcome: imported.
    expect(status).toMatchObject({ state: "finished", rows: { total: 60, imported: 50, failed: 10, waiting: 0 } });
    expect(status.failure_reasons[0].reason).toMatch(/kept failing/);
  });

  it("the queue() handler acks good and unknown messages, and retries a batch the database can't take, with a growing delay", async () => {
    const { importId, messages } = await startDirectImport(admin, goodCsv(1, 6000));
    // A company whose tenant row names a database binding this Worker doesn't
    // have: its writes throw, which is what an unreachable database looks like.
    const broken = await signUpAndConnect("Broken");
    await env.DB.prepare(`INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding") VALUES (?, 'dedicated', 'TENANT_DB_MISSING')`).bind(broken.orgId).run();
    const brokenMessage = { ...messages[0]!, envelope: { orgId: broken.orgId, userId: broken.userId, requestId: "r" } };

    const batch = createMessageBatch<unknown>(IMPORT_QUEUE, [
      { id: "good", timestamp: new Date(), attempts: 1, body: messages[0] },
      { id: "junk", timestamp: new Date(), attempts: 1, body: { hello: "world" } },
      { id: "broken", timestamp: new Date(), attempts: 3, body: brokenMessage },
    ]);
    const ctx = createExecutionContext();
    await handleQueue(batch, env);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["good", "junk"]);
    expect(result.retryMessages).toEqual([{ msgId: "broken" }]);
    expect(await importedOrders(admin.orgId, importId)).toBe(1);

    // The dead-letter queue goes to the same handler, which knows it by name.
    const dead = createMessageBatch<unknown>(IMPORT_DEAD_LETTER_QUEUE, [{ id: "dead", timestamp: new Date(), attempts: 1, body: messages[0] }]);
    await handleQueue(dead, env);
    expect((await getQueueResult(dead, createExecutionContext())).explicitAcks).toEqual(["dead"]);
  });
});

/** Runs `work` with this import's row outcomes hidden (moved aside, then put back). */
async function withRowsForgotten(orgId: string, importId: string, work: () => Promise<void>): Promise<void> {
  const saved = await asOwner<{ row_number: number; outcome: string; order_ref: string | null; reason: string | null }>(
    orgId,
    "SELECT row_number, outcome, order_ref, reason FROM import_rows WHERE org_id = $1 AND import_id = $2",
    [orgId, importId],
  );
  // The owner may delete (the connector can't): this is the test pretending a crash lost them.
  await asOwner(orgId, "DELETE FROM import_rows WHERE org_id = $1 AND import_id = $2", [orgId, importId]);
  await work();
  expect(await importRows(orgId, importId)).toBe(saved.length);
}
