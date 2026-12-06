// Wires the order form to the host: the customers and products come from the
// open_order_form call the model made; Save calls create_order through the
// host (app.callServerTool), with the user's own token, so the server checks
// the company, the customer and every product again. After saving, the model
// is told quietly (updateModelContext) so it can answer questions about it.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { CreatedOrder, NewOrderInput, OrderFormOptions } from "../shared/types.ts";
import { OrderForm } from "./OrderForm.tsx";

/** Today in the user's own time zone, YYYY-MM-DD. */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function OrderFormWidget() {
  const { app, data, error, callTool } = useStockroomApp<OrderFormOptions>("Stockroom order form");

  async function submit(input: NewOrderInput) {
    const outcome = await callTool<CreatedOrder>("create_order", { ...input });
    if (outcome.ok) {
      const o = outcome.data.order;
      void app?.updateModelContext({
        content: [{ type: "text", text: `The user saved order ${o.order_ref} for ${o.customer} in the order form, total ${o.total.toFixed(2)}.` }],
      });
    }
    return outcome;
  }

  return <OrderForm options={data} error={error} today={localToday()} onSubmit={submit} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormWidget />
  </StrictMode>,
);
