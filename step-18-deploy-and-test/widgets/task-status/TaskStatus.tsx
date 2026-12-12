// The TaskStatus screen (step 14): a pure view of one sales report task.
//
// While the report is being built it shows a progress bar of REAL work: the
// orders read so far out of the period's order count, counted when the run
// started (never a timer that fills on its own), with the step it is on.
// When it is ready it shows the totals, revenue by month and the top
// products and customers. Every other end (cancelled, failed, waiting for a
// confirmation) gets a plain sentence. main.tsx feeds it.

import { formatCount, formatMoney } from "../shared/format.ts";
import type { ReportStatus, SalesReport } from "../shared/types.ts";

/** States after which nothing changes any more (no more polling). */
export const FINAL_STATES = new Set(["ready", "published", "waiting_for_approval", "failed", "refused", "expired", "cancelled"]);

export interface TaskStatusProps {
  /** The latest status, or null while the first one loads. */
  status: ReportStatus | null;
  /** A size to confirm before anything starts (clients without Tasks). */
  confirm: { months: number; orders: number; period: { from: string; to: string } } | null;
  error: string | null;
}

/** 0 to 100, from real counts. Null when the total isn't known yet. */
export function percentDone(s: Pick<ReportStatus, "orders_read" | "orders_total" | "state">): number | null {
  if (s.state === "ready" || s.state === "published" || s.state === "waiting_for_approval") return 100;
  if (s.orders_total === null) return null;
  if (s.orders_total === 0) return 100;
  return Math.min(100, Math.floor((s.orders_read / s.orders_total) * 100));
}

const label = (p: { from: string; to: string }) => (p.from.endsWith("-01") && p.to.endsWith("-12") && p.from.slice(0, 4) === p.to.slice(0, 4) ? p.from.slice(0, 4) : `${p.from} to ${p.to}`);

function ReportView({ report }: { report: SalesReport }) {
  const max = Math.max(1, ...report.by_month.map((m) => m.revenue));
  return (
    <>
      <p className="row">
        <strong>{formatMoney(report.revenue)}</strong>
        <span className="muted">
          revenue, {formatCount(report.orders)} orders, {formatCount(report.units)} units
        </span>
      </p>
      <table aria-label="Revenue by month">
        <thead>
          <tr>
            <th>Month</th>
            <th className="num">Orders</th>
            <th className="num">Revenue</th>
            <th aria-hidden="true"></th>
          </tr>
        </thead>
        <tbody>
          {report.by_month.map((m) => (
            <tr key={m.month}>
              <td>{m.month}</td>
              <td className="num">{formatCount(m.orders)}</td>
              <td className="num">{formatMoney(m.revenue)}</td>
              <td aria-hidden="true" style={{ width: "40%" }}>
                <div className="bar" style={{ width: `${(m.revenue / max) * 100}%` }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ alignItems: "flex-start", marginTop: 10 }}>
        <TopList title="Top products" lines={report.top_products} />
        <TopList title="Top customers" lines={report.top_customers} />
      </div>
    </>
  );
}

function TopList({ title, lines }: { title: string; lines: SalesReport["top_products"] }) {
  return (
    <div style={{ flex: 1, minWidth: 180 }}>
      <h3 style={{ fontSize: 13, margin: "0 0 4px" }}>{title}</h3>
      {lines.length === 0 ? (
        <p className="muted">None in this period.</p>
      ) : (
        <ol style={{ margin: 0, paddingLeft: 18 }}>
          {lines.slice(0, 5).map((l) => (
            <li key={l.name}>
              {l.name} <span className="muted">{formatMoney(l.revenue)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function TaskStatus({ status, confirm, error }: TaskStatusProps) {
  if (confirm) {
    return (
      <div className="widget">
        <h2>Sales report, {label(confirm.period)}</h2>
        <p className="sub">
          Not started yet: {confirm.months} months, {formatCount(confirm.orders)} orders. Reply in the chat to confirm, and the report will start.
        </p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="widget">
        <h2>Sales report</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Starting the report…</p>}
      </div>
    );
  }
  const pct = percentDone(status);
  const done = FINAL_STATES.has(status.state);
  return (
    <div className="widget">
      <h2>Sales report, {label(status.period)}</h2>
      <p className="sub">{status.state.replaceAll("_", " ")}</p>
      {!done && (
        <>
          <div
            className="progress"
            role="progressbar"
            aria-label="Orders read"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
          >
            <div className="progress-fill" style={{ width: `${pct ?? 0}%` }} />
          </div>
          <p className="muted">
            {status.current_step}
            {status.orders_total !== null && ` · ${formatCount(status.orders_read)} of ${formatCount(status.orders_total)} orders (${pct}%)`}
          </p>
        </>
      )}
      {status.state === "waiting_for_confirmation" && <p>Waiting for you to confirm the size in the chat.</p>}
      {status.problem && (
        <p className={status.state === "cancelled" ? "muted" : "error"} role="status">
          {status.problem.reason} {status.problem.next}
        </p>
      )}
      {status.report && <ReportView report={status.report} />}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
