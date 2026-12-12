// Library: a bar chart of one series (revenue). Projected bars (a forecast)
// are drawn hollow with a dashed outline, so they never pass for real sales.
// Every bar shows its value on hover or keyboard focus, and the same numbers
// are in a table for screen readers and exact figures.
import { useState } from "react";
import { formatMoney, formatShort } from "../shared/format.ts";
import type { ChartBar } from "../shared/types.ts";

export interface BarChartProps {
  title: string;
  currency: string;
  bars: ChartBar[];
  note?: string | null;
}

const W = 640;
const H = 220;
const PAD = { top: 12, right: 8, bottom: 40, left: 48 };

export function BarChart({ title, currency, bars, note }: BarChartProps) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...bars.map((b) => b.value));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = bars.length ? plotW / bars.length : plotW;
  const barW = Math.max(4, Math.min(40, slot - 4));
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const labelEvery = slot >= 56 ? 1 : Math.ceil(56 / slot);
  const shown = active !== null ? bars[active] : null;

  return (
    <section className="panel" aria-label={title}>
      <h3>{title}</h3>
      {bars.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <>
          <p className="sub" aria-live="polite" style={{ minHeight: "1.4em" }}>
            {shown ? `${shown.label}: ${currency} ${formatMoney(shown.value)}${shown.projected ? " (projected)" : ""}` : `Revenue (${currency}). Point at or tab to a bar.`}
          </p>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${title}: ${bars.length} bars. The table below has every value.`} style={{ display: "block", maxHeight: 260 }} onMouseLeave={() => setActive(null)}>
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(f * max)} y2={y(f * max)} stroke="var(--w-border)" strokeWidth={1} />
                <text x={PAD.left - 6} y={y(f * max) + 4} textAnchor="end" fontSize={11} fill="var(--w-text-soft)">{formatShort(f * max)}</text>
              </g>
            ))}
            {bars.map((b, i) => {
              const x = PAD.left + i * slot + (slot - barW) / 2;
              const top = y(b.value);
              const h = Math.max(0, PAD.top + plotH - top);
              return (
                <g key={`${b.label}-${i}`}>
                  <rect
                    x={x} y={top} width={barW} height={h} rx={3}
                    fill={b.projected ? "transparent" : "var(--w-series)"}
                    stroke="var(--w-series)" strokeWidth={b.projected ? 1.5 : 0} strokeDasharray={b.projected ? "4 3" : undefined}
                    opacity={active === null || active === i ? 1 : 0.55}
                  />
                  <rect
                    x={PAD.left + i * slot} y={PAD.top} width={slot} height={plotH} fill="transparent" tabIndex={0}
                    aria-label={`${b.label}: ${currency} ${formatMoney(b.value)}${b.projected ? ", projected" : ""}`}
                    onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}
                  />
                  {i % labelEvery === 0 && (
                    <text x={x + barW / 2} y={H - PAD.bottom + 16} textAnchor="middle" fontSize={11} fill="var(--w-text-soft)">
                      {b.label.length > 12 ? `${b.label.slice(0, 11)}…` : b.label}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          <details>
            <summary className="muted">Show as a table</summary>
            <table>
              <tbody>
                {bars.map((b, i) => (
                  <tr key={`${b.label}-${i}`}>
                    <td>{b.label}{b.projected ? " (projected)" : ""}</td>
                    <td className="num">{formatMoney(b.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
      {note && <p className="note">{note}</p>}
    </section>
  );
}
