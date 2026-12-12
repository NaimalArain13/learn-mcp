// A tiny test host for the widgets (book: MCP Apps field guide F1, testing a
// page). It does what Claude or ChatGPT do, with sample data and no server:
// loads the built widget HTML into a sandboxed iframe, talks to it with the
// standard AppBridge from @modelcontextprotocol/ext-apps, sends the tool's
// input and result, answers the widget's own tool calls, and logs every
// message and context update the widget sends.
//
//   npm run preview:widgets     then open the address it prints
//
// ?widget=orders-table | sales-chart | order-form | task-status | sales-dashboard, &theme=dark for dark mode.

import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { WIDGET_HTML, type WidgetName } from "../../src/widgets.generated.ts";
import { FORM_OPTIONS, ORDERS_PAGE_1, ORDERS_PAGE_2, REPORT_PERIOD, created, dashboardSample, reportStatus, summary } from "./samples.ts";
import type { PeriodPreset, SummaryBy } from "../shared/types.ts";

const params = new URLSearchParams(location.search);
const widget = (params.get("widget") ?? "orders-table") as WidgetName;
let theme: "light" | "dark" = params.get("theme") === "dark" ? "dark" : "light";
document.body.classList.toggle("dark", theme === "dark");

const log = (line: string) => {
  document.getElementById("log")!.textContent += `${new Date().toLocaleTimeString()}  ${line}\n`;
  console.log(line);
};

// What the model "called", and what the server "returned".
const FIRST_CALL: Record<WidgetName, { name: string; args: Record<string, unknown>; result: unknown; text: string }> = {
  "orders-table": { name: "list_orders", args: { from: "2026-11-01", limit: 3 }, result: ORDERS_PAGE_1, text: "5 order(s) match." },
  "sales-chart": { name: "get_sales_summary", args: { by: "month", from: "2026-01-01", to: "2026-11-30" }, result: summary("month"), text: "112 order(s)." },
  "order-form": { name: "open_order_form", args: {}, result: FORM_OPTIONS, text: "The order form is ready." },
  "task-status": {
    name: "generate_sales_report",
    args: { from_month: REPORT_PERIOD.from, to_month: REPORT_PERIOD.to },
    result: { started: true, report_id: "6b1f2c4e-0000-4000-8000-000000000001", state: "building", period: REPORT_PERIOD },
    text: "Report started.",
  },
  "sales-dashboard": {
    name: "show_sales_dashboard",
    args: { panels: ["kpis", "forecast", "recent_orders", "imports"], period: "last_quarter" },
    result: dashboardSample(),
    text: "Sales dashboard (Q3 2026).",
  },
};
let statusCalls = 0;

const iframe = document.getElementById("app") as HTMLIFrameElement;
iframe.style.height = "200px";

const bridge = new AppBridge(
  null,
  { name: "Stockroom test host", version: "1.0.0" },
  { serverTools: {}, openLinks: {}, updateModelContext: { text: {} }, message: { text: {} } },
  { hostContext: { theme, displayMode: "inline", availableDisplayModes: ["inline"] } },
);

bridge.onsizechange = ({ height }) => {
  if (height) iframe.style.height = `${height}px`;
};

// The widget's own tool calls (callServerTool), answered with sample data.
bridge.oncalltool = async ({ name, arguments: args = {} }) => {
  log(`widget called ${name} ${JSON.stringify(args)}`);
  const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: "ok" }], structuredContent: data as Record<string, unknown> });
  if (name === "list_orders") return ok(ORDERS_PAGE_2);
  if (name === "get_sales_summary") return ok(summary((args.by as SummaryBy) ?? "month"));
  if (name === "show_sales_dashboard") return ok(dashboardSample((args.period as PeriodPreset) ?? "last_quarter"));
  if (name === "get_report_status") return ok({ reports: [reportStatus(++statusCalls)] });
  if (name === "create_order") {
    const items = args.items as { product: string; quantity: number }[];
    if (items.some((i) => i.quantity > 500)) {
      return { isError: true, content: [{ type: "text" as const, text: "Sample refusal: that is more than the warehouse holds." }] };
    }
    return ok(created(args as { customer: string; items: { product: string; quantity: number }[] }));
  }
  return { isError: true, content: [{ type: "text" as const, text: `The test host has no sample for ${name}.` }] };
};
bridge.onmessage = async (msg) => {
  log(`widget sent a chat message: ${JSON.stringify(msg.content)}`);
  return {};
};
bridge.onupdatemodelcontext = async (ctx) => {
  log(`widget updated the model's context: ${JSON.stringify(ctx.content)}`);
  return {};
};
bridge.oninitialized = () => {
  const first = FIRST_CALL[widget];
  log(`widget connected; sending ${first.name}'s input and result`);
  void bridge.sendToolInput({ arguments: first.args });
  void bridge.sendToolResult({ content: [{ type: "text", text: first.text }], structuredContent: first.result as Record<string, unknown> });
};

document.getElementById("theme")!.addEventListener("click", (e) => {
  e.preventDefault();
  theme = theme === "dark" ? "light" : "dark";
  document.body.classList.toggle("dark", theme === "dark");
  bridge.setHostContext({ theme });
});
document.getElementById("error")!.addEventListener("click", (e) => {
  e.preventDefault();
  void bridge.sendToolResult({ isError: true, content: [{ type: "text", text: "The sales database didn't answer just now. Wait a few seconds and try again." }] });
});

// Listen first, then load the widget, so its first message isn't missed.
await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
iframe.srcdoc = WIDGET_HTML[widget];
