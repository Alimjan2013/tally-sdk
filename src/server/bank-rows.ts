/**
 * The one way bank rows get into tally, whatever brought them (a CSV statement, a bank sync, the preview):
 * save the lines as facts, save the statement's closing balances, then run the pipeline (core/pipeline.ts),
 * which decides them. Nothing is decided here.
 *
 * The UI calls the two halves on separate requests (one file per request keeps each small): `ingestRows`
 * saves a file and runs the rules step, `linkImported` runs the rest. Bank sync and the CSV endpoint call `ingest`.
 */
import { daysBefore } from "../core/util";
import type { StatementBalance } from "../core/balances";
import type { MerchantRule } from "../core/merchant-rules";
import { decideBankRow, summarize, type Know } from "../core/rules";
import { recordSteps, recordUnread } from "../sqlite/alerts";
import type { LedgerStore } from "../sqlite/ledger";
import { runPipeline, type PipelineOptions, type StepName } from "../core/pipeline";
import type { LedgerRow, RawRow } from "../core/types";

export interface IngestDeps {
  store: LedgerStore;
  /** The model, for the pipeline's model step. */
  ask?: PipelineOptions["ask"];
}

const failed = (e: unknown) => ({ error: (e as Error).message });

/** What your rules would make of these lines (the import preview and the import's summary): the same decision the rules step writes. */
export function classifyRows(raw: RawRow[], know: Know, rules: MerchantRule[] = []): { rows: LedgerRow[]; applied: number } {
  const rows = raw.flatMap((r) => {
    const d = decideBankRow(r, know, rules);
    return "skip" in d ? [] : [d.sign === -1 ? { ...d.row, amount: -r.amount, amountHome: d.row.amountHome === null ? null : -d.row.amountHome } : d.row];
  });
  return { rows, applied: rows.filter((r) => r.byRule).length };
}

/** First half: save the lines and the statement's closing balances, then decide them by your rules. With dryRun nothing is written. */
export async function ingestRows(deps: IngestDeps, raw: RawRow[], opts: { closing?: StatementBalance[]; dryRun?: boolean } = {}) {
  const closing = opts.closing ?? [];
  const from = raw.map((r) => r.date).sort()[0] ?? null;
  if (opts.dryRun) {
    const l = await deps.store.know();
    const { rows, applied } = classifyRows(raw, l, await deps.store.rules.list());
    return { summary: { ...summarize(rows), byRules: applied }, rows, closingBalances: closing, from };
  }
  const result = await deps.store.import(raw);
  await recordUnread(deps.store.db, result.unread);
  // The statement's closing balance becomes a balance snapshot (Revolut and Wise have one).
  const balances: unknown = closing.length ? await deps.store.balances.fromStatement(closing).catch(failed) : null;
  const { rules } = await recordSteps(deps.store.db, await runPipeline(deps.store.store, { fetch: deps.store.fetch, steps: ["value", "rules"] }));
  return { summary: rules, ...result, balances, from };
}

/** Second half: the rest of the pipeline, matching transfers from a few days before `from`. */
export async function linkImported(deps: IngestDeps, from: string | null, opts: { engine?: boolean } = {}) {
  // A line with no exchange rate at the import gets another try. The other side of a transfer can be a few days earlier. The model, settle-up and recurring steps only run when rows came in.
  const steps: StepName[] = ["value", "rules", ...(from ? (["transfers"] as const) : []), "receipts", ...(opts.engine === false ? [] : (["groups", "settle", "model", "recurring"] as const))];
  const db = deps.store.db;
  return recordSteps(db, await runPipeline(deps.store.store, { fetch: deps.store.fetch, from: from ? daysBefore(from, 5) : null, ask: deps.ask, steps }));
}

/** Both halves. */
export async function ingest(deps: IngestDeps, raw: RawRow[], opts: { closing?: StatementBalance[]; dryRun?: boolean } = {}) {
  const first = await ingestRows(deps, raw, opts);
  if (opts.dryRun) return first;
  const { from, ...saved } = first;
  const linked = await linkImported(deps, from, { engine: "created" in saved && !!saved.created });
  return { ...saved, ...linked };
}
