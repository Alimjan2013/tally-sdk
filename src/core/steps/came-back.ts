/**
 * Money that came back whole: a transfer or a red packet nobody took, a deposit, a purchase cancelled. Nothing was
 * spent, so both lines are a move within the account and neither is a question. A purchase must still be open: once
 * it is filed, its refund counts against it as before. What you said about a line always stands.
 */
import { REFUND } from "../parsers/wallets";
import type { Fact } from "../project";
import { isExpense, isPayback, merchantKey, type Txn } from "../report";
import { setRow } from "../row-change";
import type { Change } from "../store";
import { daysBetween } from "../util";
import type { Loaded } from "../view";
import type { StepContext } from "./context";

/** A transfer waits a day for the other person; a shop can take weeks. */
const PERSON_DAYS = 2;
const SHOP_DAYS = 31;

const between = (f: Fact) => /转账|红包/.test(String(f.data.bankType));

/** Is `back` the refund of `out`, by what the bill wrote on both? */
function isBackOf(back: Fact, out: Fact): boolean {
  const days = daysBetween(out.date, back.date);
  const text = String(back.data.bankText ?? "");
  if (days < 0 || !text) return false;
  // Between people the refund has no name on it: only the message that went with the money, or that it was a red packet, and what it was paid with.
  if (between(out)) {
    const [sent, got] = [out, back].map((f) => String(f.data.bankNotes ?? "").split(" · "));
    return days <= PERSON_DAYS && sent!.at(-1) === got!.at(-1) && (String(out.data.bankType).includes("红包") ? text.includes("红包") : sent!.includes(text));
  }
  const shop = merchantKey(text);
  return days <= SHOP_DAYS && !!shop && shop === merchantKey(String(out.data.bankText ?? ""));
}

export function cameBack(l: Loaded, ctx: Pick<StepContext, "id">): Change[][] {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const cents = (t: Txn) => Math.round((t.origAmount ?? t.amountHome ?? 0) * 100);
  const byRule = (t: Txn) => (l.current("fact", t.id, "kind")?.by ?? "rule") === "rule";
  const refunds = l.rows.filter((t) => cents(t) > 0 && isPayback(t) && byRule(t) && String(facts.get(t.id)?.data.bankType ?? "").startsWith(REFUND));
  if (!refunds.length) return [];
  const open = l.rows.filter((t) => cents(t) < 0 && (t.needsReview || between(facts.get(t.id)!)) && (t.kind === null || isExpense(t)) && byRule(t));
  const used = new Set<string>();
  return refunds.sort((a, b) => a.date.localeCompare(b.date)).flatMap((back) => {
    const fits = open
      .filter((o) => !used.has(o.id) && o.account === back.account && o.origCurrency === back.origCurrency && cents(o) === -cents(back) && isBackOf(facts.get(back.id)!, facts.get(o.id)!))
      .sort((a, b) => b.date.localeCompare(a.date));
    // The same sum to two people, and one of them didn't take it: yours to say.
    if (!fits.length || new Set(fits.map((o) => facts.get(o.id)!.data.bankText)).size > 1) return [];
    const out = fits[0]!;
    used.add(out.id);
    const o = { batch: ctx.id(), confidence: 1, reason: "The whole amount came back" };
    const next = { kind: "Move", to: back.account, category: null, review: null };
    return [[...setRow(l, out, next, "transfer", o), ...setRow(l, back, next, "transfer", o)]];
  });
}
