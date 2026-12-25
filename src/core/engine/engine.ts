/**
 * Asking the model (the pipeline's model step gets it as an Asker; see core/pipeline.ts for the whole order).
 * The Inbox's view of decisions lives in ops/decisions.ts. The deciders:
 *
 *   your earlier rows      (same merchant, always filed the same way)
 *   the model              (unknown merchants; applied at >= 90% sure, else a suggestion)
 *   recurring payments     (subscriptions and fixed costs)
 *
 * Whatever stays unsure goes to the Inbox with a recommended answer.
 */
import { bankText, type Txn } from "../report";
import { z } from "zod";
import { askChoices, askObject, type AiOptions, type ChoiceRequest } from "../ai";
import type { Kind } from "../types";
import { type Asked, type Asker, type HistoryGuess, type ModelAnswer } from "../steps/model";

/** `model` answers when there is no decisions model, or it fails. */
export interface AskerOptions extends Pick<AiOptions, "model" | "baseUrl" | "fetch"> {
  apiKey?: string;
  /** A model for the provider's decisions endpoint (OpenAI: gpt-6-luna). When set, unknown merchants are filed with it. */
  decisionsModel?: string;
  /** Names never to send, besides the ones the pipeline gives (your people). */
  names?: string[];
}

/** " (paid 120 CNY)" for a line the bank booked in another currency than its home value. */
const paidIn = (r: Txn) => (r.origCurrency && r.origAmount != null && r.origAmount !== r.amountHome ? ` (paid ${r.origAmount} ${r.origCurrency})` : "");

/** What a linked receipt says was bought: it renamed the row. */
const bought = (r: Txn) => (r.receiptItems && r.name !== bankText(r) ? r.name : null);

/** Choice value for "not a purchase": the row stays a question about money between accounts or people. */
export const NOT_A_PURCHASE = "Not a purchase";

const DECISIONS_CONTEXT = `Bank payments of one person. Bank text is often not in English and may carry card processor prefixes (PTL*, SumUp *, Zettle_*) and reference codes. Each question is about one payment: pick the spending category it belongs to. Pick "${NOT_A_PURCHASE}" only for money moved between own accounts, savings or payments to a person.`;

/** One question per payment for the Decisions API: a choice over the ledger's categories. */
export function decisionsRequest(model: string, rows: Asked[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>): ChoiceRequest {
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
          bought(r) ? `Its receipt says: ${bought(r)} (this decides over the shop's name)` : "",
          r.item ? `What was bought, in the shop's words: ${r.item}` : "",
          `Amount: ${r.amountHome} in the person's home currency${paidIn(r)}`,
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

/** Files payments with the Decisions API (one choice question each, up to 400 a request). A row it gave no readable answer about is left out. */
export async function askDecisions(ai: AskerOptions, rows: Asked[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>): Promise<ModelAnswer[]> {
  if (!ai.apiKey || !ai.decisionsModel || !rows.length || !categories.length) return [];
  const out: ModelAnswer[] = [];
  for (let i = 0; i < rows.length; i += 400) {
    const batch = rows.slice(i, i + 400);
    const { ok, status, data } = await askChoices({ ...ai, apiKey: ai.apiKey }, decisionsRequest(ai.decisionsModel, batch, categories, examples, history));
    if (!ok) throw new Error(`AI decisions ${status}: ${(data.text ?? JSON.stringify(data)).slice(0, 200)}`);
    const answers: any[] = Array.isArray(data.answers) ? data.answers : Object.values(data.answers ?? {});
    for (const r of batch) {
      const c = readChoice(answers.find((a) => a?.name === r.id));
      if (!c) continue;
      const pct = (p: number) => `${Math.round(p * 100)}%`;
      const reason = `${c.value} ${pct(c.p)}${c.next ? `, next ${c.next.value} ${pct(c.next.p)}` : ""}`;
      if (categories.includes(c.value)) out.push({ id: r.id, kind: "Spend", category: c.value, confidence: c.p, reason });
      // It stays a question for you (transfer, saving or a person): no recommendation.
      else if (c.value === NOT_A_PURCHASE) out.push({ id: r.id, kind: null, category: null, confidence: c.p, reason });
    }
  }
  return out;
}

/** The model step's asker: the Decisions API (calibrated probabilities) when set up, the chat model otherwise or if it fails. */
export function aiAsker(ai: AskerOptions): Asker | undefined {
  if (!ai.apiKey) return undefined;
  return async (rows, categories, examples, history, names = []) => {
    const masked = { ...ai, names: [...(ai.names ?? []), ...names] };
    let error: string | undefined;
    let answers: ModelAnswer[] = [];
    if (ai.decisionsModel) answers = await askDecisions(masked, rows, categories, examples, history).catch((e) => ((error = (e as Error).message), []));
    if (!answers.length) answers = await askModel(masked, rows, categories, examples, history);
    return { answers, error };
  };
}

const MODEL_KINDS: Kind[] = ["Spend", "Move", "Earn"];

const SYSTEM = `You file bank payments for one person (bank text is often not in English).
When a payment has a receipt or an item (what was bought, in the shop's words), that decides, not the shop's name.
For each payment pick its kind and its category from the lists given. Kind is Spend for buying something (almost always, for card payments to a shop or service), Earn for income, Move for money between the person's own accounts or savings.
confidence is the probability (0 to 1) that the person would agree with your kind and category. Give 0.9 or more only when you recognise the merchant and it clearly fits one category; give less when the name is unclear, generic, a person, or could fit two categories.
reason: one short English sentence a person can check, e.g. "Lidl is a grocery chain."`;

const ANSWER_SCHEMA = z.object({
  answers: z.array(z.object({ id: z.string(), kind: z.enum(MODEL_KINDS as [Kind, ...Kind[]]), category: z.string().nullable(), confidence: z.number(), reason: z.string() })),
});

/** Asks the model about payments it hasn't seen, with the category list and examples from your ledger. */
export async function askModel(ai: AskerOptions, rows: Asked[], categories: string[], examples: Record<string, string[]>, history: Map<string, HistoryGuess>): Promise<ModelAnswer[]> {
  if (!ai.apiKey || !rows.length) return [];
  const payload = {
    categories: categories.map((c) => ({ category: c, examples: (examples[c] ?? []).slice(0, 6) })),
    payments: rows.map((r) => ({
      id: r.id,
      bankText: bankText(r),
      receipt: bought(r),
      item: r.item ?? null,
      amountHome: r.amountHome,
      paid: r.origAmount != null && r.origCurrency ? `${r.origAmount} ${r.origCurrency}` : null,
      account: r.account,
      date: r.date,
      earlier: history.get(r.id) ? `${history.get(r.id)!.count} earlier rows from here were ${history.get(r.id)!.kind} / ${history.get(r.id)!.category ?? "-"}` : null,
    })),
  };
  const parsed = await askObject({ ...ai, apiKey: ai.apiKey }, { system: SYSTEM, content: { json: payload }, schema: ANSWER_SCHEMA, name: "filing" });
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
