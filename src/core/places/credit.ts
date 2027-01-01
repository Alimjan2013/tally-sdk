/**
 * A bank whose card or loan you use is someone you owe: buying with it or borrowing from it raises that, paying it off
 * lowers it. What you owe is a balance like any other (an account of the kind "owed", below zero), which starts from
 * what the bank's app says. Here is which line changes what you owe to whom; ops/balances.ts keeps the balances.
 *
 * A shop's own credit (白条, 月付) isn't here: what it bought is on no bill, so paying it back is what counts as spent.
 */
import { CARD_FEES } from "../parsers/cmb-card";
import { REPAYMENT } from "../parsers/wallets";
import type { Snapshot } from "../balances";
import { namedOn } from "../names";
import { bankText, isMove, type Txn } from "../report";
import { toCents } from "../util";
import type { Loaded } from "../view";

/** The judged field that says which bank a repayment went to. */
export const LENDER = "lender";
/** `bank: null`: it paid off nothing, it is a transfer like any other. */
export type LenderSaid = { bank: string | null };

export interface CreditLine {
  id: string;
  date: string;
  /** In `currency`. Above 0: you owe more (bought, borrowed). Below 0: paid back. */
  cents: number;
  currency: string;
  /** Null: a repayment whose line doesn't say to which bank. */
  lender: string | null;
  /** Money of yours came or went too (a repayment, a loan). Buying with a card moves only what you owe. */
  moved: boolean;
  /** You said which bank. */
  said?: true;
  /** The line doesn't say which bank: `lender` is the likely one. */
  guess?: true;
}

const BANK = /([\p{Script=Han}]{2,6}?)银行/u;
/** One name for each: a bank's card and its cash loan are paid off together, as are 花呗 and the banks' credit inside it (信用购). */
const lenderIn = (s: string) => {
  const own = /花呗|信用购/.test(s) ? "花呗" : /借呗|微粒贷|分付/.exec(s)?.[0];
  if (own) return own;
  return /招行|招贷|掌上生活/.test(s) ? "招商银行" : BANK.test(s) ? `${BANK.exec(s)![1]}银行` : null;
};

/** The lines among your rows that change what you owe a bank. */
export function creditLines(l: Pick<Loaded, "core" | "people" | "current">, rows: Txn[], home: string): CreditLine[] {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const me = l.people.filter((p) => p.relation === "me");
  return rows.flatMap((t): CreditLine[] => {
    const d = facts.get(t.id)?.data;
    const amount = t.origAmount ?? t.amountHome;
    if (!d || !amount) return [];
    const [text, notes, type] = [d.bankText ?? bankText(t), d.bankNotes, d.bankType].map((x) => String(x ?? "")) as [string, string, string];
    const line = (lender: string | null, moved: boolean) => [{ id: t.id, date: t.date, cents: toCents(moved ? amount : -amount), currency: t.origCurrency ?? home, lender, moved, ...(lender ? {} : { guess: true as const }) }];
    const method = notes.split(" · ").at(-1)!;
    if (isMove(t)) {
      const said = l.current("fact", t.id, LENDER)?.value as LenderSaid | undefined;
      if (said) return said.bank ? line(said.bank, true).map((x) => ({ ...x, said: true as const })) : [];
      if (amount > 0) return /贷|借呗/.test(text + type) ? line(lenderIn(text) ?? lenderIn(type) ?? lenderIn(method), true).filter((x) => x.lender) : [];
      if (type === REPAYMENT || /还款/.test(text + type)) return line(lenderIn(text) ?? lenderIn(type) ?? (type === REPAYMENT || /信用卡/.test(type) ? lenderIn(method) : null), true);
      // Paying off another bank's card from this one, in your own name: the line says no more than that.
      return /无卡自助消费/.test(type) && namedOn(text, "", me).length ? line(null, true) : [];
    }
    if (type === CARD_FEES) return line(lenderIn(notes), false).filter((x) => x.lender);
    return /信用|花呗/.test(method) ? line(lenderIn(method.replace(/^蚂蚁宝藏信用卡(?:分期)?/, "")), false).filter((x) => x.lender) : [];
  });
}

/**
 * A repayment that doesn't name its bank goes to the one it most likely paid: one you follow, whose repayments never
 * name it either, where something for exactly this amount was bought shortly before, or else the one you owe most.
 * What you owe in all is right either way; a bank's own number is until you check it again, or say which it was.
 */
export function withLenders(lines: CreditLine[], owed: string[], snaps: Snapshot[]): CreditLine[] {
  const namesItself = new Set(lines.filter((x) => x.moved && x.cents < 0 && x.lender && !x.said).map((x) => x.lender));
  const open = owed.filter((b) => !namesItself.has(b));
  if (!open.length || !lines.some((x) => !x.lender)) return lines;
  const start = new Map(open.map((b) => [b, snaps.filter((s) => s.account === b).sort((a, c) => a.date.localeCompare(c.date) || a.created.localeCompare(c.created)).at(-1)]));
  const now = new Map(open.map((b) => [b, -toCents(start.get(b)?.balance ?? 0)]));
  const bought: CreditLine[] = [];
  const out = new Map<string, string>();
  // What was bought on a day comes before what was paid that day.
  for (const x of [...lines].sort((a, b) => a.date.localeCompare(b.date) || b.cents - a.cents)) {
    let bank = x.lender;
    if (!bank) {
      const same = bought.findIndex((b) => b.cents === -x.cents && b.currency === x.currency && daysApart(b.date, x.date) <= 62);
      if (same >= 0) bank = bought.splice(same, 1)[0]!.lender;
      else bank = [...now].sort((a, b) => b[1] - a[1]).find(([, c]) => c > 0)?.[0] ?? null;
      if (!bank) continue;
      out.set(x.id, bank);
    } else if (now.has(bank) && x.cents > 0) bought.push(x);
    // Before the last check its balance says what was owed, whatever came earlier.
    if (now.has(bank!) && x.date > (start.get(bank!)?.date ?? "")) now.set(bank!, now.get(bank!)! + x.cents);
  }
  return lines.map((x) => (out.has(x.id) ? { ...x, lender: out.get(x.id)! } : x));
}
const daysApart = (a: string, b: string) => Math.abs(Date.parse(b) - Date.parse(a)) / 86_400_000;
