import type { Db } from "./db";

/** Takes everything out of a ledger, for the demo: it starts again every day. Its version goes on, so nothing kept in memory is taken for the new books. */
export async function emptied(db: Db): Promise<void> {
  const tables = await db.query<{ name: string }>("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '\\_%' escape '\\' and name not in ('ledger', 'jobs', 'schema_steps')");
  await db.batch([...tables.map(({ name }) => ({ text: `delete from "${name}"` })), { text: "update ledger set version = version + 1" }]);
}
