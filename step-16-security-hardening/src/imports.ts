// Bulk order imports (step 12): the CSV, the queue messages, and the SQL the
// queue consumer and get_import_status run.
//
// The flow:
// 1. bulk_import_orders (src/index.ts) parses the CSV with parseOrdersCsv(),
//    records the import with recordImport(), and puts the messages from
//    splitIntoMessages() on the order-imports queue. It answers at once with
//    the import id. Nothing is written to orders yet.
// 2. The Worker's queue() handler (src/import-consumer.ts) gets the messages
//    in batches, later. For each message it re-checks the person who started
//    the import, then importBatch() below writes the orders in ONE
//    transaction for that company, and records every row's outcome.
// 3. get_import_status reads importStatus() below.
//
// At-least-once delivery: a message can arrive twice. importBatch() is
// idempotent: rows that already have an outcome are skipped, and an order
// number already imported (orders.import_id + source_order_number, unique)
// is recorded, never inserted again. See migration 013.
//
// Every query filters on org_id = $1 (the company from the message's tenant
// envelope, which came from the verified token) and runs inside forTenant(),
// so row-level security checks the same thing a second time.

import { z } from "zod";
import type { Db } from "./db.js";
import { TenantEnvelopeSchema } from "./tenant.js";
import { FIND_CUSTOMER_SQL, LOCK_ORDER_NUMBERS_SQL, NEXT_ORDER_REF_SQL } from "./orders.js";

// ---------------------------------------------------------------------------
// Limits. The CSV travels as text inside the tool call, through the model's
// context, so it has to stay small (see NOTES.md: file uploads).

/** The CSV text, in characters. About 1,500 typical rows. */
export const MAX_CSV_CHARS = 100_000;
/** Data rows in one import (not counting the header). */
export const MAX_IMPORT_ROWS = 2_000;
/** Rows per queue message: one message is one database transaction. */
export const ROWS_PER_MESSAGE = 50;
/** An imported order has at most this many lines, like create_order. */
export const MAX_ORDER_LINES = 20;

/** The columns, in any order. unit_price may be left out (or empty). */
export const REQUIRED_COLUMNS = ["order_number", "ordered_on", "customer", "product", "quantity"] as const;
export const OPTIONAL_COLUMNS = ["unit_price"] as const;
const ALL_COLUMNS: readonly string[] = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];

// ---------------------------------------------------------------------------
// 1. Parsing the CSV (in the tool, before anything is queued)

/**
 * Splits CSV text into records of cells. Handles the usual spreadsheet export:
 * commas, quoted cells ("Lahore, Punjab"), doubled quotes inside quotes, and
 * \n or \r\n line ends (also inside a quoted cell). Returns null if a quote is
 * never closed.
 */
export function parseCsv(text: string): string[][] | null {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      quoted = true;
    } else if (ch === ",") {
      record.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(cell);
      records.push(record);
      record = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (quoted) return null;
  if (cell !== "" || record.length > 0) {
    record.push(cell);
    records.push(record);
  }
  // Blank lines (a lone empty cell) are not rows.
  return records.filter((r) => !(r.length === 1 && r[0]!.trim() === ""));
}

/** One CSV row as it travels in a queue message: its cells by column, as text. */
export const CsvRowSchema = z.object({
  /** The row's number in the file: the header is row 1. */
  row: z.number().int().min(2).max(MAX_IMPORT_ROWS + 1),
  order_number: z.string().max(200),
  ordered_on: z.string().max(200),
  customer: z.string().max(200),
  product: z.string().max(200),
  quantity: z.string().max(200),
  unit_price: z.string().max(200),
  /** A problem the tool already found (a wrong number of cells, say). */
  problem: z.string().max(300).nullable(),
});
export type CsvRow = z.infer<typeof CsvRowSchema>;

export type ParsedCsv = { ok: true; rows: CsvRow[]; orders: number } | { ok: false; message: string };

const cut = (text: string, max = 200) => (text.length > max ? text.slice(0, max) : text);

/**
 * Checks the size and the header, and turns each record into a CsvRow. Row
 * by row checks (is the date a date, does the customer exist) are the
 * consumer's job, so a bad row fails on its own and is reported, instead of
 * refusing the whole file.
 */
