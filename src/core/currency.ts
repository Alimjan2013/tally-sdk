/**
 * Your home currency: the one every total is counted in. Set once with `tell({ currency })` (an ISO 4217
 * code such as "SEK"); "EUR" until you do. A line in it counts as it is; a line in another currency counts
 * by what it cost you in your home currency (core/fx.ts, or the bank's own value).
 */
import type { Thing } from "./project";
import type { RawRow } from "./types";

export const DEFAULT_CURRENCY = "EUR";
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/** The home currency you told tally (a "setting" thing with key "currency"). */
export function homeCurrency(things: readonly Thing[]): string {
  const t = things.find((x) => x.type === "setting" && x.key === "currency" && !x.archived);
  return typeof t?.data.value === "string" && CURRENCY_CODE.test(t.data.value) ? t.data.value : DEFAULT_CURRENCY;
}

/** A bank line's value in your home currency: the bank's own value, else its amount when it is in your home currency, else not known yet. */
export const homeValue = (r: Pick<RawRow, "amount" | "currency" | "amountHome">, home: string): number | null =>
  r.amountHome ?? ((r.currency || home).toUpperCase() === home ? r.amount : null);

/** Roughly what one euro is in each currency, for `about` only: never to count money (core/fx.ts has the day's rate). */
const ONE_EURO: Record<string, number> = {
  AED: 4, ARS: 1000, AUD: 2, BRL: 6, CAD: 1.5, CLP: 1000, CNY: 8, COP: 5000, CZK: 25, DKK: 7.5, EGP: 50, HKD: 9, HUF: 400, IDR: 20_000, ILS: 4, INR: 100, ISK: 150, JPY: 150,
  KRW: 1500, KZT: 500, MXN: 20, MYR: 5, NGN: 1500, NOK: 10, NZD: 2, PHP: 60, PKR: 300, PLN: 4, RON: 5, RSD: 100, RUB: 100, SAR: 4, SEK: 10, THB: 40, TRY: 50, TWD: 35, UAH: 50, VND: 30_000, ZAR: 20,
};
/** An amount that is about this many euros, in your home currency: for "is it large enough to mention". A currency not listed is taken as near the euro. */
export const about = (euros: number, home: string): number => euros * (ONE_EURO[home] ?? 1);

/** "€1,234.50", "SEK 1,234.50", "−$3.20": an amount in the messages tally writes. */
export function formatMoney(n: number, currency: string = DEFAULT_CURRENCY, digits = 2): string {
  let s: string;
  try {
    s = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(n));
  } catch {
    s = `${Math.abs(n).toFixed(digits)} ${currency}`; // not a currency Intl knows
  }
  return `${n < 0 ? "−" : ""}${s}`;
}
