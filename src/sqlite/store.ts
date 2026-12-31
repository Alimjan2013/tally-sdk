/**
 * The store that keeps data: one ledger in one SQLite database. Each change becomes one statement and `apply` runs them
 * in one transaction. The last core is kept in memory and used while the ledger's version says nothing was written since.
 */
import type { Core, Fact, Judgment, Thing } from "../core/project";
import { Changed, type Change, type GroupsIO, type Store } from "../core/store";
import { json, parsed, type Db, type SqlValue, type Statement } from "./db";

const toFact = (r: any): Fact => ({ id: r.id, type: r.type, source: r.source, externalId: r.external_id, account: r.account, date: r.date, amount: r.amount, currency: r.currency, data: parsed(r.data), created: r.created_at });
const toJudgment = (r: any): Judgment => ({
  id: r.id, subjectType: r.subject_type, subjectId: r.subject_id, field: r.field, value: parsed(r.value), by: r.by,
  confidence: r.confidence, reason: r.reason, proposed: !!r.proposed, created: r.created_at, undone: r.undone_at, batch: r.batch,
});
const toThing = (r: any): Thing => ({ id: r.id, type: r.type, key: r.key, name: r.name, data: parsed(r.data), archived: !!r.archived });

function setFact(id: string, set: Extract<Change, { op: "setFact" }>["set"]): Statement | null {
  const cols: [string, SqlValue][] = [];
  if (set.externalId !== undefined) cols.push(["external_id", set.externalId]);
  if (set.date !== undefined) cols.push(["date", set.date]);
  if (set.amount !== undefined) cols.push(["amount", set.amount]);
  if (set.data !== undefined) cols.push(["data", json(set.data)]);
  return cols.length ? { text: `update facts set ${cols.map(([c]) => `${c} = ?`).join(", ")} where id = ?`, params: [...cols.map(([, v]) => v), id] } : null;
}

function statementFor(ch: Change, at: string): Statement | null {
  switch (ch.op) {
    case "addFact": {
      const f = ch.fact;
      return {
        text: "insert into facts (id, type, source, external_id, account, date, amount, currency, data, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [f.id, f.type, f.source, f.externalId ?? null, f.account ?? null, f.date, f.amount, f.currency, json(f.data ?? {}), at],
      };
    }
    case "setFact":
      return setFact(ch.id, ch.set);
    case "judge": {
      const j = ch.judgment;
      return {
        text: "insert into judgments (id, subject_type, subject_id, field, value, by, confidence, reason, proposed, batch, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [
          j.id ?? crypto.randomUUID(), j.subject ?? "fact", j.of, j.field, json(j.value), j.by,
          j.confidence == null ? null : Math.round(j.confidence * 1000) / 1000, (j.reason ?? "").slice(0, 300), j.proposed ? 1 : 0, j.batch ?? null, at,
        ],
      };
    }
    case "undoBatch":
      return { text: "update judgments set undone_at = ? where batch = ? and undone_at is null", params: [at, ch.batch] };
    case "undoJudgment":
      return { text: "update judgments set undone_at = ? where id = ? and undone_at is null", params: [at, ch.id] };
    case "putThing": {
      const t = ch.thing;
      return {
        text: `insert into things (id, type, key, name, data, archived) values (?, ?, ?, ?, ?, ?)
               on conflict (type, key) where key is not null do update set name = excluded.name, data = excluded.data, archived = excluded.archived`,
        params: [t.id ?? crypto.randomUUID(), t.type, t.key ?? null, t.name, json(t.data ?? {}), t.archived ? 1 : 0],
      };
    }
    case "setThing": {
      const s = ch.set;
      return {
        text: "update things set name = coalesce(?, name), data = coalesce(?, data), archived = coalesce(?, archived) where id = ?",
        params: [s.name ?? null, s.data ? json(s.data) : null, s.archived === undefined ? null : s.archived ? 1 : 0, ch.id],
      };
    }
    case "removeThing":
      return { text: "delete from things where id = ?", params: [ch.id] };
  }
}

const VERSION: Statement = { text: "select version from ledger" };

/** A store on this database, which `openLedger` (./ledger.ts) has brought up to date. */
export function sqliteStore(db: Db, groups?: GroupsIO): Store {
  let last: { version: number; core: Core } | undefined;
  /** The version each core was read at. */
  const versions = new WeakMap<Core, number>();
  return {
    groups,
    async load() {
      const [r] = await db.query<{ version: number }>(VERSION.text);
      if (last?.version === r!.version) return last.core;
      const [version, facts, judgments, things] = await db.batch([VERSION, { text: "select * from facts order by seq" }, { text: "select * from judgments order by seq" }, { text: "select * from things order by seq" }]);
      const core = freezeInTests({ facts: facts!.map(toFact), judgments: judgments!.map(toJudgment), things: things!.map(toThing) });
      last = { version: version![0].version, core };
      versions.set(core, last.version);
      return core;
    },
    async apply(changes, seen) {
      const at = new Date().toISOString();
      const from = !seen ? null : "version" in seen ? Number(seen.version) : versions.get(seen);
      if (from === undefined) throw new Error("apply: that core was not loaded by this store");
      const turn: Statement =
        from === null
          ? { text: "update ledger set version = version + 1 returning version" }
          : // Null where it moved on, which the column doesn't take: everything after it is off too.
            { text: "update ledger set version = case when version = ? then version + 1 end returning version", params: [from] };
      try {
        const [now] = await db.batch([turn, ...changes.map((c) => statementFor(c, at)).filter((s): s is Statement => !!s)]);
        return { version: String(now![0].version) };
      } catch (e) {
        const text = (e as Error).message;
        if (/ledger\.version/.test(text)) throw new Changed();
        if (/judgments_one_person_per_row/.test(text)) throw new Error("This payment is on someone's balance already.");
        throw e;
      }
    },
  };
}

/** Tests set this (test/helpers/setup.ts): a core is shared by everyone who loads it, so nothing may change it in place. */
function freezeInTests<T>(o: T): T {
  if (!(globalThis as { __tallyFreezeCore?: boolean }).__tallyFreezeCore) return o;
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object" || Object.isFrozen(x)) return;
    Object.freeze(x);
    for (const v of Object.values(x)) walk(v);
  };
  walk(o);
  return o;
}
