// The dashboard: a pure view. It draws the panels the model chose, each with
// its library component (widgets/library/), under one header with the period
// and buttons to switch it. It holds no data of its own and decides nothing:
// which panels, and the numbers in them, came from the server.
import { Panel } from "../library/Panel.tsx";
import type { PeriodPreset, SalesDashboard as Dashboard } from "../shared/types.ts";

export const PERIOD_LABELS: Record<PeriodPreset, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  year_to_date: "Year to date",
  last_year: "Last year",
  all_time: "All time",
};

export interface SalesDashboardProps {
  dashboard: Dashboard | null;
  loading: boolean;
  error: string | null;
  onChangePeriod: (preset: PeriodPreset) => void;
}

export function SalesDashboard({ dashboard, loading, error, onChangePeriod }: SalesDashboardProps) {
  if (!dashboard) {
    return (
      <div className="widget">
        <h2>Sales dashboard</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Building your dashboard…</p>}
      </div>
    );
  }
  return (
    <div className="widget">
      <h2>{dashboard.title}</h2>
      <p className="sub">
        {dashboard.period.label} · amounts in {dashboard.currency}
      </p>
      <div className="row" role="group" aria-label="Period">
        {(["this_month", "last_month", "this_quarter", "last_quarter", "year_to_date"] as PeriodPreset[]).map((p) => (
          <button key={p} type="button" aria-pressed={p === dashboard.preset} disabled={loading} onClick={() => p !== dashboard.preset && onChangePeriod(p)}>
            {PERIOD_LABELS[p]}
          </button>
        ))}
        {loading && <span className="muted">Loading…</span>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {dashboard.panels.map((panel) => (
        <Panel key={panel.panel} panel={panel} currency={dashboard.currency} />
      ))}
    </div>
  );
}
