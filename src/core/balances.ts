/**
 * Account balances.
 *
 * Each balance account has snapshots (the balance_snapshots table): a date and the
 * real balance at the end of that day, typed in by hand (Manual) or read from a
 * statement's balance column on import (Statement). The current balance is the last
 * snapshot plus the ledger rows dated after it. When you calibrate, the gap between
 * what tally expected and the real number is saved with the snapshot.
 */
import { r2 } from "./util";
import { parseCsv } from "./csv";
import type { Kind } from "./types";

import { balanceAccounts, type AccountDef } from "./accounts";

/** Your accounts with a tracked balance. */
export const toBalanceAccounts = (defs: AccountDef[]) =>
  balanceAccounts(defs).map((a) => ({ key: a.name, currency: a.currency, share: a.share, source: a.source ?? "manual", hint: a.hint }));

export type BalanceKey = string;

export interface Snapshot {
  id: string;
  account: BalanceKey;
  /** YYYY-MM-DD: the balance at the end of this day. */
  date: string;
  balance: number;
  currency: string;
  source: "Manual" | "Statement";
  expected: number | null;
  gap: number | null;
  note: string;
  /** For ordering two snapshots on the same day. */
  created: string;
}

/** A ledger row with what balance math needs (original currency, fee, import id). */
export interface BalanceRow {
  date: string;
  account: string | null;
  name: string;
  /** Signed, in the original currency. */
  amount: number;
  currency: string;
  fee: number;
  importId: string;
  kind: Kind | null;
  /** Move only: where the money went (see isSaving in report.ts). */
  to?: string | null;
  notes: string;
  amountEur: number | null;
}

const num = (s: string) => Number(s.replace(/,/g, ""));

/** A Revolut statement row of another product than the main account (the parser notes it "Revolut <Product>"). */
const otherProduct = (notes: string) => /^Revolut (?!Current)/.test(notes);

/**
 * How one ledger row moves the balance accounts. A row can touch two accounts: its own account (when
 * that account's balance follows its rows) and the account a Move went to.
 */
export function movements(r: BalanceRow, accounts: AccountDef[]): { account: BalanceKey; amount: number }[] {
  const out: { account: BalanceKey; amount: number }[] = [];
  const own = accounts.find((a) => a.name === r.account);
  // Only rows in the account's own currency, never another product of the statement (a pocket, a fund),
  // and never a fee line split from a conversion (it is already inside the conversion's amount).
  if (own && own.ledger && own.balance && own.source !== "deposits" && !r.importId.endsWith("|fee")) {
    if ((r.currency || own.currency) === own.currency && !otherProduct(r.notes)) out.push({ account: own.name, amount: r.amount - (own.feeApart ? r.fee || 0 : 0) });
  }
  // A move to another account of yours whose balance is tracked: the other side (money taken back is
  // positive, so it subtracts). The row's `to` says which account; one without a balance of its own can
  // count toward another (`balanceAs`).
  if (out.length && r.kind === "Move" && r.to && r.to !== r.account) {
    const def = accounts.find((a) => a.name === r.to);
    const key = def?.balance ? def.name : (def?.balanceAs ?? null);
    if (key) out.push({ account: key, amount: -(r.amountEur ?? r.amount) });
  }
  return out;
}

/** Last snapshot on or before `date` (latest created wins on the same day). */
export function baseSnapshot(snaps: Snapshot[], account: BalanceKey, date = "9999-12-31"): Snapshot | null {
  let best: Snapshot | null = null;
  for (const s of snaps) {
    if (s.account !== account || s.date > date) continue;
    if (!best || s.date > best.date || (s.date === best.date && s.created > best.created)) best = s;
  }
  return best;
}

/** What tally expects the balance to be at the end of `date`, from the last snapshot and the rows after it. */
export function expectedAt(snaps: Snapshot[], rows: BalanceRow[], account: BalanceKey, date: string, defs: AccountDef[]) {
  const base = baseSnapshot(snaps, account, date);
  if (!base) return null;
  let change = 0;
  let count = 0;
  for (const r of rows) {
    if (r.date <= base.date || r.date > date) continue;
    for (const m of movements(r, defs)) if (m.account === account) {
      change += m.amount;
      count++;
    }
  }
  return { base, change: r2(change), count, expected: r2(base.balance + change) };
}

export interface AccountBalance {
  account: BalanceKey;
  currency: string;
  /** Part that is yours (0.5 for the joint account). */
  share: number;
  /** How it stays up to date: statement balance on import, deposits added, or by hand only. */
  source: "statement" | "deposits" | "manual";
  hint: string;
  /** Null until the account has its first snapshot. */
  balance: number | null;
  balanceEur: number | null;
  /** balanceEur × share. */
  mineEur: number | null;
  last: Snapshot | null;
  /** Ledger rows since the last snapshot and what they added. */
  since: { count: number; change: number };
  daysSinceSnapshot: number | null;
  history: Snapshot[];
}

export interface BalanceSummary {
  asOf: string;
  accounts: AccountBalance[];
  /** Sum of mineEur over accounts that have a balance. */
  netWorthEur: number;
  /** Accounts left out of the total because they have no snapshot or no exchange rate. */
  missing: string[];
  /** Units of each currency per 1 EUR. */
  rates: Record<string, number>;
  ratesDate: string | null;
}

