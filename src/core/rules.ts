import { isJoint, shareOf } from "./accounts";
import { categorize as categorizeWith, decide, type Decision, type Know } from "./rule-engine";
import { isExpense, isPayback, isSaving } from "./report";
import { ruleFor, type MerchantRule } from "./merchant-rules";
import type { Fact } from "./project";
import type { LedgerRow, RawRow } from "./types";

export type { Know } from "./rule-engine";

export const categorize = (name: string, know: Pick<Know, "categories">): string | null => categorizeWith(name, know);

/** Classifies a batch of bank rows, leaving out the ones a rule says are not yours (`skip`). */
export const classifyAll = (rows: RawRow[], know: Know) =>
  rows.flatMap((r) => {
    const dec = decideRow(r, know);
    return dec.skip ? [] : [classified(r, dec, know)];
  });

/** The decision for a row and the rule behind it: the first of your rules that matches. */
export function decideRow(r: RawRow, know: Know): Decision {
  // No rule for a row: ask a person rather than guess.
  return decide(r, know, isJoint(r.account, know.accounts)) ?? { kind: "Spend", review: true, note: "No rule matched this line", ruleId: "no-rule" };
}

export const classify = (r: RawRow, know: Know): LedgerRow => classified(r, decideRow(r, know), know);

function classified(r: RawRow, dec: Decision, know: Know): LedgerRow {
  const amount = dec.amount ?? r.amount;
  return {
    ...r,
    amount,
    amountEur: dec.amount !== undefined && r.amountEur !== null ? (r.amountEur * dec.amount) / r.amount : r.amountEur,
    kind: dec.kind,
    category: dec.category ?? null,
    ...(dec.to ? { to: dec.to } : {}),
    share: dec.share ?? shareOf(r.account, know.accounts),
    needsReview: dec.review ?? false,
    notes: [r.notes, dec.note].filter(Boolean).join(" · ") || undefined,
    ...(dec.about ? { about: dec.about } : {}),
  };
}

/** A bank fact as the rules read it: what the bank said, before anything was decided about it. */
/** A bank fact as a raw row; `eur` is its EUR value when the bank gave none (a judgment, core/fx.ts). */
export function rawOf(f: Fact, eur?: number | null): RawRow {
  return {
    importId: f.externalId ?? f.id,
    account: f.account ?? "",
    date: f.date,
    name: f.data.bankText ?? "",
    amount: f.data.origAmount ?? f.amount ?? 0,
    currency: f.data.origCurrency ?? "EUR",
    amountEur: f.amount ?? eur ?? null,
    fee: Number(f.data.fee ?? 0),
    bankType: f.data.bankType ?? "",
    ...(f.data.bankNotes ? { notes: f.data.bankNotes } : {}),
  };
}

/** What your rules decide about one bank line: not yours (left out), or what it is. */
export type RowDecision = { skip: true; reason: string } | { row: LedgerRow; sign: 1 | -1 };

/**
 * Your row rules first; when they leave the row open (needs review), your merchant rules settle it
 * ("From now on, Prisma is Groceries & Food"). `sign` -1: money the bank shows coming in is, for you, money out.
 */
export function decideBankRow(r: RawRow, know: Know, merchant: MerchantRule[] = []): RowDecision {
  const dec = decideRow(r, know);
  if (dec.skip) return { skip: true, reason: dec.note ?? "Your rule says this row is not yours" };
  const row = classified(r, dec, know);
  const sign = dec.amount !== undefined && Math.sign(dec.amount) !== Math.sign(r.amount) ? -1 : 1;
  const rule = row.needsReview ? ruleFor(row.name, merchant) : null;
  if (!rule) return { row, sign };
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
  const sum = (is: (r: LedgerRow) => boolean) =>
    Math.round(rows.filter(is).reduce((s, r) => s + (r.amountEur ?? 0) * r.share, 0) * 100) / 100;
  const byCategory: Record<string, number> = {};
  for (const r of rows)
    if (isExpense(r)) {
      const c = r.category ?? "Uncategorised";
      byCategory[c] = Math.round(((byCategory[c] ?? 0) + (r.amountEur ?? 0) * r.share) * 100) / 100;
    }
  return {
    rows: rows.length,
    expenses: sum(isExpense),
    income: sum((r) => r.kind === "Earn"),
    reimbursements: sum(isPayback),
    saved: sum(isSaving),
    needsReview: rows.filter((r) => r.needsReview).length,
    byCategory,
  };
}
