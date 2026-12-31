/** The net worth curve and the monthly report, worked out from the ledger as it is now. */
import { dayOf, daysBefore } from "../core/util";
import { fetchRates } from "../core/balances";
import { buildMonthlyReport, monthEnd, addMonths, type MonthlyReport } from "../core/monthly-report";
import { worthSeries } from "../core/networth";
import { summarizeSubscriptions } from "../core/subscriptions";
import type { LedgerStore } from "../sqlite/ledger";

/** Daily net worth from `from` to `to`: worked out from the balance checks and rows as they are now. */
export async function loadWorth(store: LedgerStore, from: string, to: string, f?: typeof fetch) {
  const [{ snaps, rows }, defs, know] = await Promise.all([store.balances.history(from), store.accounts.list(), store.know()]);
  const rates = await fetchRates(know.currency, defs, f);
  const points = worthSeries(snaps, rows, rates.rates, from, to, defs);
  return { points, knownFrom: points.find((p) => p.source === "known")?.date ?? null };
}

/** Net worth at the end of the month before and at the end of `month` (or today, while it runs). */
async function worthForMonth(store: LedgerStore, month: string, today: string, f?: typeof fetch) {
  const start = daysBefore(`${month}-01`, 1);
  const end = monthEnd(month) < today ? monthEnd(month) : today;
  const [{ snaps, rows }, defs, know] = await Promise.all([store.balances.history(start), store.accounts.list(), store.know()]);
  const rates = await fetchRates(know.currency, defs, f);
  if (!snaps.length) return null;
  // The same days as the net worth curve, so both explain the change the same way.
  const [first, ...days] = worthSeries(snaps, rows, rates.rates, start, end, defs);
  return { start: first!.total, end: days.at(-1)!.total, flow: days.reduce((s, p) => s + p.flow, 0) };
}

/** Works out the report for `month`. */
export async function makeMonthlyReport(store: LedgerStore, month: string, now = new Date(), f?: typeof fetch): Promise<MonthlyReport> {
  const know = await store.know();
  const today = dayOf(now, know.timeZone);
  const end = monthEnd(month) < today ? monthEnd(month) : today;
  // Rows from January or 4 months back, whichever is earlier, up to the month's end: money paid back finds the cost it was for.
  const jan = `${month.slice(0, 4)}-01-01`;
  const back = `${addMonths(month, -4)}-01`;
  const from = jan < back ? jan : back;
  // Subscriptions as they looked at the end of the month, so "stopped" and "next" fit the month.
  const [upToEnd, recurring, netWorth] = await Promise.all([
    store.rows.list({ to: end }),
    store.recurring.list(),
    worthForMonth(store, month, today, f).catch(() => null),
  ]);
  const rows = upToEnd.filter((r) => r.date >= from);
  const subs = summarizeSubscriptions(recurring, upToEnd, end, undefined, know.tags);
  return buildMonthlyReport({ month, rows, subscriptions: subs.items, netWorth, today, know });
}
