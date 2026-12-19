/**
 * Bank lines in, as facts: what the bank said, nothing decided (the rules step decides them). A line tally
 * already has (same import id, or the same line from the bank sync) is left out. A line that already carries
 * a decision (demo data, tests) keeps it, made by "import".
 */
import { alreadySynced, lineKey } from "../dedupe";
import type { Core } from "../project";
import type { Change } from "../store";
import type { LedgerRow, RawRow } from "../types";
import type { StepContext } from "./context";
import { decidedRow } from "./decided-row";
import { homeCurrency, homeValue } from "../currency";

export type ImportRow = RawRow & Partial<Pick<LedgerRow, "kind" | "category" | "to" | "share" | "needsReview" | "about">>;

/** Import ids of these rows that tally already has (the same line, even if the bank changed its text since). */
export function alreadyHave(core: Pick<Core, "facts">, rows: RawRow[]): Set<string> {
  const keys = new Set(core.facts.filter((x) => x.type === "bank" && x.externalId).map((x) => lineKey(x.externalId!)));
  return new Set([...rows.filter((r) => keys.has(lineKey(r.importId))).map((r) => r.importId), ...alreadySynced(rows, core.facts)]);
}

/** The changes for each new line (one list per line, so a caller can save them in chunks), and how many were already there. */
export function importStep(core: Core, rows: ImportRow[], ctx: Pick<StepContext, "id">): { perRow: Change[][]; skipped: number } {
  const existing = alreadyHave(core, rows);
  const home = homeCurrency(core.things);
  const cats = new Set(core.things.filter((t) => t.type === "category").map((t) => t.name));
  const perRow: Change[][] = [];
  for (const r of rows) {
    if (existing.has(r.importId)) continue;
    existing.add(r.importId);
    const id = ctx.id();
    const data = Object.fromEntries(
      Object.entries({ bankText: r.name || "(no description)", origAmount: r.amount, origCurrency: r.currency, fee: r.fee || null, bankType: r.bankType || null, bankNotes: (!r.kind && r.notes) || null })
        .filter(([, v]) => v != null && v !== ""),
    );
    perRow.push([
      { op: "addFact", fact: { id, type: "bank", source: "import", externalId: r.importId, account: r.account, date: r.date, amount: homeValue(r, home), currency: home, data } },
      ...(r.kind ? decidedRow(id, "import", { ...r, kind: r.kind }, cats, ctx.id) : []),
    ]);
  }
  return { perRow, skipped: rows.length - perRow.length };
}
