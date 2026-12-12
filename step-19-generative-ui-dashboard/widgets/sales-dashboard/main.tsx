// Wires the dashboard to the host. The first dashboard is the result of the
// show_sales_dashboard call the model made. The period buttons call the same
// tool again from inside the widget, with the SAME panels and a new period
// (the call goes through the host to /mcp with the user's own token, so the
// server resolves the company again), then tell the model what is on screen
// now, so a follow-up such as "why did it drop?" is about what the user sees
// (book lesson 20.8).
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { PeriodPreset, SalesDashboard as Dashboard } from "../shared/types.ts";
import { PERIOD_LABELS, SalesDashboard } from "./SalesDashboard.tsx";

function SalesDashboardWidget() {
  const { app, data, error, callTool } = useStockroomApp<Dashboard>("Stockroom sales dashboard");
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  useEffect(() => {
    if (data) setDashboard(data);
  }, [data]);

  async function changePeriod(period: PeriodPreset) {
    if (!dashboard) return;
    setLoading(true);
    const panels = dashboard.panels.map((p) => p.panel);
    const outcome = await callTool<Dashboard>("show_sales_dashboard", { panels, period });
    setLoading(false);
    if (!outcome.ok) return setChangeError(outcome.message);
    setChangeError(null);
    setDashboard(outcome.data);
    // No chat message, but the model's next answer uses what is on screen.
    void app?.updateModelContext({
      content: [
        {
          type: "text",
          text: `The user switched the sales dashboard to ${PERIOD_LABELS[period].toLowerCase()} (${outcome.data.period.label}). It now shows: ${panels.join(", ")}.`,
        },
      ],
    });
  }

  return <SalesDashboard dashboard={dashboard} loading={loading} error={changeError ?? error} onChangePeriod={changePeriod} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesDashboardWidget />
  </StrictMode>,
);
