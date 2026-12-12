/** Read one user's facts, judgments and things (row-level security picks the user). */
import type { Core, Fact, Judgment, Thing } from "../project";
import type { Db } from "./client";

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function loadCore(db: Db): Promise<Core> {
  const [facts, judgments, things] = await Promise.all([
    db.query("select id::text, type, source, external_id, account, date::text, amount::float8 as amount, currency, data, created_at from facts order by created_at"),
    db.query("select id::text, subject_type, subject_id, field, value, by, confidence::float8 as confidence, reason, proposed, batch::text, created_at, undone_at from judgments order by created_at"),
    db.query("select id::text, type, key, name, data, archived from things"),
  ]);
  return {
    facts: facts.map((r): Fact => ({
      id: r.id,
      type: r.type,
      source: r.source,
      externalId: r.external_id ?? null,
      account: r.account ?? null,
      date: r.date,
      amount: num(r.amount),
      currency: r.currency,
      data: r.data ?? {},
      created: iso(r.created_at)!,
    })),
    judgments: judgments.map((r): Judgment => ({
      id: r.id,
      subjectType: r.subject_type,
      subjectId: r.subject_id,
      field: r.field,
      value: r.value ?? null,
      by: r.by,
      confidence: num(r.confidence),
      reason: r.reason ?? "",
      proposed: !!r.proposed,
      created: iso(r.created_at)!,
      undone: iso(r.undone_at),
      batch: r.batch ?? null,
    })),
    things: things.map((r): Thing => ({ id: r.id, type: r.type, key: r.key ?? null, name: r.name, data: r.data ?? {}, archived: !!r.archived })),
  };
}