export function parseOrdersCsv(text: string): ParsedCsv {
  if (text.length > MAX_CSV_CHARS) {
    return {
      ok: false,
      message:
        `The CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en-US")} (about ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows). ` +
        "Split the file into smaller parts by date and import each part separately. Nothing was imported.",
    };
  }
  const records = parseCsv(text.replace(/^﻿/, ""));
  if (!records) return { ok: false, message: "The CSV has a quote (\") that is never closed. Fix that cell and try again. Nothing was imported." };
  if (records.length === 0) return { ok: false, message: "The CSV is empty. Send a header row and at least one order row. Nothing was imported." };

  const header = records[0]!.map((h) => h.trim().toLowerCase());
  const expected = `Expected columns: ${REQUIRED_COLUMNS.join(", ")} (and optionally unit_price), in any order.`;
  const unknown = header.filter((h) => !ALL_COLUMNS.includes(h));
  if (unknown.length > 0) {
    return { ok: false, message: `The header has column(s) this import doesn't know: ${unknown.map((u) => `"${cut(u, 40)}"`).join(", ")}. ${expected} Nothing was imported.` };
  }
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) return { ok: false, message: `The header is missing: ${missing.join(", ")}. ${expected} Nothing was imported.` };
  if (new Set(header).size !== header.length) return { ok: false, message: `A column appears twice in the header. ${expected} Nothing was imported.` };

  const data = records.slice(1);
  if (data.length === 0) return { ok: false, message: "The CSV has a header but no order rows. Nothing was imported." };
  if (data.length > MAX_IMPORT_ROWS) {
    return { ok: false, message: `The CSV has ${data.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split it into smaller files. Nothing was imported.` };
  }

  const at = (cells: string[], column: string) => {
    const i = header.indexOf(column);
    return i < 0 ? "" : cut((cells[i] ?? "").trim());
  };
  const rows: CsvRow[] = data.map((cells, i) => ({
    row: i + 2,
    order_number: at(cells, "order_number"),
    ordered_on: at(cells, "ordered_on"),
    customer: at(cells, "customer"),
    product: at(cells, "product"),
    quantity: at(cells, "quantity"),
    unit_price: at(cells, "unit_price"),
    problem: cells.length === header.length ? null : `Row ${i + 2} has ${cells.length} value(s), but the header has ${header.length} columns.`,
  }));

  // An order may have at most MAX_ORDER_LINES lines: say so on each of its rows.
  const linesPerOrder = new Map<string, number>();
  for (const r of rows) linesPerOrder.set(r.order_number, (linesPerOrder.get(r.order_number) ?? 0) + 1);
  for (const r of rows) {
    const lines = linesPerOrder.get(r.order_number)!;
    if (r.order_number !== "" && lines > MAX_ORDER_LINES && !r.problem) {
      r.problem = `Order ${r.order_number} has ${lines} rows; an order can have at most ${MAX_ORDER_LINES} lines.`;
    }
  }
  return { ok: true, rows, orders: linesPerOrder.size };
}

// ---------------------------------------------------------------------------
// 2. The queue messages

/**
 * One queue message: one batch of rows of one import. It carries the tenant
 * envelope (company, user, request) from the verified request that started
 * the import, never a role: the consumer reads the role again before it
 * writes. The company in the envelope is the ONLY company the consumer
 * uses; nothing in the CSV can name another.
 */
