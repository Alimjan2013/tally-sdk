/**
 * The model step: open shop rows filed from your earlier rows first (same merchant, always filed the same way),
 * then by asking a model (an `Asker`, e.g. aiAsker in engine/engine.ts) about merchants it hasn't seen. Applied at
 * >= 90% sure; otherwise the guess is saved as a suggestion and the row stays in the Inbox.
 */
import { privateNames } from "../everyone";
import type { Change } from "../store";
import { judgeFields, type Loaded } from "../view";
import { setRow } from "../row-change";
import { bankText, categoryTags, isExpense, merchantKey, paidToPerson, sameMerchantKey, type Txn } from "../report";
import type { Document } from "../project";
import type { Kind } from "../types";
import type { StepContext } from "./context";
import { addDays } from "../util";

export const AUTO_APPLY = 0.9;

/** A row the engine may file on its own: a payment to a shop, not money between people. */
export function isShopQuestion(t: Pick<Txn, "amountHome" | "kind" | "about" | "account">): boolean {
  if (t.amountHome == null || t.amountHome >= 0 || !t.account) return false;
  if (t.kind && t.kind !== "Spend") return false;
  return !t.about;
}

export interface HistoryGuess {
  kind: Kind;
  category: string | null;
  /** Move only: where the earlier rows went. */
  to?: string;
  count: number;
  /** Share of earlier rows that agree with this guess. */
  agree: number;
}

/** How earlier rows from the same merchant were filed. */
export function historyFor(rows: Txn[], row: Txn): HistoryGuess | null {
  const key = merchantKey(bankText(row));
  if (!key) return null;
  const seen = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    if (r.id === row.id || r.needsReview || !r.kind || !r.account || !sameMerchantKey(merchantKey(bankText(r)), key)) continue;
    const k = JSON.stringify([r.kind, r.category, r.to]);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    total++;
  }
  const best = [...seen].sort((a, b) => b[1] - a[1])[0];
  if (!best) return null;
  const [kind, category, to] = JSON.parse(best[0]) as [Kind, string | null, string | null];
  return { kind, category: category || null, ...(to ? { to } : {}), count: best[1], agree: best[1] / total };
}

/** Earlier rows decide on their own when there are at least 3 and all agree. */
export const historyConfidence = (h: HistoryGuess) => (h.agree < 1 ? h.agree * 0.8 : h.count >= 3 ? 0.95 : h.count === 2 ? 0.85 : 0.7);

export interface ModelAnswer {
  id: string;
  /** Null: asked and answered, with nothing to recommend. It isn't asked again. */
  kind: Kind | null;
  category: string | null;
  confidence: number;
  reason: string;
}

/** A payment to ask about, with what was bought when its file (`item`) or its receipt said so. */
export type Asked = Txn & { item?: string; receipt?: string };

/** A receipt in one line: "Burger Place: Takeout burger at the airport. Items: Double beef burger". */
export function receiptText(d: Pick<Document, "store" | "note" | "items">): string {
  const items = [...new Set(d.items.filter((i) => !i.removed && !i.discount && i.price > 0).map((i) => i.item))].slice(0, 12);
  return [[d.store, d.note].filter(Boolean).join(": "), items.length ? `Items: ${items.join(", ")}` : ""].filter(Boolean).join(". ").slice(0, 600);
}

