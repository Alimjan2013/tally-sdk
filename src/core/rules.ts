import { isJoint, shareOf } from "./accounts";
import { decide, type Decision, type Know } from "./rule-engine";
import { isExpense, isPayback, isSaving, myPart } from "./report";
import { r2 } from "./util";
import { ruleFor, type MerchantRule } from "./merchant-rules";
import type { Fact } from "./project";
import type { LedgerRow, RawRow } from "./types";
import { homeValue } from "./currency";

export type { Know } from "./rule-engine";

/** The decision for a row and the rule behind it: the first of your rules that matches. */
export function decideRow(r: RawRow, know: Know): Decision {
  // No rule for a row: ask a person rather than guess.
  return decide(r, know, isJoint(r.account, know.accounts)) ?? { kind: "Spend", review: true, note: "No rule matched this line", ruleId: "no-rule" };
}

/** A bank row with a decision applied: kind, category, amount, share, review. */
export function classified(r: RawRow, dec: Decision, know: Know): LedgerRow {
  const amount = dec.amount ?? r.amount;
  const home = homeValue(r, know.currency);
  return {
    ...r,
    amount,
    amountHome: dec.amount !== undefined && home !== null ? (home * dec.amount) / r.amount : home,
    kind: dec.kind,
    category: dec.category ?? null,
    ...(dec.to ? { to: dec.to } : {}),
    share: dec.share ?? shareOf(r.account, know.accounts),
    needsReview: dec.review ?? false,
    notes: [r.notes, dec.note].filter(Boolean).join(" · ") || undefined,
    ...(dec.about ? { about: dec.about } : {}),
  };
}

/** A bank fact as a raw row; `eur` is its EUR value when the bank gave none (a judgment, core/fx.ts). */
export function rawOf(f: Fact, eur?: number | null): RawRow {
  return {
    importId: f.externalId ?? f.id,
    account: f.account ?? "",
    date: f.date,
    name: f.data.bankText ?? "",
    amount: f.data.origAmount ?? f.amount ?? 0,
    currency: f.data.origCurrency ?? f.currency,
    amountHome: f.amount ?? eur ?? null,
    fee: Number(f.data.fee ?? 0),
    bankType: f.data.bankType ?? "",
    ...(f.data.bankNotes ? { notes: f.data.bankNotes } : {}),
  };
}

/** What your rules decide about one bank line: not yours (left out), or what it is. */
export type RowDecision = { skip: true; reason: string } | { row: LedgerRow; sign: 1 | -1 };

/**
 * Your row rules first; when they leave the row open (needs review), your merchant rules settle it
 * ("From now on, Lidl is Groceries"). A merchant rule also goes before the category your word lists give. `sign` -1: money the bank shows coming in is, for you, money out.
 */
export function decideBankRow(r: RawRow, know: Know, merchant: MerchantRule[] = []): RowDecision {
  const dec = decideRow(r, know);
  if (dec.skip) return { skip: true, reason: dec.note ?? "Your rule says this row is not yours" };
  const row = classified(r, dec, know);
  const sign = dec.amount !== undefined && Math.sign(dec.amount) !== Math.sign(r.amount) ? -1 : 1;
  const rule = row.needsReview || dec.guessed ? ruleFor(row.name, merchant) : null;
  if (!rule) return { row, sign };
  if (!row.needsReview) return { sign, row: rule.kind === row.kind && rule.category ? { ...row, category: rule.category, share: rule.share ?? row.share, byRule: true } : row };
  return {
    sign,
    row: {
      ...row,
      kind: rule.kind,
      category: rule.category,
      to: rule.to ?? null,
      share: rule.share ?? row.share,
      needsReview: false,
      notes: [row.notes, `Your rule: ${rule.merchant}`].filter(Boolean).join(" · "),
      byRule: true,
    },
  };
}

/** Totals that should match what you'd expect from a statement: your share only, transfers ignored. */
export function summarize(rows: LedgerRow[]) {
  // Rounded row by row, as the report does.
  const mine = (r: LedgerRow) => myPart(r.amountHome ?? 0, r.share);
  const sum = (is: (r: LedgerRow) => boolean) => r2(rows.filter(is).reduce((s, r) => s + mine(r), 0));
  const byCategory: Record<string, number> = {};
  for (const r of rows)
    if (isExpense(r)) {
      const c = r.category ?? "Uncategorised";
      byCategory[c] = r2((byCategory[c] ?? 0) + mine(r));
    }
  return {
    rows: rows.length,
    expenses: sum(isExpense),
    income: sum((r) => r.kind === "Earn"),
    reimbursements: sum((r) => isPayback(r) && !r.needsReview),
    saved: sum(isSaving),
    needsReview: rows.filter((r) => r.needsReview).length,
    byCategory,
  };
}
