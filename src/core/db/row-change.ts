/** How a change to a bank row becomes judgments: only the fields that changed, made by you or a step. */
import type { Txn } from "../report";
import type { Maker } from "../project";
import type { Statement } from "./client";
import { changed, judgeFields, thingInsert, type Loaded } from "./core";

/** A bank row's judged fields as they stand (the values a new judgment is compared with). */
export function fieldsOf(l: Loaded, t: Txn): Record<string, unknown> {
  return {
    kind: t.kind,
    category: t.category,
    to: t.to ?? null,
    share: t.share,
    review: t.needsReview ? true : null,
    notes: t.notes || null,
    name: t.bankName != null ? t.name : null,
    events: l.current("fact", t.id, "events")?.value ?? null,
    transfer: l.current("fact", t.id, "transfer")?.value ?? null,
  };
}

/** Judgments for the fields of a row that change (each a new judgment by `by`, in `batch` when given). */
export function setRow(l: Loaded, t: Txn, next: Record<string, unknown>, by: Maker, o: { batch?: string; confidence?: number | null; reason?: string } = {}): Statement[] {
  return judgeFields({ id: t.id, by, batch: o.batch ?? null, confidence: o.confidence, reason: o.reason }, changed(fieldsOf(l, t), next));
}

/** A row's events (trips, groups, any project) with the one of this kind swapped for `id` (or taken off). */
export function swapEvent(l: Pick<Loaded, "things">, events: string[], kind: "trip" | "group", id: string | null): string[] {
  const kindOf = (e: string) => l.things.find((t) => t.id === e)?.data.kind;
  return [...events.filter((e) => kindOf(e) !== kind), ...(id ? [id] : [])];
}

/**
 * A decided bank row as judgments: a sure one is one decision (its own batch, confidence 1), an unsure
 * one is marked for review. A category tally doesn't know yet becomes a category thing.
 */
export function decidedRow(
  id: string,
  by: Maker,
  r: { kind: string; category?: string | null; share?: number; to?: string | null; notes?: string; needsReview?: boolean; about?: string | null; sign?: number },
  cats: Set<string>,
): Statement[] {
  const sure = !r.needsReview;
  const stmts = judgeFields(
    { id, by, batch: sure ? crypto.randomUUID() : null, confidence: sure ? 1 : null, reason: sure ? (r.notes ?? "") : "" },
    {
      kind: r.kind,
      category: r.category ?? null,
      share: r.share ?? 1,
      ...(r.to ? { to: r.to } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      ...(r.needsReview ? { review: true } : {}),
      ...(r.sign === -1 ? { sign: -1 } : {}),
      ...(r.about ? { about: r.about } : {}),
    },
  );
  if (r.category && !cats.has(r.category)) (cats.add(r.category), stmts.push(thingInsert({ type: "category", key: r.category, name: r.category })));
  return stmts;
}
