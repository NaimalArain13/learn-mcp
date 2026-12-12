// Library: a table. Columns come from the server with a format each, so one
// component draws categories, orders and the draft alike. Cells are always
// rendered as React text, never as HTML: a customer or product name is the
// company's data and may hold anything, even "<script>" (book lesson 20.7).
import { formatCount, formatMoney } from "../shared/format.ts";
import type { CellValue, TableColumn } from "../shared/types.ts";

export interface DataTableProps {
  title: string;
  columns: TableColumn[];
  rows: Record<string, CellValue>[];
  note?: string | null;
}

export function formatCell(value: CellValue | undefined, format: TableColumn["format"]): string {
  if (value === null || value === undefined) return "";
  if (format === "money") return formatMoney(Number(value));
  if (format === "count") return formatCount(Number(value));
  return String(value);
}

export function DataTable({ title, columns, rows, note }: DataTableProps) {
  return (
    <section className="panel" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted">Nothing to show for this period.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} scope="col" className={c.format === "text" ? undefined : "num"}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {columns.map((c) => (
                    <td key={c.key} className={c.format === "text" ? undefined : "num"}>{formatCell(r[c.key], c.format)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {note && <p className="note">{note}</p>}
    </section>
  );
}