export const ImportMessageSchema = z.object({
  kind: z.literal("order-import"),
  envelope: TenantEnvelopeSchema,
  import_id: z.uuid(),
  /** This message's place among the import's messages, from 1. */
  batch: z.number().int().min(1).max(100),
  rows: z.array(CsvRowSchema).min(1).max(MAX_ORDER_LINES + ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessageSchema>;

/**
 * Packs the rows into batches of about ROWS_PER_MESSAGE, keeping every order's
 * rows together in one message, so one order is written (or not) in one
 * transaction. Rows without an order number each go wherever there is room.
 */
export function splitIntoBatches(rows: CsvRow[]): CsvRow[][] {
  const groups = new Map<string, CsvRow[]>();
  for (const r of rows) {
    const key = r.order_number === "" ? `\u0000row:${r.row}` : r.order_number;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const batches: CsvRow[][] = [];
  let current: CsvRow[] = [];
  for (const group of groups.values()) {
    // An order that is too big (more than 20 lines) is already marked failed
    // on every row, so it may be split across messages like loose rows.
    const pieces = group.length > MAX_ORDER_LINES ? group.map((r) => [r]) : [group];
    for (const piece of pieces) {
      if (current.length > 0 && current.length + piece.length > ROWS_PER_MESSAGE) {
        batches.push(current);
        current = [];
      }
      current.push(...piece);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// ---------------------------------------------------------------------------
// 3. Recording the import (in the tool, before the messages are sent)

export const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, started_by, request_id, total_rows, total_orders, message_count)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

/** Rows whose messages could not be put on the queue: failed, so the import still finishes. */
export const RECORD_FAILED_ROWS_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason)
  SELECT $1, $2, r, 'failed', $4
    FROM unnest($3::int[]) AS r
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

export async function recordImport(
  db: Db,
  orgId: string,
  input: { importId: string; userId: string; requestId: string; rows: number; orders: number; messages: number },
): Promise<void> {
  await db.query(INSERT_IMPORT_SQL, [orgId, input.importId, input.userId, input.requestId, input.rows, input.orders, input.messages]);
}

export async function recordFailedRows(db: Db, orgId: string, importId: string, rowNumbers: number[], reason: string): Promise<void> {
  if (rowNumbers.length === 0) return;
  await db.query(RECORD_FAILED_ROWS_SQL, [orgId, importId, rowNumbers, cut(reason, 300)]);
}

// ---------------------------------------------------------------------------
// 4. The consumer's writes (one message = one transaction)

/** The import, if it belongs to this company AND was started by this person. */
export const FIND_IMPORT_SQL = `
  SELECT refused_reason
    FROM imports
   WHERE org_id = $1 AND import_id = $2 AND started_by = $3`;

export const ROWS_WITH_OUTCOME_SQL = `
  SELECT row_number
    FROM import_rows
   WHERE org_id = $1 AND import_id = $2 AND row_number = ANY ($3::int[])`;

/** The order an earlier delivery of this message already made, if any. */
export const FIND_IMPORTED_ORDER_SQL = `
  SELECT order_ref
    FROM orders
   WHERE org_id = $1 AND import_id = $2 AND source_order_number = $3`;

export const FIND_IMPORT_PRODUCTS_SQL = `
  SELECT product_id::text AS product_id, name
    FROM products
   WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

export const INSERT_IMPORTED_ORDER_SQL = `
  INSERT INTO orders (org_id, order_ref, customer_id, ordered_on, import_id, source_order_number)
  VALUES ($1, $2, $3, $4, $5, $6)
  RETURNING order_id::text AS order_id`;

/** A price from the file where there is one, else today's list price. */
export const INSERT_IMPORTED_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, q.quantity, coalesce(q.unit_price, p.list_price)
    FROM unnest($3::bigint[], $4::int[], $5::numeric[]) AS q(product_id, quantity, unit_price)
    JOIN products p ON p.org_id = $1 AND p.product_id = q.product_id`;

export const RECORD_IMPORTED_ROWS_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_number, outcome, order_ref)
  SELECT $1, $2, r, 'imported', $4
    FROM unnest($3::int[]) AS r
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

/** Stops an import, once: the first reason is kept. */
export const REFUSE_IMPORT_SQL = `
  UPDATE imports
     SET refused_at = coalesce(refused_at, now()),
         refused_reason = coalesce(refused_reason, $4)
   WHERE org_id = $1 AND import_id = $2 AND started_by = $3
  RETURNING refused_reason`;

/** One row, checked. The fields are the CSV's text, so everything is checked here. */
const Quantity = z.string().regex(/^\d{1,5}$/).transform(Number).pipe(z.number().int().min(1).max(10_000));
const Price = z
  .string()
  .regex(/^\d{1,7}(\.\d{1,2})?$/)
  .transform(Number)
  .pipe(z.number().min(0).max(1_000_000));

function rowProblem(r: CsvRow, today: string): string | null {
  if (r.problem) return r.problem;
  if (r.order_number === "") return "order_number is empty. Give every row the order number it belongs to.";
  if (r.order_number.length > 50) return "order_number is longer than 50 characters.";
  if (!z.iso.date().safeParse(r.ordered_on).success) return `ordered_on "${cut(r.ordered_on, 30)}" is not a date written YYYY-MM-DD.`;
  if (r.ordered_on > today) return `ordered_on ${r.ordered_on} is in the future.`;
  if (r.ordered_on < "2000-01-01") return `ordered_on ${r.ordered_on} is before 2000-01-01.`;
  if (r.customer === "") return "customer is empty. Use the customer's exact email or exact name.";
  if (r.product === "") return "product is empty. Use the product's exact name.";
  if (!Quantity.safeParse(r.quantity).success) return `quantity "${cut(r.quantity, 20)}" must be a whole number from 1 to 10,000.`;
  if (r.unit_price !== "" && !Price.safeParse(r.unit_price).success) {
    return `unit_price "${cut(r.unit_price, 20)}" must be a number from 0 to 1,000,000 with at most 2 decimals, or empty for today's list price.`;
  }
  return null;
}

/** Problems with the order as a whole: its rows must agree, and name each product once. */
function orderProblem(rows: CsvRow[]): string | null {
  const first = rows[0]!;
  if (rows.some((r) => r.ordered_on !== first.ordered_on)) return `The rows of order ${first.order_number} have different ordered_on dates.`;
  if (rows.some((r) => r.customer.toLowerCase() !== first.customer.toLowerCase())) return `The rows of order ${first.order_number} have different customers.`;
  const products = rows.map((r) => r.product.toLowerCase());
  if (new Set(products).size !== products.length) return `Order ${first.order_number} names a product twice. Put each product on one row and add the quantities.`;
  return null;
}

/** Postgres refused the data itself (a check, a key): the row fails, the message doesn't retry. */
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("23"));
}

export type BatchOutcome =
  | { kind: "written"; imported: number; failed: number; skipped: number }
  | { kind: "stopped"; failed: number; reason: string }
  | { kind: "not_found" };

/**
 * Writes one message's rows for one company, inside forTenant's transaction.
 * Safe to run twice with the same message: see the top of this file.
 */
export async function importBatch(db: Db, orgId: string, message: ImportMessage, today: string): Promise<BatchOutcome> {
  const { import_id: importId, envelope } = message;
  const found = await db.query<{ refused_reason: string | null }>(FIND_IMPORT_SQL, [orgId, importId, envelope.userId]);
  const imp = found.rows[0];
  // Not this company's import, or not this person's: write nothing.
  if (!imp) return { kind: "not_found" };
  if (imp.refused_reason) {
    const reason = `Not imported: the import was stopped. ${imp.refused_reason}`;
    await recordFailedRows(db, orgId, importId, message.rows.map((r) => r.row), reason);
    return { kind: "stopped", failed: message.rows.length, reason: imp.refused_reason };
  }

  // Rows that already have an outcome came in an earlier delivery: skip them.
  const done = await db.query<{ row_number: number }>(ROWS_WITH_OUTCOME_SQL, [orgId, importId, message.rows.map((r) => r.row)]);
  const seen = new Set(done.rows.map((r) => r.row_number));
  const todo = message.rows.filter((r) => !seen.has(r.row));
  let imported = 0;
  let failed = 0;
  const fail = async (rows: CsvRow[], reason: (r: CsvRow) => string) => {
    for (const r of rows) await recordFailedRows(db, orgId, importId, [r.row], reason(r));
    failed += rows.length;
  };

  // Group the rows into orders. A row with no order number is an order of its own.
  const orders = new Map<string, CsvRow[]>();
  for (const r of todo) {
    const key = r.order_number === "" ? `\u0000row:${r.row}` : r.order_number;
    orders.set(key, [...(orders.get(key) ?? []), r]);
  }

  // The products of the whole message in one query.
  const productNames = [...new Set(todo.map((r) => r.product.toLowerCase()).filter((p) => p !== ""))];
  const products = await db.query<{ product_id: string; name: string }>(FIND_IMPORT_PRODUCTS_SQL, [orgId, productNames]);
  const productByName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p.product_id]));
  const customerCache = new Map<string, { id: string } | { problem: string }>();

  for (const rows of orders.values()) {
    const problems = new Map(rows.map((r) => [r.row, rowProblem(r, today)]));
    const firstBad = rows.find((r) => problems.get(r.row));
    if (firstBad) {
      await fail(rows, (r) => problems.get(r.row) ?? `Not imported because row ${firstBad.row} of the same order failed.`);
      continue;
    }
    const whole = orderProblem(rows);
    if (whole) {
      await fail(rows, () => whole);
      continue;
    }
    const first = rows[0]!;

    // An earlier delivery of this message already made this order: record it.
    const existing = await db.query<{ order_ref: string }>(FIND_IMPORTED_ORDER_SQL, [orgId, importId, first.order_number]);
    if (existing.rows[0]) {
      await db.query(RECORD_IMPORTED_ROWS_SQL, [orgId, importId, rows.map((r) => r.row), existing.rows[0].order_ref]);
      imported += rows.length;
      continue;
    }

    // The customer: exactly one in THIS company (the same words as
    // create_order whether it doesn't exist or is another company's).
    const key = first.customer.toLowerCase();
    if (!customerCache.has(key)) {
      const found = await db.query<{ customer_id: string }>(FIND_CUSTOMER_SQL, [orgId, first.customer]);
      customerCache.set(
        key,
        found.rows.length === 1
          ? { id: found.rows[0]!.customer_id }
          : { problem: found.rows.length === 0 ? `No customer "${first.customer}" in your company. Use the customer's exact email or exact name.` : `More than one customer is called "${first.customer}". Use the customer's email instead.` },
      );
    }
    const customer = customerCache.get(key)!;
    if ("problem" in customer) {
      await fail(rows, () => customer.problem);
      continue;
    }
    const unknown = rows.filter((r) => !productByName.has(r.product.toLowerCase()));
    if (unknown.length > 0) {
      await fail(rows, (r) =>
        productByName.has(r.product.toLowerCase())
          ? `Not imported because row ${unknown[0]!.row} of the same order names an unknown product.`
          : `No product called "${r.product}" in your company. Use the product's exact name.`,
      );
      continue;
    }

    // Write the order. A savepoint keeps a refused order (a key or check the
    // data broke) from undoing the orders before it in this message.
    await db.query("SAVEPOINT import_order");
    try {
      await db.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);
      const { rows: refRows } = await db.query<{ order_ref: string }>(NEXT_ORDER_REF_SQL, [orgId]);
      const orderRef = refRows[0]!.order_ref;
      const { rows: inserted } = await db.query<{ order_id: string }>(INSERT_IMPORTED_ORDER_SQL, [
        orgId, orderRef, customer.id, first.ordered_on, importId, first.order_number,
      ]);
      const lines = await db.query(INSERT_IMPORTED_ITEMS_SQL, [
        orgId,
        inserted[0]!.order_id,
        rows.map((r) => productByName.get(r.product.toLowerCase())!),
        rows.map((r) => Number(r.quantity)),
        rows.map((r) => (r.unit_price === "" ? null : r.unit_price)),
      ]);
      if (lines.rowCount !== rows.length) throw Object.assign(new Error("Not every line was saved."), { code: "23000" });
      await db.query(RECORD_IMPORTED_ROWS_SQL, [orgId, importId, rows.map((r) => r.row), orderRef]);
      await db.query("RELEASE SAVEPOINT import_order");
      imported += rows.length;
    } catch (error) {
      await db.query("ROLLBACK TO SAVEPOINT import_order");
      // Anything but bad data (the connection dropped, say) retries the message.
      if (!isDataError(error)) throw error;
      await fail(rows, () => `The database refused this order (code ${(error as { code: string }).code}). Check its values and import it again.`);
    }
  }
  return { kind: "written", imported, failed, skipped: message.rows.length - todo.length };
}

