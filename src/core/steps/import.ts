/**
 * Bank lines in, as facts: what the bank said, nothing decided (the rules step decides them). A line tally
 * already has (same import id, or the same line from the bank sync) is left out. A line that already carries
 * a decision (demo data, tests) keeps it, made by "import". A line you took back (rows.remove) comes in as new.
 */
import { alreadySynced, lineKey, otherNumber, writtenByHand } from "../dedupe";
import { currentOf, REMOVED, replacedId, type Core } from "../project";
import type { Change } from "../store";
import type { LedgerRow, RawRow } from "../types";
import type { StepContext } from "./context";
import { decidedRow } from "./decided-row";
import { homeCurrency, homeValue } from "../currency";
import { isDay } from "../util";

export type ImportRow = RawRow & Partial<Pick<LedgerRow, "kind" | "category" | "to" | "share" | "needsReview" | "about">>;

/** The bank lines tally knows, apart from the ones taken back. */
function known(core: Pick<Core, "facts" | "judgments">) {
  const current = currentOf(core.judgments.filter((j) => j.field === "ignore"));
  const bank = core.facts.filter((f) => f.type === "bank");
  const gone = (id: string) => current("fact", id, "ignore")?.value === REMOVED;
  return { here: bank.filter((f) => !gone(f.id)), removed: bank.filter((f) => gone(f.id)) };
}

/** Import ids of these rows that tally already has (the same line, even if the bank changed its text since). */
export function alreadyHave(core: Pick<Core, "facts" | "judgments">, rows: RawRow[]): Set<string> {
  const { here } = known(core);
  const ids = here.flatMap((x) => (x.externalId ? [x.externalId] : []));
  const keys = new Set(ids.map(lineKey));
  return new Set([...rows.filter((r) => keys.has(lineKey(r.importId))).map((r) => r.importId), ...otherNumber(rows.map((r) => r.importId), ids).keys(), ...alreadySynced(rows, here)]);
}

/** Why this line can't be kept, or null. A file or a form can hand over anything, whatever the types say. */
export function lineProblem(r: ImportRow): string | null {
  if (typeof r.importId !== "string" || !r.importId) return "it has no importId (any text that is the same each time you import this line)";
  if (!isDay(r.date)) return `date "${r.date}" is not a YYYY-MM-DD date`;
  if (!Number.isFinite(r.amount)) return `amount "${r.amount}" is not a number`;
  if (r.amountHome != null && !Number.isFinite(r.amountHome)) return `amountHome "${r.amountHome}" is not a number`;
  return null;
}

/**
 * The changes for each new line (one list per line, so a caller can save them in chunks) with its row id, and how many
 * were already there. A line you had written down by hand (`known`) becomes the bank's, with everything said about it.
 */
export function importStep(core: Core, rows: ImportRow[], ctx: Pick<StepContext, "id">): { perRow: { id: string; changes: Change[]; known?: true }[]; skipped: number } {
  const existing = alreadyHave(core, rows);
  const home = homeCurrency(core.things);
  const cats = new Set(core.things.filter((t) => t.type === "category").map((t) => t.name));
  const back = new Map(known(core).removed.filter((f) => f.externalId).map((f) => [lineKey(f.externalId!), f.id]));
  const byHand = writtenByHand(rows.filter((r) => !existing.has(r.importId) && !r.importId.startsWith("hand|")), known(core).here);
  const perRow: { id: string; changes: Change[]; known?: true }[] = [];
  for (const r of rows) {
    if (existing.has(r.importId)) continue;
    existing.add(r.importId);
    // Taken back before: a new fact all the same, so no old answer or suggestion counts for it.
    const old = back.get(lineKey(r.importId));
    const id = ctx.id();
    const data = Object.fromEntries(
      Object.entries({ bankText: r.name || "(no description)", origAmount: r.amount, origCurrency: r.currency, fee: r.fee || null, bankType: r.bankType || null, bankNotes: (!r.kind && r.notes) || null, item: r.item || null, otherAccount: r.otherAccount || null })
        .filter(([, v]) => v != null && v !== ""),
    );
    const mine = byHand.get(r.importId);
    if (mine) {
      const amount = homeValue(r, home);
      perRow.push({ id: mine.id, known: true, changes: [...(old ? [{ op: "setFact" as const, id: old, set: { externalId: replacedId(old) } }] : []), { op: "setFact", id: mine.id, set: { externalId: r.importId, date: r.date, ...(amount == null ? {} : { amount }), data: { ...mine.data, ...data, wasByHand: true } } }] });
      continue;
    }
    perRow.push({
      id,
      changes: [
        ...(old ? [{ op: "setFact" as const, id: old, set: { externalId: replacedId(old) } }] : []),
        { op: "addFact", fact: { id, type: "bank", source: "import", externalId: r.importId, account: r.account, date: r.date, amount: homeValue(r, home), currency: home, data } },
        ...(r.kind ? decidedRow(id, "import", { ...r, kind: r.kind }, cats, ctx.id) : []),
      ],
    });
  }
  return { perRow, skipped: rows.length - perRow.filter((r) => !r.known).length };
}
