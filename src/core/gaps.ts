/**
 * How each balance compares with the one before it plus the lines since. A transfer between your own accounts is often
 * seen on one side first: the other bank books its side days later, or gives no lines at all. What the side tally has
 * says is counted here, once, in the account whose balance shows it. Worked out again each time and saved nowhere, so
 * when the other side's own line arrives it takes over.
 */
import type { AccountDef } from "./accounts";
import { movements, toBalanceAccounts, type BalanceKey, type BalanceRow, type Snapshot } from "./balances";
import { addDays, fromCents, r2, toCents } from "./util";

/** How far apart two banks may book the sides of one transfer (match.ts pairs them in the same days). */
const APART = 4;
/** How far the rate on the day of a move can be from today's. */
const RATE_DRIFT = 0.03;

/** A transfer of yours that the account's own lines don't show on that side of the balance, by what it did to the account. */
export interface KnownMove {
  date: string;
  /** Where tally saw it. */
  account: string;
  amount: number;
}

export interface Gap {
  snap: Snapshot;
  prev: Snapshot;
  /** Lines since `prev`. */
  rows: number;
  known: KnownMove[];
  /** The balance before, the lines since and `known`. */
  expected: number;
  /** What nothing explains. */
  gap: number;
  /** What the gap can be off by, from exchange rates. */
  off: number;
}

export const ordered = (snaps: Snapshot[]) => [...snaps].sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created));

/** What the lines did to an account after `from`, up to and with `to`. */
export type Between = (from: string, to: string) => { sum: number; n: number; off: number };

export function linesOf(rows: BalanceRow[], defs: AccountDef[], rates: Record<string, number>): (account: BalanceKey) => Between {
  const moves = new Map<BalanceKey, { date: string; amount: number; converted?: true }[]>();
  for (const r of rows)
    for (const m of movements(r, defs, rates)) {
      if (!moves.has(m.account)) moves.set(m.account, []);
      moves.get(m.account)!.push({ ...m, date: r.date });
    }
  return (account) => (from, to) => {
    let sum = 0;
    let n = 0;
    let off = 0;
    for (const m of moves.get(account) ?? []) if (m.date > from && m.date <= to) (sum += m.amount), n++, (off += m.converted ? Math.abs(m.amount) * RATE_DRIFT : 0);
    return { sum: r2(sum), n, off };
  };
}

/**
 * Every balance that has one before it, by its id. `real` says which gaps are worth explaining: a transfer goes to the
 * one it leaves the least of, and only where all of it fits.
 */
export function gapsOf(snaps: Snapshot[], rows: BalanceRow[], defs: AccountDef[], rates: Record<string, number>, real: (g: Gap) => boolean = (g) => Math.abs(g.gap) >= 1): Map<string, Gap> {
  const lines = linesOf(rows, defs, rates);
  const out = new Map<string, Gap>();
  for (const a of toBalanceAccounts(defs)) {
    const mine = ordered(snaps.filter((s) => s.account === a.key));
    const between = lines(a.key);
    mine.forEach((snap, i) => {
      const prev = mine[i - 1];
      if (!prev) return;
      const { sum, n, off } = between(prev.date, snap.date);
      const expected = r2(prev.balance + sum);
      out.set(snap.id, { snap, prev, rows: n, known: [], expected, gap: r2(snap.balance - expected), off });
    });
  }

  type Fit = { g: Gap; r: BalanceRow; cents: number };
  const fits: Fit[] = [];
  for (const g of out.values()) {
    if (!real(g)) continue;
    const { account, date } = g.snap;
    const currency = defs.find((d) => d.name === account)?.currency;
    for (const r of rows) {
      if (r.currency !== currency) continue;
      const cents = toCents(r.amount - (r.account === account && defs.find((d) => d.name === account)?.feeApart ? r.fee || 0 : 0));
      if (r.account !== account) {
        // Seen in another account only. Money that arrived there left here up to some days before.
        const last = r.amount > 0 ? addDays(date, APART) : date;
        if (r.open && (r.open === true || r.open === account) && r.date >= addDays(g.prev.date, -APART) && r.date <= last) fits.push({ g, r, cents: -cents });
      } else if (r.otherDay) {
        // Its own line, booked after the balance had it already.
        if (r.date > date && r.otherDay <= date) fits.push({ g, r, cents });
        if (r.date > g.prev.date && r.date <= date && r.otherDay <= g.prev.date) fits.push({ g, r, cents: -cents });
      }
    }
  }
  const left = ({ g, cents }: Fit) => Math.abs(toCents(g.gap)) - Math.abs(cents);
  const used = new Set<BalanceRow>();
  for (;;) {
    const best = fits
      .filter((f) => !(f.r.open && used.has(f.r)) && Math.sign(f.cents) === Math.sign(f.g.gap) && left(f) >= 0)
      .sort((a, b) => left(a) - left(b) || a.r.date.localeCompare(b.r.date))[0];
    if (!best) break;
    const { g, r, cents } = best;
    used.add(r);
    fits.splice(fits.indexOf(best), 1);
    g.known.push({ date: r.open ? r.date : r.otherDay!, account: r.account!, amount: fromCents(cents) });
    g.expected = r2(g.expected + fromCents(cents));
    g.gap = r2(g.gap - fromCents(cents));
  }
  return out;
}
