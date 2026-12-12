// Library: KPI cards. A row of big numbers, each with its change from the
// period before when there is one. The change is worked out here from two
// figures the server sent; the server already did the totalling.
import { formatCount, formatMoney } from "../shared/format.ts";
import type { KpiCard } from "../shared/types.ts";

export interface KpiCardsProps {
  title: string;
  currency: string;
  cards: KpiCard[];
}

/** "+12.5%" / "-3.0%" / "new" / null (nothing to compare). */
export function changeLabel(value: number, previous: number | null): string | null {
  if (previous === null) return null;
  if (previous === 0) return value === 0 ? "0%" : "new";
  const pct = ((value - previous) / Math.abs(previous)) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

export function KpiCards({ title, currency, cards }: KpiCardsProps) {
  return (
    <section className="panel" aria-label={title}>
      <h3>{title}</h3>
      <div className="kpis">
        {cards.map((c) => {
          const change = changeLabel(c.value, c.previous);
          const down = change?.startsWith("-");
          return (
            <div className="kpi" key={c.label}>
              <div className="kpi-label">{c.label}</div>
              <div className="kpi-value">
                {c.format === "money" ? `${currency} ${formatMoney(c.value)}` : formatCount(c.value)}
              </div>
              {change && (
                <div className={down ? "kpi-change down" : "kpi-change"}>
                  {change} vs period before
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
