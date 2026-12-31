/** Your answers and the machine's: monthly payments, the rule worth asking about, undo, the Inbox's suggestions. */
import type { Maker } from "../project";
import { declinedRule, ruleFor, type MerchantRule, type RuleOffer } from "../merchant-rules";
import { bankText, isExpense, isSaving, merchantKey, paidToPerson, sameMerchantKey } from "../report";
import type { Kind } from "../types";
import { isShopQuestion } from "../steps/model";
import { restsOnDocument, undoOf } from "../undo";
import { decisions, judge, thingInsert, thingUpdate, thingsOf, type Decision, type Ledger, type Loaded } from "../view";
import { countedRows } from "../places/counted";
import { joined, priceMoved } from "../subscriptions";
import { merchantName } from "../steps/recurring";
import { addMonth } from "../util";

const RECURRING_STATUS = ["suggested", "active", "dismissed"] as const;

/** Payments that come back are merchant things with a `recurring` part (found again after every import; steps/recurring.ts). */
export interface Recurring {
  id: string;
  /** How often it comes. */
  every: "month" | "year";
  merchant: string;
  name: string;
  amount: number;
  amountSeen: number | null;
  category: string | null;
  lastDate: string | null;
  nextDate: string | null;
  hits: number;
  status: (typeof RECURRING_STATUS)[number];
  /** Merchant keys the bank printed it under before; while "suggested" it is a guess to confirm. */
  also?: string[];
  /** The bank's text under the name before. */
  wasName?: string;
}

/** An active payment whose amount changed since you last saw it. */
export const priceChanged = (r: Recurring) => r.status === "active" && r.amountSeen != null && priceMoved(r.amountSeen, r.amount);

const STATUS_ORDER = ["active", "dismissed", "suggested"];
const SHOWN: Maker[] = ["history", "model", "receipt", "settle"];

export function recurringOf(l: Pick<Loaded, "things">): Recurring[] {
  return thingsOf(l, "merchant")
    .filter((t) => t.data.recurring)
    .map((t) => {
      const r = t.data.recurring;
      return { id: t.id, every: r.every ?? "month", merchant: t.key!, name: t.name, amount: Number(r.amount), amountSeen: r.amountSeen == null ? null : Number(r.amountSeen), category: r.category ?? null, lastDate: r.lastDate ?? null, nextDate: r.nextDate ?? null, hits: r.hits ?? 0, status: r.status ?? "suggested", ...(r.also?.length ? { also: r.also, wasName: r.wasName } : {}) };
    })
    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.amount - a.amount);
}

