/**
 * The Postgres store: Neon in the Worker, PGlite in tests or in a local folder. Each change becomes one
 * statement and `apply` runs them in one transaction. Give it a Db seen as one user (`asUser`): row-level
 * security then scopes every read and write to that user, and new rows get the user as owner.
 */
import type { Change, Store } from "../store";
import type { Db, Statement } from "./client";
import { loadCore } from "./core-store";

function setFact(id: string, set: Extract<Change, { op: "setFact" }>["set"]): Statement | null {
  const cols: string[] = [];
  const params: unknown[] = [id];
  const put = (col: string, v: unknown, cast = "") => (params.push(v), cols.push(`${col} = $${params.length}${cast}`));
  if (set.date !== undefined) put("date", set.date, "::date");
  if (set.amount !== undefined) put("amount", set.amount);
  if (set.data !== undefined) put("data", JSON.stringify(set.data), "::jsonb");
  return cols.length ? { text: `update facts set ${cols.join(", ")}, updated_at = now() where id = $1`, params } : null;
}

/** The statement for one change. */
export function changeStatement(ch: Change): Statement | null {
  switch (ch.op) {
    case "addFact": {
      const f = ch.fact;
      return {
        text: "insert into facts (id, type, source, external_id, account, date, amount, currency, data) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)",
        params: [f.id, f.type, f.source, f.externalId ?? null, f.account ?? null, f.date, f.amount, f.currency, JSON.stringify(f.data ?? {})],
      };
    }
    case "setFact":
      return setFact(ch.id, ch.set);
    case "judge": {
      // Each judgment gets its own clock time, so the order inside a transaction is kept.
      const j = ch.judgment;
      return {
        text: `insert into judgments (id, subject_type, subject_id, field, value, by, confidence, reason, proposed, batch, created_at)
               values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, clock_timestamp())`,
        params: [
          j.id ?? null, j.subject ?? "fact", j.of, j.field, JSON.stringify(j.value ?? null), j.by,
          j.confidence == null ? null : Math.round(j.confidence * 1000) / 1000, (j.reason ?? "").slice(0, 300), !!j.proposed, j.batch ?? null,
        ],
      };
    }
    case "undoBatch":
      return { text: "update judgments set undone_at = clock_timestamp() where batch = $1 and undone_at is null", params: [ch.batch] };
    case "undoJudgment":
      return { text: "update judgments set undone_at = clock_timestamp() where id = $1 and undone_at is null", params: [ch.id] };
    case "putThing": {
      const t = ch.thing;
      return {
        text: `insert into things (id, type, key, name, data, archived) values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb, $6)
               on conflict (owner_id, type, key) where key is not null do update set name = excluded.name, data = excluded.data, archived = excluded.archived, updated_at = now()`,
        params: [t.id ?? null, t.type, t.key ?? null, t.name, JSON.stringify(t.data ?? {}), !!t.archived],
      };
    }
    case "setThing": {
      const s = ch.set;
      return {
        text: "update things set name = coalesce($2, name), data = coalesce($3::jsonb, data), archived = coalesce($4, archived), updated_at = now() where id = $1",
        params: [ch.id, s.name ?? null, s.data ? JSON.stringify(s.data) : null, s.archived ?? null],
      };
    }
    case "removeThing":
      return { text: "delete from things where id = $1", params: [ch.id] };
  }
}

export const changeStatements = (changes: Change[]): Statement[] => changes.map(changeStatement).filter((s): s is Statement => !!s);

export function postgresStore(db: Db): Store {
  return {
    load: () => loadCore(db),
    apply: async (changes) => {
      const stmts = changeStatements(changes);
      if (stmts.length) await db.transaction(stmts);
    },
  };
}
