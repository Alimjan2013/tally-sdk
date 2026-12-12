/**
 * The pipeline's model and recurring steps (see core/pipeline.ts for the whole order), and the Inbox's view
 * of decisions:
 *
 *   your earlier rows      (same merchant, always filed the same way)
 *   the model              (unknown merchants; applied at >= 90% sure, else a suggestion)
 *   recurring payments     (subscriptions and fixed costs)
 *
 * Whatever stays unsure goes to the Inbox with a recommended answer.
 */
import type { Db } from "../db/client";
import type { Change } from "../store";
import { load, write, type Loaded } from "../db/core";
import { decisions, judge, judgeFields, thingInsert, thingUpdate, thingsOf, undoBatch, type Decision } from "../view";
import type { NeonStore } from "../db/neon-store";
import { setRow } from "../db/row-change";
import type { Maker } from "../project";
import { ruleFor, type MerchantRule } from "../merchant-rules";
import { bankText, categoryTags, findRecurring, isExpense, isSaving, merchantKey, sameMerchantKey, type Txn } from "../report";
import { z } from "zod";
import { askObject } from "../ai";
import type { Kind } from "../types";

export const AUTO_APPLY = 0.9;

export interface AiOptions {
  apiKey?: string;
  /** Chat model (fallback when the Decisions API can't be used). */
  model?: string;
  /** OpenAI Decisions API model (gpt-6-luna). When set, unknown merchants are filed with it. */
  decisionsModel?: string;
  fetch?: typeof fetch;
}

/** Choice value for "not a purchase": the row stays a question about money between accounts or people. */
export const NOT_A_PURCHASE = "Not a purchase";

const DECISIONS_CONTEXT = `Bank payments of one person. Bank text is often not in English and may carry card processor prefixes (PTL*, SumUp *, Zettle_*) and reference codes. Each question is about one payment: pick the spending category it belongs to. Pick "${NOT_A_PURCHASE}" only for money moved between own accounts, savings or payments to a person.`;

