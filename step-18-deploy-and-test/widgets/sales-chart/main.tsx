// Wires the sales chart to the host: the first summary comes from the
// get_sales_summary call the model made; the Month / Product / Customer
// buttons call get_sales_summary again from inside the widget, for the same
// period, and tell the model (silently) which view the user is looking at.

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { SalesSummary, SummaryBy } from "../shared/types.ts";
import { SalesChart } from "./SalesChart.tsx";

function SalesChartWidget() {
  const { app, data, error, callTool } = useStockroomApp<SalesSummary>("Stockroom sales chart");
  const [summary, setSummary] = useState<SalesSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  useEffect(() => {
    if (data) setSummary(data);
  }, [data]);

  async function changeBy(by: SummaryBy) {
    if (!summary) return;
    setLoading(true);
    const period: Record<string, string> = {};
    if (summary.period.from) period.from = summary.period.from;
    if (summary.period.to) period.to = summary.period.to;
    const outcome = await callTool<SalesSummary>("get_sales_summary", { by, ...period });
    setLoading(false);
    if (!outcome.ok) return setChangeError(outcome.message);
    setChangeError(null);
    setSummary(outcome.data);
    // No chat message, but the model knows what is on screen if asked next.
    void app?.updateModelContext({
      content: [{ type: "text", text: `The user switched the sales chart to revenue by ${by}${period.from || period.to ? ` for ${period.from ?? "the start"} to ${period.to ?? "now"}` : ""}.` }],
    });
  }

  return <SalesChart summary={summary} loading={loading} error={changeError ?? error} onChangeBy={changeBy} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChartWidget />
  </StrictMode>,
);