export function decisionOps(io: Ledger, listRules: () => Promise<MerchantRule[]>) {
  // ---------- recurring payments ----------


  const listRecurring = async (): Promise<Recurring[]> => recurringOf(await io.load());

  /** You confirmed or dismissed a monthly payment, or saw its new price. */
  async function setRecurring(id: string, change: { status?: Recurring["status"]; seen?: boolean }) {
    if (change.status !== undefined && !RECURRING_STATUS.includes(change.status)) throw new Error(`status must be one of ${RECURRING_STATUS.join(", ")}`);
    const t = thingsOf(await io.load(), "merchant").find((x) => x.id === id && x.data.recurring);
    if (!t) throw new Error("No such payment.");
    const r = t.data.recurring;
    const recurring = { ...r, ...(change.status ? { status: change.status } : {}), ...(change.seen ? { amountSeen: r.amount } : {}) };
    // "No" to a guessed new name says only that these two aren't one: the names part again, and taking it back joins them.
    if (change.status === "dismissed" && r.status === "suggested" && r.also) { recurring.notSame = r.also; delete recurring.also; }
    else if (change.status && change.status !== "dismissed" && r.notSame) { recurring.also = r.notSame; delete recurring.notSame; }
    await io.write([thingUpdate(id, { data: { ...t.data, recurring } })]);
    return { before: { status: r.status, amountSeen: r.amountSeen ?? null } };
  }


  /** What you say about the payment a row belongs to, whether tally found it or not. `before` puts it back. */
  async function setRecurringFor(rowId: string, change: { status: Recurring["status"] | null; every?: Recurring["every"] }) {
    const l = await io.load();
    const row = countedRows(l).find((r) => r.id === rowId);
    if (!row) throw new Error("No such payment.");
    if (!isExpense(row) || !row.amountHome) throw new Error("Only money you spent can be a repeating payment.");
    const all = await listRecurring();
    const merchant = merchantKey(joined(all, [row]).rows[0]!.bankName || bankText(row));
    if (!merchant) throw new Error("This payment has no name to follow.");
    const t = thingsOf(l, "merchant").find((x) => x.key === merchant);
    const r = t?.data.recurring;
    const before = r ? { status: r.status ?? "suggested", every: r.every ?? "month" } : null;
    const { recurring: _r, ...rest } = t?.data ?? {};
    if (change.status === null) {
      if (t) await io.write([thingUpdate(t.id, { data: rest })]);
      return { before };
    }
    const every = change.every ?? before?.every ?? "month";
    const amount = Math.abs(row.amountHome!);
    const recurring = {
      ...(r ?? { amount, amountSeen: amount, category: row.category, firstDate: row.date, lastDate: row.date, nextDate: addMonth(row.date, every === "year" ? 12 : 1), hits: 1 }),
      status: change.status,
      every,
      // Your word on how often it comes stands over what the detector makes of it.
      ...(change.status === "active" ? { by: "you" } : {}),
    };
    await io.write([t ? thingUpdate(t.id, { data: { ...rest, recurring } }) : thingInsert({ type: "merchant", key: merchant, name: merchantName(bankText(row)), data: { recurring } })]);
    return { before };
  }

  // ---------- offering a rule after your answers ----------

  /**
   * After you filed a row: the rule worth asking about, when you filed this shop the same way at least twice. Nothing is
   * saved: `rules.save(offer)` when the user says yes, `rules.decline(offer.merchant)` when they say no. Null when there is
   * nothing to ask: filed this way only once, a rule covers it, no category, a payment to a person, or you want no rule for
   * this shop. Payments of an event don't count: what a shop was on a trip says nothing about it at home.
   */
  async function offerRule(txnId: string): Promise<RuleOffer | null> {
    const l = await io.load();
    const t = l.rows.find((r) => r.id === txnId);
    if (!t || t.trip) return null;
    const saving = isSaving(t);
    if (!(t.kind === "Spend" && t.category) && !saving) return null;
    if (!isShopQuestion({ ...t, kind: saving ? null : t.kind })) return null;
    // A person is asked about each time: last week's trip cost says nothing about the next payment to them.
    if (paidToPerson(bankText(t))) return null;
    const merchant = merchantKey(bankText(t));
    if (!merchant) return null;
    if (ruleFor(bankText(t), await listRules()) || declinedRule(l, merchant)) return null;
    const since = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const latest = new Map<string, Decision>();
    for (const d of decisions(l)) if (d.step === "you" && !d.undone && d.txnId && d.at > since && "kind" in d.result && !latest.has(d.txnId)) latest.set(d.txnId, d);
    const rows = new Map(l.rows.map((r) => [r.id, r]));
    const same = [...latest.values()].filter((d) => {
      const r = rows.get(d.txnId!);
      return r && !r.trip && d.result.kind === t.kind && (d.result.category ?? null) === t.category && (d.result.to ?? null) === (t.to ?? null) && sameMerchantKey(merchantKey(bankText(r)), merchant);
    });
    if (same.length < 2) return null;
    return { merchant, kind: t.kind!, category: t.category, ...(t.to ? { to: t.to } : {}), share: null, times: same.length };
  }

  // ---------- undo ----------

  /** Takes back an automatic decision: whatever was decided before it speaks again, and the row goes back to the Inbox. */
  async function undoDecision(id: string): Promise<{ txnId: string | null }> {
    const l = await io.load();
    const d = decisions(l).find((x) => x.id === id);
    if (!d) throw new Error("No such decision.");
    if (d.undone) throw new Error("Already undone.");
    if (!d.applied) throw new Error("That was only a suggestion.");
    const row = d.txnId ? l.rows.find((r) => r.id === d.txnId) : undefined;
    // A receipt on the wrong payment just waits again; a filed row comes back as a question.
    const removal = d.judgments.some((j) => j.field === "ignore");
    // Whose cost a joint payment was is asked again by itself.
    const back = row && !d.result.link && !removal && !("whose" in d.result) ? [judge({ id: row.id, field: "review", value: true, by: "you", reason: "Undo" })] : [];
    await io.write([...undoOf(l, [id, ...(d.result.link ? restsOnDocument(l, d.result.link) : [])]), ...back]);
    return { txnId: d.txnId };
  }


  /** Recent automatic decisions you can undo (the Inbox's "Done for you"). */
  async function recentAuto(days = 14) {
    const l = await io.load();
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = new Map(l.rows.map((r) => [r.id, r]));
    const people = new Map(l.people.map((p) => [p.id, p.name]));
    const docs = new Map(l.documents.map((x) => [x.id, x.store]));
    return decisions(l)
      .filter((d) => d.applied && !d.undone && SHOWN.includes(d.step) && d.at > since)
      .slice(0, 50)
      .map((d) => {
        const r = d.txnId ? rows.get(d.txnId) : undefined;
        const result: Record<string, any> = { ...d.result };
        if (d.result.person) result.personName = people.get(d.result.person) ?? null;
        if (d.result.link) result.store = docs.get(d.result.link) ?? null;
        return { id: d.id, txnId: d.txnId, step: d.step, result, confidence: d.confidence, reason: d.reason, at: d.at, row: r ? { name: r.name, date: r.date, amountHome: r.amountHome } : null };
      });
  }

  /** The latest suggestion (or applied guess) for each open row: the Inbox's recommended answer. */
  async function suggestionsFor(): Promise<Record<string, { kind: Kind; category: string | null; confidence: number | null; reason: string; step: string; to?: string; person?: string; personName?: string | null }>> {
    const l = await io.load();
    const open = new Set(l.rows.filter((r) => r.needsReview).map((r) => r.id));
    const out: Record<string, any> = {};
    for (const d of decisions(l))
      if (d.txnId && open.has(d.txnId) && (!out[d.txnId] || d.step === "settle") && !d.undone && (d.step === "model" || d.step === "history" || (d.step === "settle" && !d.applied)) && d.result.kind)
        out[d.txnId] = {
          kind: d.result.kind, category: d.result.category ?? null, confidence: d.confidence, reason: d.reason, step: d.step,
          // Who this money in could be from: take it with debts.assign(row, person).
          ...(d.result.to ? { to: d.result.to } : {}),
          ...(d.result.person ? { person: d.result.person, personName: l.people.find((p) => p.id === d.result.person)?.name ?? null } : {}),
        };
    return out;
  }

  return { listRecurring, setRecurring, setRecurringFor, offerRule, undoDecision, recentAuto, suggestionsFor };
}

type DecisionOps = ReturnType<typeof decisionOps>;
/** The Inbox's recommended answer for one open row. */
export type Suggestion = Awaited<ReturnType<DecisionOps["suggestionsFor"]>>[string];
/** One recent automatic decision you can undo. */
export type AutoDecision = Awaited<ReturnType<DecisionOps["recentAuto"]>>[number];
