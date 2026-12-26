/**
 * Net worth over time.
 *
 * Every day is worked out from the balance checks and bank rows as they are now, with the same balance math the
 * Accounts page uses: from the nearest balance check, add (or take back) the bank rows in between. Nothing is
 * saved per day: an answer given later (where a transfer went) or a bank line that comes in late changes the days
 * it belongs to, so the last point is always the Accounts page's total.
 */
import { addDays, r2 } from "./util";
import type { AccountDef } from "./accounts";
import { toBalanceAccounts, baseSnapshot, movements, type BalanceRow, type Snapshot } from "./balances";

export interface WorthPoint {
  date: string;
  total: number;
  /** "known" = every account had a balance check by that day; "estimated" = an account's first check came later, so its rows were taken back from it. */
  source: "known" | "estimated";
  /** What that day's bank rows moved (your share). A change of `total` beyond it came from a balance check, not a payment. */
  flow: number;
}

/**
 * One point per day from `from` to `to`: your share of every account that has a check, from the last check on or
 * before the day plus the rows after it, or before the first check, that check minus the rows in between.
 * Each row's movements are worked out once and summed with running totals, so a year of days
 * stays cheap.
 */
export function worthSeries(snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, from: string, to: string, defs: AccountDef[]): WorthPoint[] {
  const moves = new Map<string, { date: string; amount: number }[]>();
  for (const r of rows) for (const m of movements(r, defs, rates)) (moves.get(m.account) ?? moves.set(m.account, []).get(m.account)!).push({ date: r.date, amount: m.amount });
  const accounts = toBalanceAccounts(defs).map((a) => {
    const list = (moves.get(a.key) ?? []).sort((x, y) => x.date.localeCompare(y.date));
    const dates = list.map((x) => x.date);
    const cum: number[] = [];
    list.reduce((t, x, i) => (cum[i] = t + x.amount), 0);
    // Sum of movements dated on or before d.
    const upTo = (d: string) => {
      let lo = 0,
        hi = dates.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (dates[mid] <= d) lo = mid + 1;
        else hi = mid;
      }
      return lo ? cum[lo - 1] : 0;
    };
    const own = snaps.filter((x) => x.account === a.key);
    const rate = rates[a.currency];
    return { a, own, upTo, rate };
  });
  const out: WorthPoint[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const flow = r2(accounts.reduce((s, { a, own, upTo, rate }) => (own.length && rate ? s + ((upTo(d) - upTo(addDays(d, -1))) / rate) * a.share : s), 0));
    let known = true;
    let total = 0;
    for (const { a, own, upTo, rate } of accounts) {
      if (!own.length || !rate) continue;
      const base = baseSnapshot(own, a.key, d);
      let bal: number;
      if (base) bal = base.balance + upTo(d) - upTo(base.date);
      else {
        known = false;
        const earliest = own.reduce((m, x) => (x.date < m.date || (x.date === m.date && x.created > m.created) ? x : m), own[0]);
        bal = earliest.balance - (upTo(earliest.date) - upTo(d));
      }
      total += r2((r2(bal) / rate) * a.share);
    }
    out.push({ date: d, total: r2(total), source: known ? "known" : "estimated", flow });
  }
  return out;
}
