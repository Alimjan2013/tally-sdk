/**
 * The Postgres store: Neon in the Worker, PGlite in tests or in a local folder. Each change becomes one
 * statement and `apply` runs them in one transaction. Give it a Db seen as one user (`asUser`): row-level
 * security then scopes every read and write to that user, and new rows get the user as owner.
 */
import type { Change, Store } from "../store";
import type { Db, Statement } from "./client";
import { judgmentInsert, thingInsert, thingUpdate, undoBatch, undoJudgment } from "./core";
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
    case "judge":
      return judgmentInsert(ch.judgment);
    case "undoBatch":
      return undoBatch(ch.batch);
    case "undoJudgment":
      return undoJudgment(ch.id);
    case "putThing":
      return thingInsert(ch.thing);
    case "setThing":
      return thingUpdate(ch.id, ch.set);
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
