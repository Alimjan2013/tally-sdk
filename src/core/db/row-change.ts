/** How a change to a bank row becomes judgments: only the fields that changed, made by you or a step. */
import type { Txn } from "../report";
import type { Maker } from "../project";
import type { Change } from "../store";
import { type Loaded } from "./core";
import { changed, judgeFields } from "../view";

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
export function setRow(l: Loaded, t: Txn, next: Record<string, unknown>, by: Maker, o: { batch?: string; confidence?: number | null; reason?: string } = {}): Change[] {
  return judgeFields({ id: t.id, by, batch: o.batch ?? null, confidence: o.confidence, reason: o.reason }, changed(fieldsOf(l, t), next));
}

/** A row's events (trips, groups, any project) with the one of this kind swapped for `id` (or taken off). */
export function swapEvent(l: Pick<Loaded, "things">, events: string[], kind: "trip" | "group", id: string | null): string[] {
  const kindOf = (e: string) => l.things.find((t) => t.id === e)?.data.kind;
  return [...events.filter((e) => kindOf(e) !== kind), ...(id ? [id] : [])];
}
