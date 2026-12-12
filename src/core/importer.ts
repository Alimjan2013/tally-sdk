import { parseCsv } from "./csv";
import { parseStatement, type Bank } from "./parsers";
import { classifyRows } from "./ingest";
import { detectSource } from "../sources";
import { summarize, type Know } from "./rules";
import { statementBalances, type StatementBalance } from "./balances";
import type { LedgerRow } from "./types";
import type { MerchantRule } from "./merchant-rules";

/**
 * Shared bank statement import used by the curl endpoint (POST /import/:bank)
 * and the web Import page (POST /api/import/*).
 */

export const BANK_LABELS: Record<Bank, string> = {
  revolut: "Revolut",
  "revolut-joint": "Revolut Joint",
  wise: "Wise",
  spankki: "S-Pankki",
};

/**
 * Which bank (and which Revolut account) a CSV is from, read from its header and
 * rows. Returns null when it's not a statement we know.
 */
export function detectBank(fileName: string, text: string, know?: Pick<Know, "partner">): Bank | null {
  return detectSource(fileName, text, know)?.id ?? null;
}

/** "Wise EUR", "Revolut Joint", ... */
export function statementLabel(bank: Bank, text: string, fileName = ""): string {
  if (bank !== "wise") return BANK_LABELS[bank];
  const cur = parseCsv(text).find((r) => r["Currency"])?.["Currency"] ?? fileName.match(/_([A-Z]{3})_/)?.[1];
  return cur ? `Wise ${cur}` : "Wise";
}

export interface PreviewRow {
  date: string;
  name: string;
  amount: number;
  currency: string;
  amountEur: number | null;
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
    closing: statementBalances(bank, csv),
    summary: summarize(fresh),
    rows: rows
      .map((r) => ({
        date: r.date,
        name: r.name,
        amount: r.amount,
        currency: r.currency,
        amountEur: r.amountEur,
        kind: r.kind,
        category: r.category,
        needsReview: r.needsReview,
        duplicate: existing.has(r.importId),
      }))
      .sort((a, b) => b.date.localeCompare(a.date)),
  };
}

export { daysBefore } from "./util";
