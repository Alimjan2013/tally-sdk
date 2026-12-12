/**
 * Net worth over time.
 *
 * Every day the bank-sync cron records your share of each balance account (net_worth_daily).
 * Days before that are rebuilt from the same balance math the Accounts page uses: from the
 * nearest balance check, add (or take back) the bank rows in between. Recorded days win.
 */
import { addDays } from "./util";
import { r2 } from "./util";
import type { AccountDef } from "./accounts";
import { toBalanceAccounts, baseSnapshot, movements, summarize, type BalanceKey, type BalanceRow, type BalanceSummary, type Snapshot } from "./balances";

export interface WorthPoint {
  date: string;
  total: number;
  /** "recorded" = saved by tally on that day; "rebuilt" = worked out later from balance checks and rows. */
  source: "recorded" | "rebuilt";
}

export interface RecordedDay {
  date: string;
  total: number;
}


/**
 * The balance of an account at the end of `date`. From the last check on or before it,
 * plus the rows after; before the first check, the first check minus the rows in between.
 */
export function balanceOn(snaps: Snapshot[], rows: BalanceRow[], account: BalanceKey, date: string, defs: AccountDef[]): number | null {
  const base = baseSnapshot(snaps, account, date);
  if (base) {
    let change = 0;
    for (const r of rows) {
      if (r.date <= base.date || r.date > date) continue;
      for (const m of movements(r, defs)) if (m.account === account) change += m.amount;
    }
    return r2(base.balance + change);
  }
  let first: Snapshot | null = null;
  for (const s of snaps) if (s.account === account && (!first || s.date < first.date || (s.date === first.date && s.created > first.created))) first = s;
  if (!first) return null;
  let change = 0;
  for (const r of rows) {
    if (r.date <= date || r.date > first.date) continue;
    for (const m of movements(r, defs)) if (m.account === account) change += m.amount;
  }
  return r2(first.balance - change);
}

/** Your share of every account at the end of `date`, in EUR (accounts with no check are left out). */
export function worthOn(snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, date: string, defs: AccountDef[]) {
  const accounts: Record<string, number> = {};
  const missing: string[] = [];
  let total = 0;
  for (const a of toBalanceAccounts(defs)) {
    const bal = balanceOn(snaps, rows, a.key, date, defs);
    const rate = a.currency === "EUR" ? 1 : rates[a.currency];
    if (bal == null || !rate) {
      missing.push(a.key);
      continue;
    }
    const mine = r2((bal / rate) * a.share);
    accounts[a.key] = mine;
    total += mine;
  }
  return { total: r2(total), accounts, missing };
}

/** What the cron saves for today (from the same summary the Accounts page shows). */
export function recordFromSummary(s: BalanceSummary) {
  return {
    date: s.asOf,
    total: s.netWorthEur,
    accounts: Object.fromEntries(s.accounts.filter((a) => a.mineEur != null).map((a) => [a.account, a.mineEur])),
    missing: s.missing,
  };
}

/**
 * One point per day from `from` to `to`. Recorded days are used as saved; the others are
 * rebuilt. Each row's movements are worked out once and summed with running totals, so a
 * year of days stays cheap (same result as worthOn for every day).
 */
export function worthSeries(snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, from: string, to: string, defs: AccountDef[], recorded: RecordedDay[] = []): WorthPoint[] {
  const saved = new Map(recorded.map((r) => [r.date, r.total]));
  const moves = new Map<string, { date: string; amount: number }[]>();
  for (const r of rows) for (const m of movements(r, defs)) (moves.get(m.account) ?? moves.set(m.account, []).get(m.account)!).push({ date: r.date, amount: m.amount });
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
    const rate = a.currency === "EUR" ? 1 : rates[a.currency];
    return { a, own, upTo, rate };
  });
  const out: WorthPoint[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const rec = saved.get(d);
    if (rec != null) {
      out.push({ date: d, total: r2(rec), source: "recorded" });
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
    out.push({ date: d, total: r2(total), source: "rebuilt" });
  }
  return out;
}

/** The last point of each month (and today's for the month in progress). */
export function monthEnds(points: WorthPoint[]) {
  const byMonth = new Map<string, WorthPoint>();
  for (const p of points) byMonth.set(p.date.slice(0, 7), p);
  return [...byMonth].map(([month, p]) => ({ month, date: p.date, value: p.total, source: p.source }));
}

/** Today's numbers through the same function as the Accounts page, so both agree. */
export const todayWorth = (snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, ratesDate: string | null, today: string, defs: AccountDef[]) =>
  summarize(snaps, rows, rates, ratesDate, today, defs).netWorthEur;
