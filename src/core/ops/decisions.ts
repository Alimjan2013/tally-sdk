/** Your answers and the machine's: monthly payments, learned rules, undo, the Inbox's suggestions. */
import type { Maker } from "../project";
import { ruleFor, type MerchantRule } from "../merchant-rules";
import { bankText, isSaving, merchantKey, paidToPerson, sameMerchantKey } from "../report";
import type { Kind } from "../types";
import { isShopQuestion } from "../steps/model";
import { restsOnDocument, undoOf } from "../undo";
import { decisions, judge, thingUpdate, thingsOf, type Decision, type Ledger } from "../view";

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
}

/** An active payment whose amount changed since you last saw it. */
export const priceChanged = (r: Recurring) => r.status === "active" && r.amountSeen != null && Math.abs(r.amount - r.amountSeen) > Math.max(0.1, r.amountSeen * 0.02);

const STATUS_ORDER = ["active", "dismissed", "suggested"];
const SHOWN: Maker[] = ["history", "model", "receipt", "settle"];

export function decisionOps(io: Ledger, listRules: () => Promise<MerchantRule[]>) {
  // ---------- recurring payments ----------


  async function listRecurring(): Promise<Recurring[]> {
    return thingsOf(await io.load(), "merchant")
      .filter((t) => t.data.recurring)
      .map((t) => {
        const r = t.data.recurring;
        return { id: t.id, every: r.every ?? "month", merchant: t.key!, name: t.name, amount: Number(r.amount), amountSeen: r.amountSeen == null ? null : Number(r.amountSeen), category: r.category ?? null, lastDate: r.lastDate ?? null, nextDate: r.nextDate ?? null, hits: r.hits ?? 0, status: r.status ?? "suggested" };
      })
      .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.amount - a.amount);
  }

  /** You confirmed or dismissed a monthly payment, or saw its new price. */
  async function setRecurring(id: string, change: { status?: Recurring["status"]; seen?: boolean }) {
    if (change.status !== undefined && !RECURRING_STATUS.includes(change.status)) throw new Error(`status must be one of ${RECURRING_STATUS.join(", ")}`);
    const t = thingsOf(await io.load(), "merchant").find((x) => x.id === id && x.data.recurring);
    if (!t) throw new Error("No such payment.");
    const r = t.data.recurring;
    const recurring = { ...r, ...(change.status ? { status: change.status } : {}), ...(change.seen ? { amountSeen: r.amount } : {}) };
    await io.write([thingUpdate(id, { data: { ...t.data, recurring } })]);
    return { before: { status: r.status, amountSeen: r.amountSeen ?? null } };
  }


  // ---------- learning rules from your answers ----------

  /**
   * After you filed a row: when you filed this merchant the same way at least twice (and no rule
   * covers it), tally makes a rule so new rows from it skip the Inbox. Returns the new rule, or null when there is
   * nothing to learn: filed this way only once, a rule covers it, no category, or a payment to a person.
   */
  async function learnRule(txnId: string): Promise<MerchantRule | null> {
    const l = await io.load();
    const t = l.rows.find((r) => r.id === txnId);
    if (!t) return null;
    const saving = isSaving(t);
    if (!(t.kind === "Spend" && t.category) && !saving) return null;
    if (!isShopQuestion({ ...t, kind: saving ? null : t.kind })) return null;
    // A person is asked about each time: last week's trip cost says nothing about the next payment to them.
    if (paidToPerson(bankText(t))) return null;
    const merchant = merchantKey(bankText(t));
    if (!merchant) return null;
    const rules = await listRules();
    if (ruleFor(bankText(t), rules)) return null;
    const since = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const latest = new Map<string, Decision>();
    for (const d of decisions(l)) if (d.step === "you" && !d.undone && d.txnId && d.at > since && "kind" in d.result && !latest.has(d.txnId)) latest.set(d.txnId, d);
    const rows = new Map(l.rows.map((r) => [r.id, r]));
    const same = [...latest.values()].filter((d) => {
      const r = rows.get(d.txnId!);
      return r && d.result.kind === t.kind && (d.result.category ?? null) === t.category && (d.result.to ?? null) === (t.to ?? null) && sameMerchantKey(merchantKey(bankText(r)), merchant);
    });
    if (same.length < 2) return null;
    const value = { id: crypto.randomUUID(), kind: t.kind!, category: t.category, ...(t.to ? { to: t.to } : {}), share: null };
    await io.write([judge({ subject: "merchant", id: merchant, field: "rule", value, by: "history", reason: `You filed ${merchant} this way ${same.length} times` })]);
    return (await listRules()).find((r) => r.id === value.id) ?? null;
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

  return { listRecurring, setRecurring, learnRule, undoDecision, recentAuto, suggestionsFor };
}

type DecisionOps = ReturnType<typeof decisionOps>;
/** The Inbox's recommended answer for one open row. */
export type Suggestion = Awaited<ReturnType<DecisionOps["suggestionsFor"]>>[string];
/** One recent automatic decision you can undo. */
export type AutoDecision = Awaited<ReturnType<DecisionOps["recentAuto"]>>[number];
