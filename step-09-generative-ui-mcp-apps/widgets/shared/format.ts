// Number and date formatting shared by the widgets. The browser's own locale
// decides separators, so a user in Lahore and one in London both read it
// naturally.

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export const formatMoney = (n: number) => money.format(n);
export const formatCount = (n: number) => whole.format(n);

/** A compact axis label: 1.2M, 45K, 900. */
export function formatShort(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}K`;
  return whole.format(n);
}
