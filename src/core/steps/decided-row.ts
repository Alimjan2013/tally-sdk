/** A decided bank row as changes: the judgments one step made about it, and a category thing tally didn't know yet. */
import type { Maker } from "../project";
import type { Change } from "../store";

export interface RowDecision {
  kind: string;
  category?: string | null;
  share?: number;
  to?: string | null;
  notes?: string;
  needsReview?: boolean;
  about?: string | null;
  sign?: number;
}

/**
 * A sure decision is one batch (confidence 1, undone together); an unsure one is marked for review and has
 * no batch. A category tally doesn't know yet becomes a category thing (added to `cats`).
 */
export function decidedRow(of: string, by: Maker, r: RowDecision, cats: Set<string>, newId: () => string): Change[] {
  const sure = !r.needsReview;
  const base = { of, by, batch: sure ? newId() : null, confidence: sure ? 1 : null, reason: sure ? (r.notes ?? "") : "" };
  const fields: Record<string, unknown> = {
    kind: r.kind,
    category: r.category ?? null,
    share: r.share ?? 1,
    ...(r.to ? { to: r.to } : {}),
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.needsReview ? { review: true } : {}),
    ...(r.sign === -1 ? { sign: -1 } : {}),
    ...(r.about ? { about: r.about } : {}),
  };
  const out: Change[] = Object.entries(fields).map(([field, value]) => ({ op: "judge", judgment: { ...base, field, value } }));
  if (r.category && !cats.has(r.category)) {
    cats.add(r.category);
    out.push({ op: "putThing", thing: { type: "category", key: r.category, name: r.category } });
  }
  return out;
}
