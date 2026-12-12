/**
 * The one way tally decides. Facts come in from outside (bank lines, receipts, balance readings) and nothing
 * is decided where they come in. Then each step reads your data and writes judgments, in this order:
 *
 *   value      EUR values for lines in another currency, from your conversions into it (core/fx.ts)
 *   rules      your row rules, then your merchant rules, for bank lines nobody has decided yet
 *   transfers  the two sides of a move between your accounts; savings and settlements with no other side
 *   receipts   waiting receipts, invoices and bookings onto their bank line
 *   settle     money in that pays back someone who owes you
 *   model      rows still open: your earlier rows first, then the model
 *   recurring  subscriptions and fixed costs
 *
 * Every step works on what the steps before it decided, and each one's result (or its error) is reported:
 * a step that fails never stops the next one, and nothing is dropped without saying so.
 */
import { daysBefore } from "./util";
import { judge, load, thingsOf, write } from "./db/core";
import { decidedRow } from "./db/row-change";
import type { Db, Statement } from "./db/client";
import type { NeonStore } from "./db/neon-store";
import { knowFrom } from "./know";
import { merchantRulesOf } from "./merchant-rules";
import { decideBankRow, rawOf } from "./rules";
import { settleRepayments } from "./debts";
import { valueForeignRows } from "./fx";
import { classifyOpen, detectRecurring, type AiOptions } from "./engine/engine";

export const STEPS = ["value", "rules", "transfers", "receipts", "settle", "model", "recurring"] as const;
export type StepName = (typeof STEPS)[number];

export interface PipelineOptions {
  today?: string;
  /** Transfers are matched from this day on (default: 60 days back). */
  from?: string | null;
  ai?: AiOptions;
  /** Only these steps (always in the pipeline's order). */
  steps?: readonly StepName[];
}

const failed = (e: unknown) => ({ error: (e as Error).message });

export async function runPipeline(store: NeonStore, o: PipelineOptions = {}): Promise<Partial<Record<StepName, unknown>>> {
  const today = o.today ?? new Date().toISOString().slice(0, 10);
  const from = o.from ?? daysBefore(today, 60);
  const run: Record<StepName, () => Promise<unknown>> = {
    value: () => valueForeignRows(store.db),
    rules: () => decideNewRows(store.db),
    transfers: () => store.matchTransfers(from, false),
    receipts: () => store.linkWaitingReceipts(),
    settle: () => settleRepayments(store.db, today),
    model: () => classifyOpen(store.db, o.ai ?? {}, { today }),
    recurring: () => detectRecurring(store.db, today),
  };
  const want = new Set(o.steps ?? STEPS);
  const out: Partial<Record<StepName, unknown>> = {};
  for (const name of STEPS) if (want.has(name)) out[name] = await run[name]().catch(failed);
  return out;
}

/**
 * The rules step: every bank line nobody has decided yet gets what your rules say, as one decision of "rule"
 * (or only a guess, needing review, when no rule was sure). A line your rules say is not yours is left out.
 */
export async function decideNewRows(db: Db) {
  const l = await load(db);
  const know = knowFrom(l.things);
  const merchant = merchantRulesOf(l);
  const open = l.core.facts.filter((f) => f.type === "bank" && !l.current("fact", f.id, "kind") && !l.current("fact", f.id, "ignore"));
  const cats = new Set(thingsOf(l, "category").map((t) => t.name));
  const out = { decided: 0, skipped: 0, byRules: 0, needsReview: 0 };
  const perRow: Statement[][] = [];
  for (const f of open) {
    const stmts: Statement[] = [];
    perRow.push(stmts);
    const d = decideBankRow(rawOf(f, l.current("fact", f.id, "eur")?.value), know, merchant);
    if ("skip" in d) {
      out.skipped++;
      stmts.push(judge({ id: f.id, field: "ignore", value: true, by: "rule", batch: crypto.randomUUID(), confidence: 1, reason: d.reason }));
      continue;
    }
    const r = d.row;
    out.decided++;
    if (r.byRule) out.byRules++;
    if (r.needsReview) out.needsReview++;
    stmts.push(...decidedRow(f.id, "rule", { ...r, sign: d.sign }, cats));
  }
  // In chunks of rows: a row's decision is never split, and a failed chunk is simply decided on the next run.
  for (let i = 0; i < perRow.length; i += 100) await write(db, perRow.slice(i, i + 100).flat());
  return out;
}
