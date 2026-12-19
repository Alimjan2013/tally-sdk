/**
 * The model step: open shop rows filed from your earlier rows first (same merchant, always filed the same way),
 * then by asking a model (an `Asker`, e.g. aiAsker in engine/engine.ts) about merchants it hasn't seen. Applied at
 * >= 90% sure; otherwise the guess is saved as a suggestion and the row stays in the Inbox.
 */
import type { Change } from "../store";
import { judgeFields, type Loaded } from "../view";
import { setRow } from "../row-change";
import { bankText, isExpense, merchantKey, sameMerchantKey, type Txn } from "../report";
import type { Kind } from "../types";
import type { StepContext } from "./context";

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
    const k = `${r.kind}|${r.category ?? ""}|${r.to ?? ""}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
    total++;
  }
  const best = [...seen].sort((a, b) => b[1] - a[1])[0];
  if (!best) return null;
  const [kind, category, to] = best[0].split("|");
  return { kind: kind as Kind, category: category || null, ...(to ? { to } : {}), count: best[1], agree: best[1] / total };
}

/** Earlier rows decide on their own when there are at least 3 and all agree. */
export const historyConfidence = (h: HistoryGuess) => (h.agree < 1 ? h.agree * 0.8 : h.count >= 3 ? 0.95 : h.count === 2 ? 0.85 : 0.7);

export interface ModelAnswer {
  id: string;
  kind: Kind;
  category: string | null;
  confidence: number;
  reason: string;
}

/** Asks a model about payments: `history` says how earlier rows from the same merchant were filed. */
export type Asker = (rows: Txn[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>) => Promise<{ answers: ModelAnswer[]; error?: string }>;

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
export async function modelStep(l: Loaded, ctx: Pick<StepContext, "id" | "today"> & { ask?: Asker; threshold?: number }): Promise<{ summary: ClassifyResult; changes: Change[][] }> {
  const threshold = ctx.threshold ?? AUTO_APPLY;
  const open = l.rows.filter((t) => t.needsReview).slice(0, 200);
  const shop = open.filter(isShopQuestion);
  const out: ClassifyResult = { open: open.length, byHistory: 0, byModel: 0, suggested: 0 };
  const changes: Change[][] = [];
  if (!shop.length) return { summary: out, changes };
  const since = new Date(Date.parse(ctx.today) - 400 * 86_400_000).toISOString().slice(0, 10);
  const past = l.rows.filter((t) => t.date >= since && !t.needsReview && t.kind);
  // Rows the model already answered (applied or suggested) aren't asked again.
  const asked = new Set(l.core.judgments.filter((j) => j.by === "model" && j.subjectType === "fact").map((j) => j.subjectId));

  const history = new Map<string, HistoryGuess>();
  const toModel: Txn[] = [];
  for (const t of shop) {
    const h = historyFor(past, t);
    if (h) history.set(t.id, h);
    const conf = h ? historyConfidence(h) : 0;
    if (h && conf >= threshold) {
      changes.push(apply(l, t, { kind: h.kind, category: h.category, to: h.to ?? null }, "history", conf, `The last ${h.count} rows from ${merchantKey(bankText(t))} were ${h.category ?? h.to ?? h.kind}`, ctx.id()));
      out.byHistory++;
      continue;
    }
    if (!asked.has(t.id)) toModel.push(t);
  }

  if (toModel.length && ctx.ask) {
    const categories = [...new Set(past.filter((r) => isExpense(r) && r.category).map((r) => r.category!))].sort();
    const examples: Record<string, string[]> = {};
    for (const r of past)
      if (isExpense(r) && r.category) {
        const k = merchantKey(bankText(r));
        const list = (examples[r.category] ??= []);
        if (k && !list.includes(k) && list.length < 6) list.push(k);
      }
    try {
      for (let i = 0; i < toModel.length; i += 30) {
        const batch = toModel.slice(i, i + 30);
        const { answers, error } = await ctx.ask(batch, categories, examples, history);
        if (error) out.modelError = error;
        for (const a of answers) {
          const t = batch.find((x) => x.id === a.id)!;
          if (a.confidence >= threshold && (a.category || a.kind !== "Spend")) {
            changes.push(apply(l, t, { kind: a.kind, category: a.category, to: null }, "model", a.confidence, a.reason, ctx.id()));
            out.byModel++;
          } else {
            changes.push(judgeFields({ id: t.id, by: "model", batch: ctx.id(), confidence: a.confidence, reason: a.reason, proposed: true }, { kind: a.kind, category: a.category }));
            out.suggested++;
          }
        }
      }
    } catch (e) {
      out.modelError = (e as Error).message;
    }
  }
  return { summary: out, changes };
}