/** Asks a model about payments: `history` says how earlier rows from the same merchant were filed, `names` who your people are, to keep out of what is sent. */
export type Asker = (rows: Asked[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>, names?: string[]) => Promise<{ answers: ModelAnswer[]; error?: string }>;

/** A sure answer about an open row: one decision that files it and takes it out of the Inbox. */
const apply = (l: Loaded, t: Txn, v: { kind: Kind; category: string | null; to: string | null }, step: "history" | "model", confidence: number, reason: string, batch: string): Change[] => {
  return [...judgeFields({ id: t.id, by: step, batch, confidence, reason }, v), ...setRow(l, t, { review: null }, step, { batch, confidence, reason })];
};

export interface ClassifyResult {
  open: number;
  byHistory: number;
  byModel: number;
  suggested: number;
  modelError?: string;
}

/**
 * Files the open shop rows it can: first from your earlier rows, then by asking the model.
 * Rows it isn't sure about keep needing review, with the best guess saved as a suggestion.
 */
export async function modelStep(l: Loaded, ctx: Pick<StepContext, "id" | "today"> & { ask?: Asker }): Promise<{ summary: ClassifyResult; changes: Change[][] }> {
  const open = l.rows.filter((t) => t.needsReview);
  // A receipt that arrived after the guess says what was bought: ask again with it (only just-linked ones).
  const lately = addDays(ctx.today, -2);
  const receipts = new Map(l.documents.filter((d) => d.txnId && !d.removed).map((d) => [d.txnId!, d]));
  // When it came onto the payment: linked, or put back after it was removed.
  const receiptOf = new Map([...receipts].map(([id, d]) => [id, [l.current("fact", d.id, "entry"), l.current("fact", d.id, "ignore")].map((j) => j?.created ?? "").sort()[1]!]));
  const guessed = (t: Txn) => (l.current("fact", t.id, "category") ?? l.current("fact", t.id, "kind"))?.by;
  const lastAsked = new Map<string, string>();
  for (const j of l.core.judgments) if (j.by === "model" && j.subjectType === "fact" && (lastAsked.get(j.subjectId) ?? "") < j.created) lastAsked.set(j.subjectId, j.created);
  const newReceipt = (t: Txn) => {
    const at = receiptOf.get(t.id) ?? "";
    return at >= lately && at > (lastAsked.get(t.id) ?? "");
  };
  const again = l.rows.filter((t) => !t.needsReview && t.kind === "Spend" && guessed(t) === "model" && newReceipt(t));
  const shop = [...open, ...again].filter(isShopQuestion);
  const out: ClassifyResult = { open: open.length, byHistory: 0, byModel: 0, suggested: 0 };
  const changes: Change[][] = [];
  if (!shop.length) return { summary: out, changes };
  const since = new Date(Date.parse(ctx.today) - 400 * 86_400_000).toISOString().slice(0, 10);
  const past = l.rows.filter((t) => t.date >= since && !t.needsReview && t.kind);
  // Only rows you, a rule or the bank decided teach the next one: a guess must not become its own evidence.
  const sure = past.filter((t) => !["model", "history"].includes(guessed(t) ?? ""));

  const history = new Map<string, HistoryGuess>();
  const toModel: Txn[] = [];
  const items = new Map(l.core.facts.flatMap((f) => (f.data.item ? [[f.id, String(f.data.item)]] : [])));
  /** One question per merchant and thing bought there: the first of its rows is asked about, and these take the same answer. */
  const question = (t: Txn) => `${merchantKey(bankText(t))}|${items.get(t.id) ?? ""}`;
  const alike = new Map<string, Txn[]>();
  const guesses = new Map<string, HistoryGuess | null>();
  for (const t of shop) {
    const key = merchantKey(bankText(t));
    if (!guesses.has(key)) guesses.set(key, historyFor(sure, t));
    const h = guesses.get(key)!;
    if (h) history.set(t.id, h);
    const conf = h ? historyConfidence(h) : 0;
    // (A row asked again has a receipt, which says more than the shop's history.)
    if (h && conf >= AUTO_APPLY && t.needsReview) {
      changes.push(apply(l, t, { kind: h.kind, category: h.category, to: h.to ?? null }, "history", conf, `The last ${h.count} rows from ${merchantKey(bankText(t))} were ${h.category ?? h.to ?? h.kind}`, ctx.id()));
      out.byHistory++;
      continue;
    }
    // Money to a person through a payment app is yours to say (shared, a gift, paid back?), never a shop to guess.
    if (paidToPerson(bankText(t))) continue;
    // Rows the model already answered (applied or suggested) aren't asked again, unless a receipt came since.
    if (lastAsked.has(t.id) && !newReceipt(t)) continue;
    // What a receipt says was bought is about that row alone.
    const same = key && !receiptOf.has(t.id) ? alike.get(question(t)) : undefined;
    if (same) same.push(t);
    else if (toModel.length < 200) {
      toModel.push(t);
      if (key && !receiptOf.has(t.id)) alike.set(question(t), [t]);
    }
  }

  if (toModel.length && ctx.ask) {
    const categories = [...new Set(past.filter((r) => isExpense(r) && r.category).map((r) => r.category!))].sort();
    const examples: Record<string, string[]> = {};
    // Shops only: who you send money to says something about you, and nothing about what a shop sells.
    const apart = new Set(categoryTags(l.things).apart);
    const transfers = new Set(l.core.facts.filter((f) => /transfer/i.test(String(f.data.bankType ?? ""))).map((f) => f.id));
    for (const r of past)
      if (isExpense(r) && r.category && isShopQuestion(r) && !paidToPerson(bankText(r)) && !transfers.has(r.id) && !apart.has(r.category)) {
        const k = merchantKey(bankText(r));
        const list = (examples[r.category] ??= []);
        if (k && !list.includes(k) && list.length < 6) list.push(k);
      }
    const names = privateNames(l);
    try {
      for (let i = 0; i < toModel.length; i += 30) {
        const batch = toModel.slice(i, i + 30);
        const { answers, error } = await ctx.ask(batch.map((t) => ({ ...t, item: items.get(t.id), receipt: receipts.has(t.id) ? receiptText(receipts.get(t.id)!) : undefined })), categories, examples, history, names);
        if (error) out.modelError = error;
        for (const a of answers) {
          const asked = batch.find((x) => x.id === a.id);
          if (!asked) continue; // an answer to nothing we asked
          const group = alike.get(question(asked));
          for (const t of group?.[0] === asked ? group : [asked]) {
            if (!a.kind) changes.push(judgeFields({ id: t.id, by: "model", batch: ctx.id(), confidence: a.confidence, reason: a.reason, proposed: true }, { category: null }));
            else if (a.confidence >= AUTO_APPLY && (a.category || a.kind !== "Spend")) {
              changes.push(apply(l, t, { kind: a.kind, category: a.category, to: null }, "model", a.confidence, a.reason, ctx.id()));
              out.byModel++;
            } else {
              changes.push(judgeFields({ id: t.id, by: "model", batch: ctx.id(), confidence: a.confidence, reason: a.reason, proposed: true }, { kind: a.kind, category: a.category }));
              out.suggested++;
            }
          }
        }
      }
    } catch (e) {
      out.modelError = (e as Error).message;
    }
  }
  return { summary: out, changes };
}
