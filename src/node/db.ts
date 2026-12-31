/** SQLite in Node (`node:sqlite`, built in since Node 22.13): one file per ledger or event, or ":memory:". */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Db, SqlValue } from "../sqlite/db";

export function nodeDb(sqlite: DatabaseSync): Db {
  const prepared = new Map<string, StatementSync>();
  const run = (text: string, params: SqlValue[] = []) => {
    let s = prepared.get(text);
    if (!s) {
      if (prepared.size > 200) prepared.clear();
      prepared.set(text, (s = sqlite.prepare(text)));
    }
    return s.all(...params) as any[];
  };
  return {
    query: async (text, params) => run(text, params),
    // Nothing in here waits, so no other call can get in between.
    batch: async (statements) => {
      sqlite.exec("begin immediate");
      try {
        const out = statements.map((s) => run(s.text, s.params));
        sqlite.exec("commit");
        return out;
      } catch (e) {
        if (sqlite.isTransaction) sqlite.exec("rollback");
        throw e;
      }
    },
  };
}
