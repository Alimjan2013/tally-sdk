/**
 * A card or a shop's credit is someone you owe: buying with it raises that, paying it off lowers it, and neither
 * needs the card's own bill when the wallet you paid from names the card. You can't pay back more than you owed, so
 * whatever you paid beyond that bought something no bill shows: it is spent, without its details, the day you paid.
 */
import { CARD_PURCHASE, CARD_PLAN } from "../parsers/cmb-card";
import { REPAYMENT } from "../parsers/wallets";
import { toCents } from "../util";
import { isMove, type Txn } from "../report";
import type { Loaded } from "../view";

/** What you said you owed a card when you started: its repayments count against that first. */
export interface Owed {
  cents: number;
  /** The day it was so. */
  from: string;
}

export interface CreditLine {
  id: string;
  date: string;
  /** In the card's currency. Above 0: owed more (a purchase). Below 0: paid back. */
  cents: number;
  lender: string;
  /** From the card's own bill, so nothing bought with it is unseen. */
  billed: boolean;
}

/** How much of each repayment paid for something no bill shows, by line id (> 0, in the card's currency). `owed`: by lender. */
export function unseen(lines: CreditLine[], owed: Map<string, Owed>): Map<string, number> {
  const out = new Map<string, number>();
  for (const lender of new Set(lines.map((l) => l.lender))) {
    const list = lines.filter((l) => l.lender === lender);
    // Until you have said what you owed it, a repayment may well be for something older: that is a question, not spending.
    const start = owed.get(lender);
    if (!start) continue;
    const lastBill = list.filter((l) => l.billed).map((l) => l.date).sort().at(-1) ?? "";
    let left = start.cents;
    // What was bought on a day comes before what was paid that day.
    for (const l of list.filter((l) => l.date >= start.from).sort((a, b) => a.date.localeCompare(b.date) || b.cents - a.cents)) {
      left += l.cents;
      if (left >= 0) continue;
      if (l.date > lastBill) out.set(l.id, -left);
      left = 0;
    }
  }
  return out;
}

const BANK = /([\p{Script=Han}]{2,6}?)银行/u;
const lenderIn = (s: string) => (/花呗/.test(s) ? "花呗" : /招行|掌上生活/.test(s) ? "招商银行" : BANK.test(s) ? `${BANK.exec(s)![1]}银行` : null);

/** The card lines among your rows: what was bought with a card, and what was paid back to one. Borrowed cash isn't a card's. */
export function creditLines(l: Pick<Loaded, "core">, rows: Txn[]): CreditLine[] {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  return rows.flatMap((t): CreditLine[] => {
    const d = facts.get(t.id)?.data;
    if (!d || t.origAmount == null) return [];
    const [text, notes, type] = [d.bankText, d.bankNotes, d.bankType].map((x) => String(x ?? "")) as [string, string, string];
    const line = (lender: string | null, sign: 1 | -1, billed = false) => (lender ? [{ id: t.id, date: t.date, cents: sign * -toCents(t.origAmount!), lender, billed }] : []);
    if (/借呗|贷/.test(text + type)) return [];
    const method = notes.split(" · ").at(-1)!;
    // A repayment names the card's bank, or is made from that bank's own account.
    if (t.origAmount < 0 && (type === REPAYMENT || /还款/.test(text + type)) && isMove(t)) return line(lenderIn(text) ?? lenderIn(type) ?? (type === REPAYMENT || /信用卡/.test(type) ? lenderIn(method) : null), -1).map((x) => ({ ...x, cents: -Math.abs(x.cents) }));
    if (!/信用|花呗/.test(method) || isMove(t)) return [];
    return line(lenderIn(method.replace(/^蚂蚁宝藏信用卡(?:分期)?/, "")), 1, type === CARD_PURCHASE || type === CARD_PLAN);
  });
}
