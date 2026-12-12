/**
 * Reading and writing the core model: facts, judgments and things (migrations 0009 and 0012).
 *
 * Reads load one user's whole core once per request (it is small: a few thousand judgments) and project it
 * into rows, documents, balances, debts and people. Writes are statements: a new fact, a new judgment
 * (never an update of an old one, except to undo it), or a thing. `write` runs them in one transaction and
 * forgets the cached core, so the next read sees them.
 *
 * A decision is the judgments one step made at once, sharing a `batch` id: undoing it marks them undone,
 * and whatever was decided before speaks again. No "before" values are kept: the history is the judgments.
 */
import { decide, project, type Core, type Judgment, type Maker, type State, type SubjectType, type Thing } from "../project";
import type { NewJudgment } from "../store";
import type { Db, Statement } from "./client";
import { loadCore } from "./core-store";

export interface Loaded extends State {
  core: Core;
  /** The deciding judgment for a (subject, field), or undefined. */
  current(type: SubjectType, id: string, field: string): Judgment | undefined;
  things: Thing[];
}

const cache = new WeakMap<Db, Promise<Loaded>>();

/** The user's core, projected (cached for this Db until the next `write`). */
export function load(db: Db): Promise<Loaded> {
  let p = cache.get(db);
  if (!p) {
    p = loadCore(db).then((core) => {
      const decided = decide(core.judgments);
      return { ...project(core), core, things: core.things, current: (t, id, f) => decided.get(`${t}\u0000${id}\u0000${f}`) };
    });
    p.catch(() => cache.delete(db));
    cache.set(db, p);
  }
  return p;
}

export async function write(db: Db, stmts: Statement[]): Promise<void> {
  cache.delete(db);
  if (stmts.length) await db.transaction(stmts);
  cache.delete(db);
}

export interface JudgeInput {
  subject?: SubjectType;
  id: string;
  field: string;
  /** null (or undefined) says "no value": a field taken off. */
  value: unknown;
  by: Maker;
  confidence?: number | null;
  reason?: string;
  /** Only a suggestion: decides nothing until taken. */
  proposed?: boolean;
  batch?: string | null;
}

/** One new judgment. Each gets its own clock time, so the order inside a transaction is kept. */
export const judge = ({ id, ...j }: JudgeInput): Statement => judgmentInsert({ ...j, of: id });

/** A judgment insert; the store makes the id when none is given. */
export const judgmentInsert = (j: NewJudgment): Statement => ({
  text: `insert into judgments (id, subject_type, subject_id, field, value, by, confidence, reason, proposed, batch, created_at)
         values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, clock_timestamp())`,
  params: [
    j.id ?? null,
    j.subject ?? "fact",
    j.of,
    j.field,
    JSON.stringify(j.value ?? null),
    j.by,
    j.confidence == null ? null : Math.round(j.confidence * 1000) / 1000,
    (j.reason ?? "").slice(0, 300),
    !!j.proposed,
    j.batch ?? null,
  ],
});

/** Several fields of one subject decided together (one decision). */
export const judgeFields = (base: Omit<JudgeInput, "field" | "value">, fields: Record<string, unknown>): Statement[] =>
  Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([field, value]) => judge({ ...base, field, value }));

/** Take back every judgment of a decision. */
export const undoBatch = (batch: string): Statement => ({ text: "update judgments set undone_at = clock_timestamp() where batch = $1 and undone_at is null", params: [batch] });

/** Take back one judgment. */
export const undoJudgment = (id: string): Statement => ({ text: "update judgments set undone_at = clock_timestamp() where id = $1 and undone_at is null", params: [id] });

/** The fields of a bank row as it now stands, for a judgment only when they change. */
export function changed(cur: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (v !== undefined && JSON.stringify(cur[k] ?? null) !== JSON.stringify(v ?? null)) out[k] = v;
  return out;
}

// ---------- things ----------

export const thingInsert = (t: { id?: string; type: Thing["type"]; key?: string | null; name: string; data?: Record<string, unknown>; archived?: boolean }): Statement => ({
  text: `insert into things (id, type, key, name, data, archived) values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb, $6)
         on conflict (owner_id, type, key) where key is not null do update set name = excluded.name, data = excluded.data, archived = excluded.archived, updated_at = now()`,
  params: [t.id ?? null, t.type, t.key ?? null, t.name, JSON.stringify(t.data ?? {}), !!t.archived],
});

export const thingUpdate = (id: string, set: { name?: string; data?: Record<string, unknown>; archived?: boolean }): Statement => ({
  text: "update things set name = coalesce($2, name), data = coalesce($3::jsonb, data), archived = coalesce($4, archived), updated_at = now() where id = $1",
  params: [id, set.name ?? null, set.data ? JSON.stringify(set.data) : null, set.archived ?? null],
});

export const thingsOf = (l: Pick<Loaded, "things">, type: Thing["type"]) => l.things.filter((t) => t.type === type);

/** Decisions: the judgments a step made at once, newest first. */
export interface Decision {
  id: string;
  /** The bank row the decision was about, if any. */
  txnId: string | null;
  step: Maker;
  /** Each field the decision set on the row, plus what it said about documents and people. */
  result: Record<string, any>;
  judgments: Judgment[];
  confidence: number | null;
  reason: string;
  applied: boolean;
  undone: boolean;
  at: string;
}

export function decisions(l: Loaded): Decision[] {
  const bank = new Set(l.rows.map((r) => r.id));
  const by = new Map<string, Judgment[]>();
  for (const j of l.core.judgments as (Judgment & { batch?: string | null })[]) if (j.batch) (by.get(j.batch) ?? by.set(j.batch, []).get(j.batch)!).push(j);
  return [...by]
    .map(([id, js]) => {
      const onRow = js.find((j) => j.subjectType === "fact" && bank.has(j.subjectId));
      const result: Record<string, any> = {};
      for (const j of js) {
        if (j.subjectType === "fact" && bank.has(j.subjectId)) result[j.field] = j.value;
        else if (j.subjectType === "fact" && j.field === "entry") result.link = j.subjectId;
        else if (j.subjectType === "person" && j.field === "debt") (result.debt = j.id), (result.person = j.subjectId);
      }
      const first = js[0];
      return {
        id,
        txnId: onRow?.subjectId ?? (js.find((j) => j.field === "entry")?.value as string | undefined) ?? null,
        step: first.by,
        result,
        judgments: js,
        confidence: first.confidence,
        reason: first.reason,
        applied: !first.proposed,
        undone: js.every((j) => !!j.undone),
        at: first.created,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
