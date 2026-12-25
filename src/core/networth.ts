/**
 * Net worth over time.
 *
 * Every day the bank-sync cron records your share of each balance account (net_worth_daily).
 * Days before that are rebuilt from the same balance math the Accounts page uses: from the
 * nearest balance check, add (or take back) the bank rows in between. Recorded days win.
 */
import { addDays, r2 } from "./util";
import type { AccountDef } from "./accounts";
import { toBalanceAccounts, baseSnapshot, movements, type BalanceRow, type BalanceSummary, type Snapshot } from "./balances";

export interface WorthPoint {
  date: string;
  total: number;
  /** "recorded" = saved by tally on that day; "rebuilt" = worked out later from balance checks and rows. */
  source: "recorded" | "rebuilt";
  /** What that day's bank rows moved (your share). A change of `total` beyond it came from a balance check, not a payment. */
  flow: number;
}

export interface RecordedDay {
  date: string;
  total: number;
}

/** What the cron saves for today (from the same summary the Accounts page shows). */
export function recordFromSummary(s: BalanceSummary) {
  return {
    date: s.asOf,
    total: s.netWorthHome,
    accounts: Object.fromEntries(s.accounts.filter((a) => a.mineHome != null).map((a) => [a.account, a.mineHome])),
    missing: s.missing,
  };
}

/**
 * One point per day from `from` to `to`. Recorded days are used as saved; the others are
 * rebuilt: your share of every account that has a check, from the last check on or before the
 * day plus the rows after it, or before the first check, that check minus the rows in between.
 * Each row's movements are worked out once and summed with running totals, so a year of days
 * stays cheap.
 */
export function worthSeries(snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, from: string, to: string, defs: AccountDef[], recorded: RecordedDay[] = []): WorthPoint[] {
  const saved = new Map(recorded.map((r) => [r.date, r.total]));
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
    const rec = saved.get(d);
    if (rec != null) {
      out.push({ date: d, total: r2(rec), source: "recorded", flow });
      continue;
    }
    let total = 0;
    for (const { a, own, upTo, rate } of accounts) {
      if (!own.length || !rate) continue;
      const base = baseSnapshot(own, a.key, d);
      let bal: number;
      if (base) bal = base.balance + upTo(d) - upTo(base.date);
      else {
        const earliest = own.reduce((m, x) => (x.date < m.date || (x.date === m.date && x.created > m.created) ? x : m), own[0]);
        bal = earliest.balance - (upTo(earliest.date) - upTo(d));
      }
      total += r2((r2(bal) / rate) * a.share);
    }
    out.push({ date: d, total: r2(total), source: "rebuilt", flow });
  }
  return out;
}
