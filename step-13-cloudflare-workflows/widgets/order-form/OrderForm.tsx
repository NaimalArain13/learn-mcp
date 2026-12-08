// The order form: a pure view with its own form state. Pressing Save calls
// onSubmit, which main.tsx turns into a create_order call through the host.
//
// The checks here are only for the user's convenience (a clear message before
// a round trip). The server checks everything again: the customer and
// products must belong to the caller's company, and create_order prices each
// line itself, so a changed price in the page can't change what is charged.

import { useId, useMemo, useState } from "react";
import { formatMoney } from "../shared/format.ts";
import type { CallOutcome, CreatedOrder, NewOrderInput, OrderFormOptions } from "../shared/types.ts";

export interface OrderFormProps {
  options: OrderFormOptions | null;
  error: string | null;
  /** Today, YYYY-MM-DD: the default and the latest allowed order date. */
  today: string;
  onSubmit: (input: NewOrderInput) => Promise<CallOutcome<CreatedOrder>>;
}

interface Line {
  key: number;
  product: string;
  quantity: number;
}

/** What is wrong with the form, in words, or null when it can be saved. */
export function formProblem(customer: string, lines: { product: string; quantity: number }[], date: string, today: string): string | null {
  if (!customer) return "Choose a customer.";
  const picked = lines.filter((l) => l.product);
  if (picked.length === 0) return "Add at least one product.";
  if (new Set(picked.map((l) => l.product.toLowerCase())).size !== picked.length) return "Each product may appear once. Add the quantities together instead.";
  if (picked.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 10_000)) return "Each quantity must be a whole number from 1 to 10,000.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "Choose an order date.";
  if (date > today) return `The order date can't be in the future (today is ${today}).`;
  return null;
}

export function OrderForm({ options, error, today, onSubmit }: OrderFormProps) {
  const id = useId();
  const [customer, setCustomer] = useState("");
  const [date, setDate] = useState(today);
  const [lines, setLines] = useState<Line[]>([{ key: 0, product: "", quantity: 1 }]);
  const [nextKey, setNextKey] = useState(1);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<CreatedOrder["order"] | null>(null);

  const prices = useMemo(() => new Map((options?.products ?? []).map((p) => [p.name, p.list_price])), [options]);
  const estimate = lines.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * (l.quantity || 0), 0);

  if (!options) {
    return (
      <div className="widget">
        <h2>New order</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Loading your customers and products…</p>}
      </div>
    );
  }

  if (saved) {
    return (
      <div className="widget">
        <h2>New order</h2>
        <p className="success" role="status">
          Saved {saved.order_ref} for {saved.customer}, dated {saved.date}.
        </p>
        <table>
          <tbody>
            {saved.lines.map((l) => (
              <tr key={l.product}>
                <td>{l.product}</td>
                <td className="num">
                  {l.quantity} × {formatMoney(l.unit_price)}
                </td>
                <td className="num">{formatMoney(l.line_total)}</td>
              </tr>
            ))}
            <tr>
              <th scope="row">Total</th>
              <td />
              <td className="num">
                <strong>{formatMoney(saved.total)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
        <div className="actions">
          <button
            type="button"
            onClick={() => {
              setSaved(null);
              setCustomer("");
              setLines([{ key: nextKey, product: "", quantity: 1 }]);
              setNextKey(nextKey + 1);
            }}
          >
            Enter another order
          </button>
        </div>
      </div>
    );
  }

  const update = (key: number, change: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...change } : l)));

  async function save() {
    const why = formProblem(customer, lines, date, today);
    if (why) return setProblem(why);
    setProblem(null);
    setSaving(true);
    const outcome = await onSubmit({
      customer,
      // Today is left out, so the server uses its own today: the user's
      // local date can be a day ahead of the server's (UTC) one.
      ...(date === today ? {} : { ordered_on: date }),
      items: lines.filter((l) => l.product).map((l) => ({ product: l.product, quantity: l.quantity })),
    });
    setSaving(false);
    if (outcome.ok) setSaved(outcome.data.order);
    else setProblem(outcome.message);
  }

  return (
    <form
      className="widget"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2>New order</h2>
      <p className="sub">Prices are today's list prices. Nothing is saved until you press Save order.</p>

      <label htmlFor={`${id}-customer`}>Customer</label>
      <select id={`${id}-customer`} value={customer} onChange={(e) => setCustomer(e.currentTarget.value)} required>
        <option value="">Choose a customer…</option>
        {options.customers.map((c) => (
          <option key={c.email} value={c.email}>
            {c.name} ({c.city})
          </option>
        ))}
      </select>
      {options.more_customers && <p className="sub">Only the first 100 customers are listed. For another, tell the assistant the exact name.</p>}

      <label htmlFor={`${id}-date`}>Order date</label>
      <input id={`${id}-date`} type="date" value={date} max={today} onChange={(e) => setDate(e.currentTarget.value)} required />

      <fieldset style={{ border: "none", padding: 0, margin: "8px 0 0" }}>
        <legend className="muted" style={{ fontSize: 13 }}>
          Products
        </legend>
        {lines.map((l, i) => (
          <div className="row" key={l.key} style={{ marginBottom: 6 }}>
            <select aria-label={`Product ${i + 1}`} value={l.product} onChange={(e) => update(l.key, { product: e.currentTarget.value })}>
              <option value="">Choose a product…</option>
              {options.products.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({formatMoney(p.list_price)})
                </option>
              ))}
            </select>
            <input
              aria-label={`Quantity ${i + 1}`}
              type="number"
              min={1}
              max={10000}
              step={1}
              value={l.quantity}
              style={{ width: 90 }}
              onChange={(e) => update(l.key, { quantity: Number(e.currentTarget.value) })}
            />
            {lines.length > 1 && (
              <button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                Remove
              </button>
            )}
          </div>
        ))}
        {lines.length < 20 && (
          <button
            type="button"
            onClick={() => {
              setLines((ls) => [...ls, { key: nextKey, product: "", quantity: 1 }]);
              setNextKey(nextKey + 1);
            }}
          >
            Add a product
          </button>
        )}
      </fieldset>

      <p className="sub" style={{ marginTop: 10 }}>
        Estimated total: <strong>{formatMoney(estimate)}</strong>
      </p>
      {(problem ?? error) && (
        <p className="error" role="alert">
          {problem ?? error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Saving…" : "Save order"}
        </button>
      </div>
    </form>
  );
}
