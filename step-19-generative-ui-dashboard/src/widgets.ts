// The screens this server can show in the chat (step 09; the task status
// screen since step 14; the dashboard since step 19), as MCP Apps UI resources.
//
// Each widget is a React app in widgets/<name>/, bundled by
// `npm run build:widgets` (scripts/build-widgets.ts) into ONE self-contained
// HTML file: its JavaScript and CSS are inlined, so the sandboxed frame never
// has to fetch anything from another domain. The build writes all three into
// src/widgets.generated.ts as strings, which is how a Worker (with no file
// system) gets to serve them.
//
// The HTML is the same for every company: it holds no data. The data arrives
// later, in the tool result the host passes to the widget, and every tool the
// widget calls goes through /mcp with the user's own token, so the server
// resolves the company again on every call.

import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML, type WidgetName } from "./widgets.generated.js";

export const WIDGETS = {
  "orders-table": {
    uri: "ui://stockroom/orders-table.html",
    title: "Orders table",
    description: "An interactive table of the company's orders, newest first, with a button to load the next page.",
  },
  "sales-chart": {
    uri: "ui://stockroom/sales-chart.html",
    title: "Sales chart",
    description: "A bar chart of the company's revenue by month, product or customer, with a table view.",
  },
  "order-form": {
    uri: "ui://stockroom/order-form.html",
    title: "Order form",
    description: "A form to record a new order: pick a customer, products and quantities, then save it with create_order.",
  },
  // Step 14: generate_sales_report's screen.
  "task-status": {
    uri: "ui://stockroom/task-status.html",
    title: "Sales report task",
    description: "A sales report being built: real progress (orders read of the period's total), then the totals by month and the top products and customers.",
  },
  // Step 19: show_sales_dashboard's screen, composed from the widget
  // library (widgets/library/): KPI cards, bar charts, tables, status lists.
  "sales-dashboard": {
    uri: "ui://stockroom/sales-dashboard.html",
    title: "Sales dashboard",
    description: "A dashboard built for the user's question: the panels the model chose (KPI cards, revenue charts with an optional forecast, tables, the user's draft, imports and reports), with buttons to switch the period.",
  },
} as const satisfies Record<WidgetName, { uri: string; title: string; description: string }>;

/** The `_meta` a tool needs so the host shows this widget with its result. */
export function widgetMeta(name: WidgetName) {
  return { ui: { resourceUri: WIDGETS[name].uri } };
}

/** Registers every widget as a ui:// resource on this request's server. */
export function registerWidgets(server: McpServer): void {
  for (const [name, widget] of Object.entries(WIDGETS) as [WidgetName, (typeof WIDGETS)[WidgetName]][]) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      {
        description: widget.description,
        // No csp field: the widget declares no outside domain, so the host's
        // default (block everything) is exactly what we want. Its data comes
        // only from tool results, through the host.
        _meta: { ui: { prefersBorder: true } },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[name], _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }
}
