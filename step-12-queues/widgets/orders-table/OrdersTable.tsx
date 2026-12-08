// The orders table: a pure view. It gets everything through props and never
// talks to the host itself (main.tsx does), so the tests can render it with
// sample results.
//
// Untrusted text (customer names come from the database, and anyone can type
// a customer's name) is rendered by React as TEXT, never as HTML: no widget
// sets raw HTML from data (test/widgets/views.test.tsx checks the sources).

import { formatCount, formatMoney } from "../shared/format.ts";
import type { OrderSummary } from "../shared/types.ts";

export interface OrdersTableProps {
  orders: OrderSummary[] | null;
  matching: { orders: number; revenue: number } | null;
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
  onLoadMore: () => void;
  onAskAbout: (orderRef: string) => void;
}

export function OrdersTable({ orders, matching, hasMore, loadingMore, error, onLoadMore, onAskAbout }: OrdersTableProps) {
  if (orders === null) {
    return (
      <div className="widget">
        <h2>Orders</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Loading orders…</p>}
      </div>
    );
  }
  return (
    <div className="widget">
      <h2>Orders</h2>
      <p className="sub">
        {matching
          ? `${formatCount(matching.orders)} order(s) match, worth ${formatMoney(matching.revenue)} in total. Showing ${orders.length}.`
          : `Showing ${orders.length} order(s).`}
      </p>
      {orders.length === 0 ? (
        <p className="muted">No orders match. Ask for wider dates or a shorter customer or product name.</p>
      ) : (
        <div className="scroll">
          <table>
            <caption className="muted" style={{ captionSide: "bottom", textAlign: "left", paddingTop: 6 }}>
              Newest first. Totals in your company's currency.
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.order_ref}>
                  <td>
                    <button type="button" className="link" onClick={() => onAskAbout(o.order_ref)} title={`Ask about ${o.order_ref}`}>
                      {o.order_ref}
                    </button>
                  </td>
                  <td className="num">{o.date}</td>
                  <td>{o.customer}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{formatMoney(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {hasMore && (
        <div className="actions">
          <button type="button" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more orders"}
          </button>
        </div>
      )}
    </div>
  );
}
