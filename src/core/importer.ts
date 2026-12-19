import { parseStatement, type Bank } from "./parsers";
import { classifyRows } from "./ingest";
import { detectSource, getSource } from "../sources";
import { summarize, type Know } from "./rules";
import type { StatementBalance } from "./balances";
import type { LedgerRow } from "./types";
import type { MerchantRule } from "./merchant-rules";

/**
 * Shared bank statement import used by the curl endpoint (POST /import/:bank)
 * and the web Import page (POST /api/import/*).
 */

/**
 * Which bank (and which Revolut account) a CSV is from, read from its header and
 * rows. Returns null when it's not a statement we know.
 */
export function detectBank(fileName: string, text: string, know?: Pick<Know, "partner">): Bank | null {
  return detectSource(fileName, text, know)?.id ?? null;
}

/** What the import page calls this file: its source's label, or the source's own name for it ("Wise EUR"). */
export function statementLabel(bank: Bank, text: string, fileName = ""): string {
  const s = getSource(bank);
  return s?.doLabel?.(text, fileName) ?? s?.label ?? bank;
}

export interface PreviewRow {
  date: string;
  name: string;
  amount: number;
  currency: string;
  amountHome: number | null;
  kind: LedgerRow["kind"];
  category: string | null;
  needsReview: boolean;
  duplicate: boolean;
}

export interface StatementPreview {
  bank: Bank;
  label: string;
  from: string | null;
  to: string | null;
  total: number;
  fresh: number;
  duplicates: number;
  needsReview: number;
  closing: StatementBalance[];
  summary: ReturnType<typeof summarize>;
  rows: PreviewRow[];
}

/** Parses and classifies a statement; your merchant rules then settle rows that would need review. */
export function parseAndClassify(bank: Bank, csv: string, know: Know, rules: MerchantRule[] = []): LedgerRow[] {
  return classifyRows(parseStatement(bank, csv), know, rules).rows;
}

/** What an import would do, without writing anything. */
export function previewStatement(bank: Bank, csv: string, know: Know, existing: Set<string>, fileName = "", rules: MerchantRule[] = []): StatementPreview {
  const rows = parseAndClassify(bank, csv, know, rules);
  const fresh = rows.filter((r) => !existing.has(r.importId));
  const dates = rows.map((r) => r.date).sort();
  return {
    bank,
    label: statementLabel(bank, csv, fileName),
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    total: rows.length,
    fresh: fresh.length,
    duplicates: rows.length - fresh.length,
    needsReview: fresh.filter((r) => r.needsReview).length,
    closing: getSource(bank)?.doBalances?.(csv) ?? [],
    summary: summarize(fresh),
    rows: rows
      .map((r) => ({
        date: r.date,
        name: r.name,
        amount: r.amount,
        currency: r.currency,
        amountHome: r.amountHome,
        kind: r.kind,
        category: r.category,
        needsReview: r.needsReview,
        duplicate: existing.has(r.importId),
      }))
      .sort((a, b) => b.date.localeCompare(a.date)),
  };
}

export { daysBefore } from "./util";
