// The sales chart: a pure view, like the orders table. One series (revenue),
// so one colour and no legend box: the title names it. Bars are thin with a
// 2px gap and a rounded top; every bar shows its value on hover or keyboard
// focus, and a table view holds the same numbers for screen readers and for
// anyone who wants the exact figures.
//
// The breakdown buttons call get_sales_summary again from inside the widget
// (main.tsx), with the same period.

import { useState } from "react";
import { formatCount, formatMoney, formatShort } from "../shared/format.ts";
import type { SalesSummary, SummaryBy } from "../shared/types.ts";

export const BY_LABELS: Record<SummaryBy, string> = { month: "Month", product: "Product", customer: "Customer" };

export interface SalesChartProps {
  summary: SalesSummary | null;
  loading: boolean;
  error: string | null;
  onChangeBy: (by: SummaryBy) => void;
}

export interface Bar {
  label: string;
  revenue: number;
  orders: number | null;
}

/** Turns the summary's rows into bars: label from the breakdown column, value = revenue. */
export function toBars(summary: SalesSummary): Bar[] {
  return summary.rows.map((r) => ({
    label: String(r[summary.by] ?? "(none)"),
    revenue: Number(r.revenue ?? 0),
    orders: r.orders === undefined || r.orders === null ? null : Number(r.orders),
  }));
}

// Chart geometry, in SVG units (the SVG scales to the widget's width).
const W = 640;
const H = 240;
const PAD = { top: 16, right: 12, bottom: 44, left: 52 };

export function SalesChart({ summary, loading, error, onChangeBy }: SalesChartProps) {
  const [active, setActive] = useState<number | null>(null);

  if (!summary) {
    return (
      <div className="widget">
        <h2>Revenue</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Loading the sales summary…</p>}
      </div>
    );
  }

  const bars = toBars(summary);
  const { currency, totals, by } = summary;
  const threshold = by === "month" && summary.sales_threshold > 0 ? summary.sales_threshold : null;
  const max = Math.max(1, threshold ?? 0, ...bars.map((b) => b.revenue));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = bars.length ? plotW / bars.length : plotW;
  const barW = Math.max(4, Math.min(36, slot - 2)); // 2px surface gap between bars
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const ticks = [0, 0.5, 1].map((f) => f * max);
  const period = summary.period.from || summary.period.to ? `${summary.period.from ?? "start"} to ${summary.period.to ?? "latest"}` : "all time";
  const shown = active !== null ? bars[active] : null;
  // Long names would collide under the bars: label every bar only when there is room.
  const labelEvery = slot >= 48 ? 1 : Math.ceil(48 / slot);

  return (
    <div className="widget">
      <h2>Revenue by {BY_LABELS[by].toLowerCase()} ({currency})</h2>
      <p className="sub">
        {formatCount(totals.orders)} order(s), {currency} {formatMoney(totals.revenue)} revenue, average order {currency}{" "}
        {formatMoney(totals.average_order_value)} · {period}
      </p>

      <div className="row" role="group" aria-label="Break revenue down by">
        {(Object.keys(BY_LABELS) as SummaryBy[]).map((b) => (
          <button key={b} type="button" aria-pressed={b === by} disabled={loading} onClick={() => b !== by && onChangeBy(b)}>
            {BY_LABELS[b]}
          </button>
        ))}
        {loading && <span className="muted">Loading…</span>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}

      {bars.length === 0 ? (
        <p className="muted">No sales in this period yet.</p>
      ) : (
        <>
          <p className="sub" aria-live="polite" style={{ minHeight: "1.4em", marginTop: 10 }}>
            {shown
              ? `${shown.label}: ${currency} ${formatMoney(shown.revenue)}${shown.orders !== null ? ` · ${formatCount(shown.orders)} order(s)` : ""}`
              : "Point at or tab to a bar to see its numbers."}
          </p>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            width="100%"
            role="img"
            aria-label={`Bar chart of revenue by ${by}, ${bars.length} bars, highest ${currency} ${formatMoney(Math.max(...bars.map((b) => b.revenue)))}. The table below has every value.`}
            style={{ display: "block", maxHeight: 300 }}
            onMouseLeave={() => setActive(null)}
          >
            {/* Recessive grid and axis labels */}
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--w-border)" strokeWidth={1} />
                <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--w-text-soft)">
                  {formatShort(t)}
                </text>
              </g>
            ))}
            {bars.map((b, i) => {
              const x = PAD.left + i * slot + (slot - barW) / 2;
              const top = y(b.revenue);
              const h = Math.max(0, PAD.top + plotH - top);
              const r = Math.min(4, barW / 2, h);
              // A bar with a 4px rounded top, square at the baseline.
              const d = `M${x},${top + h} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${top + h} Z`;
              return (
                <g key={`${b.label}-${i}`}>
                  <path d={d} fill="var(--w-series)" opacity={active === null || active === i ? 1 : 0.55} />
                  {/* A hit target as tall as the plot, bigger than the bar. */}
                  <rect
                    x={PAD.left + i * slot}
                    y={PAD.top}
                    width={slot}
                    height={plotH}
                    fill="transparent"
                    tabIndex={0}
                    aria-label={`${b.label}: ${currency} ${formatMoney(b.revenue)}`}
                    onMouseEnter={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onBlur={() => setActive(null)}
                  />
                  {i % labelEvery === 0 && (
                    <text x={x + barW / 2} y={H - PAD.bottom + 16} textAnchor="middle" fontSize={11} fill="var(--w-text-soft)">
                      {b.label.length > 12 ? `${b.label.slice(0, 11)}…` : b.label}
                    </text>
                  )}
                </g>
              );
            })}
            {threshold !== null && (
              <g>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(threshold)} y2={y(threshold)} stroke="var(--w-text-soft)" strokeWidth={1.5} strokeDasharray="5 4" />
                <text x={W - PAD.right} y={y(threshold) - 5} textAnchor="end" fontSize={11} fill="var(--w-text-soft)">
                  Your threshold {formatShort(threshold)}
                </text>
              </g>
            )}
          </svg>

          <details>
            <summary className="muted">Show as a table</summary>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{BY_LABELS[by]}</th>
                    <th scope="col" className="num">Orders</th>
                    <th scope="col" className="num">Revenue ({currency})</th>
                  </tr>
                </thead>
                <tbody>
                  {bars.map((b, i) => (
                    <tr key={`${b.label}-${i}`}>
                      <td>{b.label}</td>
                      <td className="num">{b.orders === null ? "" : formatCount(b.orders)}</td>
                      <td className="num">{formatMoney(b.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
