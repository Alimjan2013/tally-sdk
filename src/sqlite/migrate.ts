import { now, type Db } from "./db";
import type { Schema } from "./schema";

/** The steps this database has had, or null for one tally never wrote to. Changes nothing. */
export async function stepsIn(db: Db): Promise<number | null> {
  const [there] = await db.query("select 1 from sqlite_master where type = 'table' and name = 'schema_steps'");
  return there ? (await db.query<{ n: number }>("select count(*) as n from schema_steps"))[0]!.n : null;
}

/** Brings the database up to date: each step it lacks, all or nothing. Safe to call on every start. Returns how many it ran. */
export async function migrate(db: Db, schema: Schema): Promise<number> {
  const had = await stepsIn(db);
  if (had !== null && had > schema.length) throw new Error(`This database is newer than this tally-sdk (step ${had} of ${schema.length}). Update the package.`);
  for (let step = had ?? 0; step < schema.length; step++)
    await db.batch([
      ...(step ? [] : [{ text: "create table schema_steps (step integer primary key, at text not null)" }]),
      ...schema[step]!.map((text) => ({ text })),
      { text: "insert into schema_steps (step, at) values (?, ?)", params: [step + 1, now()] },
    ]);
  return schema.length - (had ?? 0);
}