/**
 * Stops the import (the person who started it lost the right) and records
 * this message's rows as failed with the reason. Writes no orders.
 */
export async function refuseBatch(db: Db, orgId: string, message: ImportMessage, reason: string): Promise<BatchOutcome> {
  const { rows } = await db.query<{ refused_reason: string }>(REFUSE_IMPORT_SQL, [orgId, message.import_id, message.envelope.userId, cut(reason, 500)]);
  if (!rows[0]) return { kind: "not_found" };
  const kept = rows[0].refused_reason;
  await recordFailedRows(db, orgId, message.import_id, message.rows.map((r) => r.row), `Not imported: the import was stopped. ${kept}`);
  return { kind: "stopped", failed: message.rows.length, reason: kept };
}

/**
 * The dead-letter queue's consumer: this message failed every retry. Its
 * rows that have no outcome yet are recorded as failed, so the import still
 * finishes instead of waiting forever. Rows an earlier attempt did write
 * keep their outcome.
 */
export async function deadLetterBatch(db: Db, orgId: string, message: ImportMessage): Promise<BatchOutcome> {
  const found = await db.query(FIND_IMPORT_SQL, [orgId, message.import_id, message.envelope.userId]);
  if (found.rows.length === 0) return { kind: "not_found" };
  const reason = "Not imported: this batch of rows kept failing (for example the database was unreachable), so it was set aside. Import these rows again in a new file.";
  await recordFailedRows(db, orgId, message.import_id, message.rows.map((r) => r.row), reason);
  return { kind: "written", imported: 0, failed: message.rows.length, skipped: 0 };
}