/** One question per payment for the Decisions API: a choice over the ledger's categories. */
export function decisionsRequest(model: string, rows: Txn[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>) {
  const choices = [
    ...categories.map((c) => ({ value: c, description: examples[c]?.length ? `e.g. ${examples[c].slice(0, 6).join(", ")}` : c })),
    { value: NOT_A_PURCHASE, description: "Transfer between own accounts, saving or investing, or money paid to a person" },
  ];
  return {
    model,
    input: DECISIONS_CONTEXT,
    questions: rows.map((r) => {
      const h = history.get(r.id);
      return {
        type: "choice",
        name: r.id,
        instructions: [
          `Bank text: ${bankText(r)}`,
          `Amount: ${r.amountEur} EUR${r.origCurrency && r.origCurrency !== "EUR" ? ` (paid in ${r.origCurrency})` : ""}`,
          `Account: ${r.account}`,
          `Date: ${r.date}`,
          h ? `Earlier rows from this merchant were filed as ${h.category ?? h.kind} (${h.count})` : "",
          "Which category is this payment?",
        ]
          .filter(Boolean)
          .join("\n"),
        choices,
      };
    }),
  };
}

/**
 * Reads a choice answer: the chosen value and its probability, plus the runner-up. Tolerates
 * the shapes the docs show: probabilities as a {value: p} map or a [{value, probability}] list,
 * or a single confidence/probability next to the choice.
 */
export function readChoice(a: any): { value: string; p: number; next?: { value: string; p: number } } | null {
  if (!a || a.type === "refusal") return null;
  let ranked: { value: string; p: number }[] = [];
  const probs = a.probabilities ?? a.choice_probabilities ?? a.options;
  if (Array.isArray(probs)) ranked = probs.map((x: any) => ({ value: String(x.value ?? x.choice ?? x.name), p: Number(x.probability ?? x.p ?? x.confidence) }));
  else if (probs && typeof probs === "object") ranked = Object.entries(probs).map(([value, p]) => ({ value, p: Number(p) }));
  ranked = ranked.filter((x) => x.value && Number.isFinite(x.p)).sort((x, y) => y.p - x.p);
  const chosen = typeof a.choice === "object" && a.choice ? (a.choice.value ?? a.choice.choice) : (a.choice ?? a.value ?? ranked[0]?.value);
  if (!chosen) return null;
  const own = ranked.find((x) => x.value === chosen)?.p ?? Number(a.confidence ?? a.probability ?? (typeof a.choice === "object" ? a.choice?.confidence ?? a.choice?.probability : NaN));
  if (!Number.isFinite(own)) return null;
  return { value: String(chosen), p: Math.max(0, Math.min(1, own)), next: ranked.find((x) => x.value !== chosen) };
}

/** Files payments with the OpenAI Decisions API (one choice question each, up to 400 a request). */
export async function askDecisions(ai: AiOptions, rows: Txn[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>): Promise<ModelAnswer[]> {
  if (!ai.apiKey || !ai.decisionsModel || !rows.length || !categories.length) return [];
  const out: ModelAnswer[] = [];
  for (let i = 0; i < rows.length; i += 400) {
    const batch = rows.slice(i, i + 400);
    const res = await (ai.fetch ?? fetch)("https://api.openai.com/v1/decisions", {
      method: "POST",
      headers: { Authorization: `Bearer ${ai.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(decisionsRequest(ai.decisionsModel, batch, categories, examples, history)),
    });
    if (!res.ok) throw new Error(`OpenAI decisions ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    const data: any = await res.json();
    const answers: any[] = Array.isArray(data.answers) ? data.answers : Object.values(data.answers ?? {});
    for (const r of batch) {
      const c = readChoice(answers.find((a) => a?.name === r.id));
      if (!c) continue;
      const pct = (p: number) => `${Math.round(p * 100)}%`;
      const reason = `${c.value} ${pct(c.p)}${c.next ? `, next ${c.next.value} ${pct(c.next.p)}` : ""}`;
      // "Not a purchase" stays a question for you (transfer, saving or a person): no recommendation.
      if (categories.includes(c.value)) out.push({ id: r.id, kind: "Spend", category: c.value, confidence: c.p, reason });
    }
  }
  return out;
}

/** A row the engine may file on its own: a payment to a shop, not money between people. */
export function isShopQuestion(t: Pick<Txn, "amountEur" | "kind" | "about" | "account">): boolean {
  if (t.amountEur == null || t.amountEur >= 0 || !t.account) return false;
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

const MODEL_KINDS: Kind[] = ["Spend", "Move", "Earn"];

const SYSTEM = `You file bank payments for one person (bank text is often not in English).
For each payment pick its kind and its category from the lists given. Kind is Spend for buying something (almost always, for card payments to a shop or service), Earn for income, Move for money between the person's own accounts or savings.
confidence is the probability (0 to 1) that the person would agree with your kind and category. Give 0.9 or more only when you recognise the merchant and it clearly fits one category; give less when the name is unclear, generic, a person, or could fit two categories.
reason: one short English sentence a person can check, e.g. "Alepa is a grocery chain."`;

const ANSWER_SCHEMA = z.object({
  answers: z.array(z.object({ id: z.string(), kind: z.enum(MODEL_KINDS as [Kind, ...Kind[]]), category: z.string().nullable(), confidence: z.number(), reason: z.string() })),
});

/** Asks the model about payments it hasn't seen, with the category list and examples from your ledger. */
export async function askModel(ai: AiOptions, rows: Txn[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>): Promise<ModelAnswer[]> {
  if (!ai.apiKey || !rows.length) return [];
  const payload = {
    categories: categories.map((c) => ({ category: c, examples: (examples[c] ?? []).slice(0, 6) })),
    payments: rows.map((r) => ({
      id: r.id,
      bankText: bankText(r),
      amountEur: r.amountEur,
      currency: r.origCurrency ?? "EUR",
      account: r.account,
      date: r.date,
      earlier: history.get(r.id) ? `${history.get(r.id)!.count} earlier rows from here were ${history.get(r.id)!.kind} / ${history.get(r.id)!.category ?? "-"}` : null,
    })),
  };
  const parsed = await askObject({ apiKey: ai.apiKey, model: ai.model, fetch: ai.fetch }, { system: SYSTEM, content: JSON.stringify(payload), schema: ANSWER_SCHEMA, name: "filing", fallbackModel: "gpt-5-mini" });
  const ids = new Set(rows.map((r) => r.id));
  return parsed.answers
    .filter((a) => ids.has(a.id))
    .map((a) => ({
      id: a.id,
      kind: a.kind,
      // A category the ledger doesn't have is not trusted.
      category: a.category && categories.includes(a.category) ? a.category : null,
      confidence: Math.max(0, Math.min(1, Number(a.confidence) || 0)) * (a.kind === "Spend" && !(a.category && categories.includes(a.category)) ? 0.5 : 1),
      reason: String(a.reason ?? "").slice(0, 200),
    }));
}

/** A sure answer about an open row: one decision that files it and takes it out of the Inbox. */
const apply = (l: Loaded, t: Txn, v: { kind: Kind; category: string | null; to: string | null }, step: "history" | "model", confidence: number, reason: string): Change[] => {
  const batch = crypto.randomUUID();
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
export async function classifyOpen(db: Db, ai: AiOptions, opts: { threshold?: number; today?: string } = {}): Promise<ClassifyResult> {
  const threshold = opts.threshold ?? AUTO_APPLY;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const l = await load(db);
  const open = l.rows.filter((t) => t.needsReview).slice(0, 200);
  const shop = open.filter(isShopQuestion);
  const out: ClassifyResult = { open: open.length, byHistory: 0, byModel: 0, suggested: 0 };
  if (!shop.length) return out;
  const since = new Date(Date.parse(today) - 400 * 86_400_000).toISOString().slice(0, 10);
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
      await write(db, apply(l, t, { kind: h.kind, category: h.category, to: h.to ?? null }, "history", conf, `The last ${h.count} rows from ${merchantKey(bankText(t))} were ${h.category ?? h.to ?? h.kind}`));
      out.byHistory++;
      continue;
    }
    if (!asked.has(t.id)) toModel.push(t);
  }

  if (toModel.length && ai.apiKey) {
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
        // The Decisions API (calibrated probabilities) when set up; the chat model otherwise or if it fails.
        let answers: ModelAnswer[] = [];
        if (ai.decisionsModel) answers = await askDecisions(ai, batch, categories, examples, history).catch((e) => ((out.modelError = (e as Error).message), []));
        if (!answers.length) answers = await askModel(ai, batch, categories, examples, history);
        for (const a of answers) {
          const t = batch.find((x) => x.id === a.id)!;
          if (a.confidence >= threshold && (a.category || a.kind !== "Spend")) {
            await write(db, apply(l, t, { kind: a.kind, category: a.category, to: null }, "model", a.confidence, a.reason));
            out.byModel++;
          } else {
            await write(db, judgeFields({ id: t.id, by: "model", batch: crypto.randomUUID(), confidence: a.confidence, reason: a.reason, proposed: true }, { kind: a.kind, category: a.category }));
            out.suggested++;
          }
        }
      }
    } catch (e) {
      out.modelError = (e as Error).message;
    }
  }
  return out;
}

// ---------- recurring payments ----------

/** Monthly payments are merchant things with a `recurring` part (found again after every import). */
export async function detectRecurring(db: Db, today = new Date().toISOString().slice(0, 10)) {
  const since = new Date(Date.parse(today) - 400 * 86_400_000).toISOString().slice(0, 10);
  const l = await load(db);
  const found = findRecurring(l.rows.filter((t) => t.date >= since && t.kind === "Spend" && (t.amountEur ?? 0) <= 0), today, categoryTags(l.things));
  const known = new Map(thingsOf(l, "merchant").map((t) => [t.key, t]));
  const stmts: Change[] = found.map((f) => {
    const cur = known.get(f.merchant);
    const was = cur?.data.recurring ?? {};
    const recurring = { ...was, amount: f.amount, amountSeen: was.amountSeen ?? f.amount, category: f.category, firstDate: was.firstDate ?? f.firstDate, lastDate: f.lastDate, nextDate: f.nextDate, hits: f.hits, status: was.status ?? "suggested" };
    return cur ? thingUpdate(cur.id, { data: { ...cur.data, recurring } }) : thingInsert({ type: "merchant", key: f.merchant, name: f.name, data: { recurring } });
  });
  await write(db, stmts);
  return { found: found.length };
}

export interface Recurring {
  id: string;
  merchant: string;
  name: string;
  amount: number;
  amountSeen: number | null;
  category: string | null;
  lastDate: string | null;
  nextDate: string | null;
  hits: number;
  status: "suggested" | "active" | "dismissed";
}

const STATUS_ORDER = ["active", "dismissed", "suggested"];

export async function listRecurring(db: Db): Promise<Recurring[]> {
  return thingsOf(await load(db), "merchant")
    .filter((t) => t.data.recurring)
    .map((t) => {
      const r = t.data.recurring;
      return { id: t.id, merchant: t.key!, name: t.name, amount: Number(r.amount), amountSeen: r.amountSeen == null ? null : Number(r.amountSeen), category: r.category ?? null, lastDate: r.lastDate ?? null, nextDate: r.nextDate ?? null, hits: r.hits ?? 0, status: r.status ?? "suggested" };
    })
    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.amount - a.amount);
}

/** You confirmed or dismissed a monthly payment, or saw its new price. */
export async function setRecurring(db: Db, id: string, change: { status?: Recurring["status"]; seen?: boolean }) {
  const t = thingsOf(await load(db), "merchant").find((x) => x.id === id && x.data.recurring);
  if (!t) throw new Error("No such payment.");
  const r = t.data.recurring;
  const recurring = { ...r, ...(change.status ? { status: change.status } : {}), ...(change.seen ? { amountSeen: r.amount } : {}) };
  await write(db, [thingUpdate(id, { data: { ...t.data, recurring } })]);
  return { before: { status: r.status, amountSeen: r.amountSeen ?? null } };
}

/** An active payment whose amount changed since you last saw it. */
export const priceChanged = (r: Recurring) => r.status === "active" && r.amountSeen != null && Math.abs(r.amount - r.amountSeen) > Math.max(0.1, r.amountSeen * 0.02);

// ---------- learning rules from your answers ----------

/**
 * After you filed a row: when you filed this merchant the same way at least twice (and no rule
 * covers it), tally makes a rule so new rows from it skip the Inbox. Returns the new rule.
 */
export async function learnRule(store: NeonStore, txnId: string): Promise<MerchantRule | null> {
  const l = await load(store.db);
  const t = l.rows.find((r) => r.id === txnId);
  if (!t) return null;
  const saving = isSaving(t);
  if (!(t.kind === "Spend" && t.category) && !saving) return null;
  if (!isShopQuestion({ ...t, kind: saving ? null : t.kind })) return null;
  const merchant = merchantKey(bankText(t));
  if (!merchant) return null;
  const rules = await store.listRules();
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
  await write(store.db, [judge({ subject: "merchant", id: merchant, field: "rule", value, by: "history", reason: `You filed ${merchant} this way ${same.length} times` })]);
  return (await store.listRules()).find((r) => r.id === value.id) ?? null;
}

// ---------- undo ----------

/** Takes back an automatic decision: whatever was decided before it speaks again, and the row goes back to the Inbox. */
export async function undoDecision(db: Db, id: string): Promise<{ txnId: string | null }> {
  const l = await load(db);
  const d = decisions(l).find((x) => x.id === id);
  if (!d) throw new Error("No such decision.");
  if (d.undone) throw new Error("Already undone.");
  if (!d.applied) throw new Error("That was only a suggestion.");
  const row = d.txnId ? l.rows.find((r) => r.id === d.txnId) : undefined;
  // A receipt on the wrong payment just waits again; a filed row comes back as a question.
  const back = row && !d.result.link ? [judge({ id: row.id, field: "review", value: true, by: "you", reason: "Undo" })] : [];
  await write(db, [undoBatch(id), ...back]);
  return { txnId: d.txnId };
}

const SHOWN: Maker[] = ["history", "model", "receipt", "settle"];

/** Recent automatic decisions you can undo (the Inbox's "Done for you"). */
export async function recentAuto(db: Db, days = 14) {
  const l = await load(db);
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
      return { id: d.id, txnId: d.txnId, step: d.step, result, confidence: d.confidence, reason: d.reason, at: d.at, row: r ? { name: r.name, date: r.date, amountEur: r.amountEur } : null };
    });
}

/** The latest suggestion (or applied guess) for each open row: the Inbox's recommended answer. */
export async function suggestionsFor(db: Db): Promise<Record<string, { kind: Kind; category: string | null; confidence: number | null; reason: string; step: string }>> {
  const l = await load(db);
  const open = new Set(l.rows.filter((r) => r.needsReview).map((r) => r.id));
  const out: Record<string, any> = {};
  for (const d of decisions(l))
    if (d.txnId && open.has(d.txnId) && !out[d.txnId] && !d.undone && (d.step === "model" || d.step === "history") && d.result.kind)
      out[d.txnId] = { kind: d.result.kind, category: d.result.category ?? null, confidence: d.confidence, reason: d.reason, step: d.step };
  return out;
}
