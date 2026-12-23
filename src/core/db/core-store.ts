/** Read one user's facts, judgments and things (row-level security picks the user): all of them, or what changed. */
import type { Core, Fact, Judgment, Thing } from "../project";
import type { Db } from "./client";
import { STAMP_SQL } from "./stamp";

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

const FACTS = "select id::text, type, source, external_id, account, date::text, amount::float8 as amount, currency, data, created_at from facts";
const JUDGMENTS = "select id::text, subject_type, subject_id, field, value, by, confidence::float8 as confidence, reason, proposed, batch::text, created_at, undone_at from judgments";
const THINGS = "select id::text, type, key, name, data, archived from things";

const toFact = (r: any): Fact => ({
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
});
const toJudgment = (r: any): Judgment => ({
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
});
const toThing = (r: any): Thing => ({ id: r.id, type: r.type, key: r.key ?? null, name: r.name, data: r.data ?? {}, archived: !!r.archived });

export async function loadCore(db: Db): Promise<Core> {
  const [facts, judgments, things] = await Promise.all([db.query(`${FACTS} order by created_at`), db.query(`${JUDGMENTS} order by created_at`), db.query(THINGS)]);
  return { facts: facts.map(toFact), judgments: judgments.map(toJudgment), things: things.map(toThing) };
}

/** A core and the stamp it was read at (read before the core, so a core is never older than its stamp says). */
export interface Stamped {
  core: Core;
  stamp: string;
  /** When, by the database's clock. */
  at: string;
}

const CLOCK = "select now()::text as at";

/**
 * The core as it is now. The database's answers are paid for by the byte, and a whole core is a few MB while a
 * change is a few rows: so with the core of an earlier read, only what changed since then is read. Nothing changed: the
 * same core comes back. `stamp`: the stamp now, when the caller has just read it.
 */
export async function loadSince(db: Db, before?: Stamped | null, stamp?: string): Promise<Stamped> {
  stamp ??= (await db.query<{ v: string }>(STAMP_SQL))[0]!.v;
  if (before?.stamp === stamp) return before;
  const changed = before && (await changedSince(db, before, stamp));
  if (changed) return changed;
  const [[clock], core] = await Promise.all([db.query<{ at: string }>(CLOCK), loadCore(db)]);
  return { core, stamp, at: clock!.at };
}

/** Rows are read again from this long before the last read: a slow transaction can commit rows dated a little earlier. */
const OVERLAP = "interval '2 minutes'";

/** How many facts and judgments there are, and the version, from a stamp (stamp.ts). */
function countsOf(stamp: string) {
  const [version, facts = "", judgments = ""] = stamp.split("|");
  return { version, facts: parseInt(facts), judgments: parseInt(judgments) };
}

/** `before` with the rows written since put in, or null when that doesn't add up to the core at `stamp` (rows were deleted): then all of it is read. */
async function changedSince(db: Db, before: Stamped, stamp: string): Promise<Stamped | null> {
  const now = countsOf(stamp);
  if (countsOf(before.stamp).version !== now.version) return null;
  const params = [before.at];
  const since = `$1::timestamptz - ${OVERLAP}`;
  const [clock, facts, judgments, things] = await db.batch([
    { text: CLOCK },
    { text: `${FACTS} where updated_at >= ${since} order by created_at`, params },
    { text: `${JUDGMENTS} where created_at >= ${since} or undone_at >= ${since} order by created_at`, params },
    // A few dozen rows, and the ones you remove are really deleted: always all of them.
    { text: THINGS },
  ]);
  const core = { facts: merge(before.core.facts, facts!.map(toFact)), judgments: merge(before.core.judgments, judgments!.map(toJudgment)), things: things!.map(toThing) };
  return core.facts.length === now.facts && core.judgments.length === now.judgments ? { core, stamp, at: clock![0].at } : null;
}

/** A new list, oldest first like the whole read: a row we had is replaced where it stood. */
function merge<T extends { id: string; created: string }>(had: T[], read: T[]): T[] {
  const fresh = new Map(read.map((r) => [r.id, r]));
  const out = had.map((r) => {
    const f = fresh.get(r.id);
    fresh.delete(r.id);
    return f ?? r;
  });
  return [...out, ...fresh.values()].sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
}