// ---------------------------------------------------------------------------
// 5. get_import_status

export const FailedRowSchema = z.object({ row: z.number(), reason: z.string() });

export const ImportStatusSchema = z.object({
  import_id: z.string(),
  started_at: z.string(),
  state: z.enum(["queued", "running", "finished", "stopped"]),
  finished: z.boolean(),
  rows: z.object({ total: z.number(), imported: z.number(), failed: z.number(), waiting: z.number() }),
  orders_created: z.number(),
  stopped_reason: z.string().nullable(),
  /** Failures grouped by reason, most common first (at most 5 reasons). */
  failure_reasons: z.array(z.object({ reason: z.string(), rows: z.number(), example_rows: z.array(z.number()) })),
  /** The first failed rows, at most 10. */
  failed_rows: z.array(FailedRowSchema),
});
export type ImportStatus = z.infer<typeof ImportStatusSchema>;

/** The import, counted. Only the caller's own: started_by is the token's user. */
export const IMPORT_STATUS_SQL = `
  SELECT i.import_id::text AS import_id, to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         i.total_rows, i.refused_reason,
         count(r.row_number) FILTER (WHERE r.outcome = 'imported')::int AS imported,
         count(r.row_number) FILTER (WHERE r.outcome = 'failed')::int AS failed,
         count(DISTINCT r.order_ref)::int AS orders_created
    FROM imports i
    LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
   WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
   GROUP BY i.import_id, i.created_at, i.total_rows, i.refused_reason
   ORDER BY i.created_at DESC
   LIMIT $4`;

