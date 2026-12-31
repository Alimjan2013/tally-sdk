/** The SQLite database inside a Durable Object. Its statements don't wait for anything, so no other request gets in between. */
import type { Db, SqlValue } from "../sqlite/db";

export function durableDb(storage: DurableObjectStorage): Db {
  const run = (text: string, params: SqlValue[] = []) => storage.sql.exec(text, ...params).toArray() as any[];
  return {
    query: async (text, params) => run(text, params),
    batch: async (statements) => storage.transactionSync(() => statements.map((s) => run(s.text, s.params))),
  };
}
