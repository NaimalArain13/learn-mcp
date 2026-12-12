// Library: picks the component for one dashboard panel. The server names the
// component; anything it doesn't know is skipped rather than guessed at, so
// only approved components ever reach the screen.
import type { DashboardPanel } from "../shared/types.ts";
import { BarChart } from "./BarChart.tsx";
import { DataTable } from "./DataTable.tsx";
import { KpiCards } from "./KpiCards.tsx";
import { StatusList } from "./StatusList.tsx";

export function Panel({ panel, currency }: { panel: DashboardPanel; currency: string }) {
  switch (panel.component) {
    case "kpi_cards":
      return <KpiCards title={panel.title} currency={currency} cards={panel.cards} />;
    case "bar_chart":
      return <BarChart title={panel.title} currency={currency} bars={panel.bars} note={panel.note} />;
    case "table":
      return <DataTable title={panel.title} columns={panel.columns} rows={panel.rows} note={panel.note} />;
    case "status_list":
      return <StatusList title={panel.title} items={panel.items} empty={panel.empty} />;
    default:
      return null;
  }
}