export const IMPORT_FAILURE_REASONS_SQL = `
  SELECT reason, count(*)::int AS rows, (array_agg(row_number ORDER BY row_number))[1:5] AS example_rows
    FROM import_rows
   WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
   GROUP BY reason
   ORDER BY count(*) DESC, min(row_number)
   LIMIT 5`;

export const IMPORT_FAILED_ROWS_SQL = `
  SELECT row_number AS row, reason
    FROM import_rows
   WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
   ORDER BY row_number
   LIMIT 10`;

/**
 * The status of one import (importId) or of the caller's latest imports
 * (importId null, at most `limit`). Failures come only for one import.
 */
export async function importStatus(db: Db, orgId: string, userId: string, importId: string | null, limit: number): Promise<ImportStatus[]> {
  const { rows } = await db.query<{
    import_id: string; started_at: string; total_rows: number; refused_reason: string | null; imported: number; failed: number; orders_created: number;
  }>(IMPORT_STATUS_SQL, [orgId, userId, importId, limit]);
  const out: ImportStatus[] = [];
  for (const r of rows) {
    const accounted = r.imported + r.failed;
    const finished = accounted >= r.total_rows;
    const state: ImportStatus["state"] = r.refused_reason ? "stopped" : finished ? "finished" : accounted === 0 ? "queued" : "running";
    let failure_reasons: ImportStatus["failure_reasons"] = [];
    let failed_rows: ImportStatus["failed_rows"] = [];
    if (importId && r.failed > 0) {
      failure_reasons = (await db.query(IMPORT_FAILURE_REASONS_SQL, [orgId, r.import_id])).rows;
      failed_rows = (await db.query(IMPORT_FAILED_ROWS_SQL, [orgId, r.import_id])).rows;
    }
    out.push({
      import_id: r.import_id,
      started_at: r.started_at,
      state,
      finished,
      rows: { total: r.total_rows, imported: r.imported, failed: r.failed, waiting: Math.max(0, r.total_rows - accounted) },
      orders_created: r.orders_created,
      stopped_reason: r.refused_reason,
      failure_reasons,
      failed_rows,
    });
  }
  return out;
}