const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export function summarize(snaps: Snapshot[], rows: BalanceRow[], rates: Record<string, number>, ratesDate: string | null, today: string, defs: AccountDef[]): BalanceSummary {
  const accounts: AccountBalance[] = toBalanceAccounts(defs).map((a) => {
    const now = expectedAt(snaps, rows, a.key, today, defs);
    const rate = a.currency === "EUR" ? 1 : rates[a.currency];
    const balanceEur = now && rate ? r2(now.expected / rate) : null;
    return {
      account: a.key,
      currency: a.currency,
      share: a.share,
      source: a.source,
      hint: a.hint,
      balance: now ? now.expected : null,
      balanceEur,
      mineEur: balanceEur === null ? null : r2(balanceEur * a.share),
      last: now?.base ?? null,
      since: { count: now?.count ?? 0, change: now?.change ?? 0 },
      daysSinceSnapshot: now ? days(now.base.date, today) : null,
      history: snaps
        .filter((s) => s.account === a.key)
        .sort((x, y) => y.date.localeCompare(x.date) || y.created.localeCompare(x.created))
        .slice(0, 8),
    };
  });
  return {
    asOf: today,
    accounts,
    netWorthEur: r2(accounts.reduce((s, a) => s + (a.mineEur ?? 0), 0)),
    missing: accounts.filter((a) => a.mineEur === null).map((a) => a.account),
    rates,
    ratesDate,
  };
}

// ---------- Input ----------

export interface CalibrateInput {
  account: BalanceKey;
  balance: number;
  date: string;
  note: string;
}

export function validateCalibrate(body: any, today: string, defs: AccountDef[]): CalibrateInput | string {
  if (body == null || typeof body !== "object") return "body must be a JSON object";
  const keys = toBalanceAccounts(defs).map((a) => a.key);
  if (!keys.includes(body.account)) return `account must be one of ${keys.join(", ")}`;
  if (typeof body.balance !== "number" || !Number.isFinite(body.balance) || Math.abs(body.balance) > 1e9) return "balance must be a number";
  const date = body.date ?? today;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return "date must be YYYY-MM-DD";
  if (date > today) return "date can't be in the future";
  const note = body.note ?? "";
  if (typeof note !== "string" || note.length > 500) return "note must be text (max 500 characters)";
  return { account: body.account, balance: r2(body.balance), date, note: note.trim() };
}

// ---------- Statement balances (read on import) ----------

export interface StatementBalance {
  account: BalanceKey;
  date: string;
  balance: number;
  currency: string;
}

/** "22-11-2026 20:28:02.492" -> "2026-11-22 20:28:02.492" */
const wiseTime = (s: string) => {
  const [d, t = ""] = s.split(" ");
  return `${d.split("-").reverse().join("-")} ${t}`;
};

/** The closing balance in a statement CSV, for banks whose export has a balance column. */
export function statementBalances(bank: string, csv: string): StatementBalance[] {
  const rows = parseCsv(csv);
  // The Balance column is the Current account only: Flexible Cash Funds are Revolut Savings.
  if (bank === "revolut" || bank === "revolut-joint") {
    let last: Record<string, string> | null = null;
    for (const r of rows) {
      if (r["State"] !== "COMPLETED" || r["Product"] !== "Current" || r["Currency"] !== "EUR" || r["Balance"] === "") continue;
      if (!last || r["Completed Date"] >= last["Completed Date"]) last = r;
    }
    if (!last || !Number.isFinite(Number(last["Balance"]))) return [];
    return [{ account: bank === "revolut" ? "Revolut" : "Revolut Joint", date: last["Completed Date"].slice(0, 10), balance: Number(last["Balance"]), currency: "EUR" }];
  }
  if (bank === "wise") {
    let last: Record<string, string> | null = null;
    for (const r of rows) {
      if (!r["Date Time"] || r["Running Balance"] === undefined || r["Running Balance"] === "") continue;
      if (!last || wiseTime(r["Date Time"]) >= wiseTime(last["Date Time"])) last = r;
    }
    if (!last) return [];
    if (last["Currency"] !== "EUR") return [];
    return [{ account: "Wise", date: wiseTime(last["Date Time"]).slice(0, 10), balance: num(last["Running Balance"]), currency: last["Currency"] }];
  }
  return [];
}

// ---------- Exchange rates ----------

/** ECB reference rates (units per 1 EUR) via frankfurter.dev, cached for a few hours at the edge. */
export async function fetchRates(f: typeof fetch = fetch): Promise<{ rates: Record<string, number>; date: string | null }> {
  try {
    const res = await f("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=CNY,USD,GBP,SEK", {
      cf: { cacheTtl: 6 * 3600, cacheEverything: true },
    } as RequestInit);
    if (!res.ok) throw new Error(String(res.status));
    const j: any = await res.json();
    return { rates: j.rates ?? {}, date: j.date ?? null };
  } catch (e) {
    console.error("exchange rates unavailable", e);
    return { rates: {}, date: null };
  }
}

/** Earliest snapshot date (rows after it are all that's needed), or null when there are none. */
export const oldestBase = (snaps: Snapshot[], before?: string) =>
  snaps.filter((s) => !before || s.date <= before).reduce<string | null>((m, s) => (!m || s.date < m ? s.date : m), null);

/** Snapshot to save for a calibration or a statement balance: expected and gap against what tally knew. */
export function makeSnapshot(
  snaps: Snapshot[],
  rows: BalanceRow[],
  input: { account: BalanceKey; date: string; balance: number; note: string },
  source: Snapshot["source"],
  defs: AccountDef[],
): Omit<Snapshot, "id" | "created"> {
  const exp = expectedAt(snaps, rows, input.account, input.date, defs);
  return {
    account: input.account,
    date: input.date,
    balance: input.balance,
    currency: defs.find((a) => a.name === input.account)?.currency ?? "EUR",
    source,
    expected: exp?.expected ?? null,
    gap: exp ? r2(input.balance - exp.expected) : null,
    note: input.note,
  };
}
