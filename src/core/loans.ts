/**
 * A loan with set payments (for a study, a car): how much is repaid, how much is put by for the rest, and what to put
 * by each month to have every payment ready. It is a plan beside the books: it changes no balance, no spending and not
 * what you are worth. What is put by is the balance of accounts you name, all of it or up to an amount, so nobody
 * keeps it up by hand. In your home currency.
 */
import type { AccountBalance } from "./balances";
import type { Thing } from "./project";
import { fromCents, toCents } from "./util";

export interface Loan {
  name: string;
  /** Oldest first. `month` is "2026-12". */
  payments: { month: string; amount: number }[];
  /** In all so far. */
  repaid: number;
  /** Where money for it is. `upTo`: only this much of the account is for the loan; null: all of it. */
  savedIn: { account: string; upTo: number | null }[];
}

export interface LoanProgress extends Omit<Loan, "payments" | "savedIn"> {
  total: number;
  /** Put by for what is left, never more than that. */
  saved: number;
  /** Neither repaid nor put by. */
  open: number;
  /** Put by this much each month from now on, and every payment is ready in time. */
  monthly: number;
  /** Each payment, and how much of it is repaid or put by: the earliest is filled first. */
  payments: { month: string; amount: number; repaid: number; saved: number }[];
  /** `has`: what the account has for it now; less than `upTo` when it fell below that. Null: no balance known. */
  savedIn: { account: string; upTo: number | null; has: number | null }[];
}

export const LOANS = "loans";
export const loansOf = (things: Thing[]): Loan[] => things.find((t) => t.type === "setting" && t.key === LOANS && !t.archived)?.data.value ?? [];

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const number = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
const amount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e9;

/** The list of loans someone gives, in order, or what is wrong with it. */
export function validateLoans(list: unknown): Loan[] | string {
  if (!Array.isArray(list) || list.length > 20) return "loans must be a list of at most 20 loans";
  const out: Loan[] = [];
  for (const x of list) {
    const name = typeof x?.name === "string" ? x.name.trim() : "";
    if (!name || name.length > 60) return "name must be 1 to 60 characters";
    if (out.some((l) => l.name === name)) return `There is already a loan called "${name}".`;
    if (!Array.isArray(x.payments) || !x.payments.length || x.payments.length > 600) return "payments must be a list of { month, amount }";
    if (!x.payments.every((p: any) => MONTH.test(p?.month) && amount(p.amount) && toCents(p.amount) > 0)) return "each payment needs a month as YYYY-MM and an amount above 0";
    const payments = x.payments.map((p: any) => ({ month: p.month, amount: fromCents(toCents(p.amount)) })).sort((a: any, b: any) => a.month.localeCompare(b.month));
    const repaid = x.repaid ?? 0;
    if (!amount(repaid) || toCents(repaid) > sum(payments.map((p: any) => p.amount))) return "repaid must be between 0 and all payments together";
    const savedIn = x.savedIn ?? [];
    if (!Array.isArray(savedIn) || savedIn.some((s: any) => typeof s?.account !== "string" || !(s.upTo == null || amount(s.upTo)))) return "savedIn must be a list of { account, upTo }";
    if (new Set(savedIn.map((s: any) => s.account)).size < savedIn.length) return "each account can be in savedIn once";
    out.push({ name, payments, repaid: fromCents(toCents(repaid)), savedIn: savedIn.map((s: any) => ({ account: s.account, upTo: s.upTo ?? null })) });
  }
  return out;
}

const sum = (list: number[]) => list.reduce((s, n) => s + toCents(n), 0);

/** How far each loan is. Money in an account counts once: what one loan takes isn't there for the next. */
export function loanProgress(loans: Loan[], accounts: Pick<AccountBalance, "account" | "mineHome">[], today: string): LoanProgress[] {
  const free = new Map(accounts.flatMap((a) => (a.mineHome == null ? [] : [[a.account, Math.max(0, toCents(a.mineHome))] as const])));
  return loans.map((l) => {
    const total = sum(l.payments.map((p) => p.amount));
    const repaid = toCents(l.repaid);
    let need = total - repaid;
    let saved = 0;
    const savedIn = l.savedIn.map((s) => {
      const there = free.get(s.account);
      if (there === undefined) return { ...s, has: null };
      const has = s.upTo == null ? there : Math.min(there, toCents(s.upTo));
      const takes = Math.min(has, need);
      need -= takes;
      saved += takes;
      free.set(s.account, there - takes);
      return { ...s, has: fromCents(has) };
    });
    let [fromRepaid, fromSaved, due, monthly] = [repaid, saved, 0, 0];
    const payments = l.payments.map((p) => {
      const cents = toCents(p.amount);
      const r = Math.min(cents, fromRepaid);
      const s = Math.min(cents - r, fromSaved);
      fromRepaid -= r;
      fromSaved -= s;
      due += cents;
      // The month it is due in is no month to save in: nobody said on which day.
      monthly = Math.max(monthly, (due - repaid - saved) / Math.max(1, number(p.month) - number(today)));
      return { ...p, repaid: fromCents(r), saved: fromCents(s) };
    });
    return { name: l.name, total: fromCents(total), repaid: l.repaid, saved: fromCents(saved), open: fromCents(need), monthly: fromCents(Math.ceil(monthly)), payments, savedIn };
  });
}
