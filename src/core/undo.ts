/** What may be taken back or changed, and what something else rests on by now. Pure. */
import { entriesOn } from "./debts";
import { REMOVED, replacedId } from "./project";
import type { Txn } from "./report";
import type { Change } from "./store";
import { undoBatch, viewOf, type Loaded } from "./view";

/**
 * A row's share and kind also say what someone owes you, when it is split, lent or a repayment (core/ops/debts.ts).
 * Changing one here would leave the other behind, so that is refused, with where to change both.
 */
export function keepsDebts(l: Loaded, t: Txn, patch: Partial<Pick<Txn, "kind" | "to" | "share">>) {
  const entries = entriesOn(l, t.id);
  if (!entries.length) return;
  const kind = patch.kind !== undefined && patch.kind !== t.kind;
  const to = patch.to !== undefined && (patch.to ?? null) !== (t.to ?? null);
  const share = patch.share !== undefined && Math.abs(patch.share - t.share) > 1e-9;
  if (!kind && !to && !share) return;
  const who = [...new Set(entries.map((j) => l.people.find((p) => p.id === j.subjectId)?.name ?? "someone"))].join(" and ");
  throw new Error(
    entries.some((j) => j.value.kind === "split")
      ? `This payment is split with ${who}. Change or remove the split first, so what they owe stays right.`
      : `This payment is part of what ${who} and you owe each other. Take it off their balance first.`,
  );
}

const inBatches = (batches: readonly string[]) => (j: { batch?: string | null; undone: string | null }) => !!j.batch && batches.includes(j.batch) && !j.undone;

/** The ledger as it would be with these decisions taken back. */
export function without(l: Loaded, batches: readonly string[]): Loaded {
  const goes = inBatches(batches);
  return viewOf({ ...l.core, judgments: l.core.judgments.map((j) => (goes(j) ? { ...j, undone: j.created } : j)) });
}

/** The same for taking a decision back: a split made after it rests on the share and kind it gave the row. */
export function undoKeepsDebts(l: Loaded, batches: readonly string[], fields: ("kind" | "to" | "share")[] = ["kind", "to", "share"]) {
  const goes = inBatches(batches);
  const about = new Set(l.core.judgments.filter((j) => goes(j) && j.subjectType === "fact" && (fields as string[]).includes(j.field)).map((j) => j.subjectId));
  // A split divides the bill by whose cost it was, so that answer can't go from under it.
  for (const j of l.core.judgments) if (goes(j) && j.field === "whose" && entriesOn(l, j.subjectId).length) keepsDebts(l, l.rows.find((r) => r.id === j.subjectId)!, { share: -1 });
  if (![...about].some((id) => entriesOn(l, id).length)) return;
  const after = without(l, batches);
  for (const t of l.rows) {
    const then = about.has(t.id) ? after.rows.find((r) => r.id === t.id) : undefined;
    if (then) keepsDebts(after, t, Object.fromEntries(fields.map((f) => [f, then[f]])));
  }
}

/**
 * What the model answered about a payment since this document was put on it: that answer rests on the document, so it
 * goes when the document goes. Not on a payment that is split: what people owe rests on the answer by then.
 */
export function restsOnDocument(l: Loaded, docId: string): string[] {
  const entry = l.current("fact", docId, "entry");
  const row = entry?.value;
  if (typeof row !== "string" || entriesOn(l, row).length) return [];
  const model = l.core.judgments.filter((j) => j.by === "model" && j.subjectId === row && j.batch && !j.undone && j.created > entry!.created);
  // You changed it since: your answer stands, and so does what it was given on top of.
  if (l.core.judgments.some((j) => j.subjectId === row && j.by === "you" && !j.undone && model.some((m) => j.created > m.created))) return [];
  return [...new Set(model.map((j) => j.batch!))];
}

/** Take back the decisions someone asked to undo, together. Lines taken back can't return once something else has their place. */
export function undoOf(l: Loaded, batches: readonly string[]): Change[] {
  const back = l.core.judgments.filter((j) => !!j.batch && batches.includes(j.batch) && j.field === "ignore" && j.value === REMOVED && !j.undone).map((j) => j.subjectId);
  if (back.length) {
    const facts = new Map(l.core.facts.map((f) => [f.id, f]));
    if (back.some((id) => facts.get(id)?.externalId === replacedId(id))) throw new Error("These lines were imported again, so taking them back can't be undone.");
    const pairOf = (id: string) => l.current("fact", id, "transfer")?.value;
    const paired = new Set(l.rows.map((r) => pairOf(r.id)).filter(Boolean));
    if (back.some((id) => paired.has(pairOf(id)))) throw new Error("The other side of a transfer among these lines belongs to another line now, so taking them back can't be undone.");
  }
  undoKeepsDebts(l, batches);
  return batches.map(undoBatch);
}
