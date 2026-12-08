// Wires the orders table to the host: the first page comes from the
// list_orders call the model made; "Load more" calls list_orders again from
// inside the widget, with the same filters and the next cursor; clicking an
// order reference asks the model about it in the chat.

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { OrderSummary, OrdersPage } from "../shared/types.ts";
import { OrdersTable } from "./OrdersTable.tsx";

function OrdersTableWidget() {
  const { app, data, input, error, callTool } = useStockroomApp<OrdersPage>("Stockroom orders table");
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new result from the model replaces the table.
  useEffect(() => {
    if (!data) return;
    setOrders(data.orders);
    setCursor(data.next_cursor);
    setMoreError(null);
  }, [data]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    // The model's own filters, plus the cursor. No company id: the server
    // takes the company from the user's token on this call too.
    const { cursor: _old, ...filters } = input ?? {};
    const outcome = await callTool<OrdersPage>("list_orders", { ...filters, cursor });
    setLoadingMore(false);
    if (!outcome.ok) return setMoreError(outcome.message);
    setOrders((prev) => [...(prev ?? []), ...outcome.data.orders]);
    setCursor(outcome.data.next_cursor);
    setMoreError(null);
  }

  function askAbout(orderRef: string) {
    // A visible user message, so the model answers with get_order.
    void app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show me the lines of order ${orderRef}.` }] });
  }

  return (
    <OrdersTable
      orders={orders}
      matching={data?.matching ?? null}
      hasMore={cursor !== null}
      loadingMore={loadingMore}
      error={moreError ?? error}
      onLoadMore={loadMore}
      onAskAbout={askAbout}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTableWidget />
  </StrictMode>,
);
