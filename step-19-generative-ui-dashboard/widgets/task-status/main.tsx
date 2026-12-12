// Wires the TaskStatus screen to the host (step 14).
//
// It opens with one of three results:
// - a finished task's result (a Tasks client: the host shows it once the
//   task is completed): the report is already in it, nothing to fetch;
// - generate_sales_report's fallback result (a client without Tasks): a
//   report_id, so the widget asks get_report_status every 2 seconds, through
//   the host, with the user's own token, until the report reaches a final
//   state. Each answer is real progress (orders read of the period's total);
// - a size to confirm first: shown as is, nothing started.

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { ReportStatus, ReportTaskResult } from "../shared/types.ts";
import { FINAL_STATES, TaskStatus } from "./TaskStatus.tsx";

const POLL_MS = 2_000;

function TaskStatusWidget() {
  const { data, error, callTool } = useStockroomApp<ReportTaskResult>("Stockroom sales report");
  const [status, setStatus] = useState<ReportStatus | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  useEffect(() => {
    if (!data?.report_id) return;
    if (data.report) {
      // A finished task's result: show it as a ready report.
      setStatus({
        report_id: data.report_id,
        kind: "task",
        period: data.period,
        orders_total: data.report.orders,
        year: data.report.year,
        state: "ready",
        current_step: "finished",
        pages_read: 0,
        orders_read: data.report.orders,
        problem: null,
        report: data.report,
      });
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const outcome = await callTool<{ reports: ReportStatus[] }>("get_report_status", { report_id: data.report_id });
      if (stopped) return;
      if (!outcome.ok) setPollError(outcome.message);
      else {
        setPollError(null);
        const latest = outcome.data.reports[0] ?? null;
        setStatus(latest);
        if (latest && FINAL_STATES.has(latest.state)) return; // done: stop asking
      }
      timer = setTimeout(poll, POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [data, callTool]);

  const confirm = data && data.started === false && data.months !== undefined && data.orders !== undefined ? { months: data.months, orders: data.orders, period: data.period } : null;
  return <TaskStatus status={status} confirm={confirm} error={pollError ?? error} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatusWidget />
  </StrictMode>,
);
