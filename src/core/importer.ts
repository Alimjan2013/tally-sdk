import { classifyRows } from "./ingest";
import { getSource } from "../sources";
import type { Know } from "./rules";
import type { StatementBalance } from "./balances";
import type { LedgerRow, RawRow } from "./types";
import type { MerchantRule } from "./merchant-rules";

/** What the import page calls this file: its source's label, or the source's own name for it ("Wise EUR"). */
export function statementLabel(bank: string, text: string, fileName = ""): string {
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
  bank: string;
  label: string;
  from: string | null;
  to: string | null;
  total: number;
  fresh: number;
  duplicates: number;
  needsReview: number;
  closing: StatementBalance[];
  rows: PreviewRow[];
}

/** What an import of these lines, read from the statement `csv`, would do, without writing anything. */
export function previewLines(bank: string, raw: RawRow[], csv: string, know: Know, existing: Set<string>, fileName = "", rules: MerchantRule[] = []): StatementPreview {
  const { rows } = classifyRows(raw, know, rules);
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
