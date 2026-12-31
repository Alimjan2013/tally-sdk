/**
 * A copy of one ledger or one shared event as text, and the way back. Cloudflare can take a database back up to 30 days;
 * this is for what that can't do: an older day, another object, another platform. Nothing here is Cloudflare's own.
 *
 * One JSON value a line: what it is, then for each table its name and columns followed by its rows, then how many rows
 * there were, so a file that was cut off is never loaded.
 */
import type { Files } from "../server/platform";
import type { Db, SqlValue, Statement } from "./db";
import { migrate, stepsIn } from "./migrate";
import type { Schema } from "./schema";

const FORMAT = 1;
const DAYS_KEPT = 35;

interface Head {
  tally: number;
  id: string;
  /** The steps its tables had (schema.ts). */
  steps: number;
  at: string;
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** The tables, parents before the tables that refer to them. Not SQLite's own, nor what the platform keeps beside them: those start with "_". */
const tablesIn = async (db: Db) =>
  (await db.query<{ name: string }>("select name from sqlite_master where type = 'table' and name not glob 'sqlite_*' and name not glob '_*' order by rowid")).map((t) => t.name);

/** Everything in this database as it is at one moment, or null when tally never wrote to it. */
export async function dumpLedger(db: Db, id: string, now = new Date()): Promise<string | null> {
  if ((await stepsIn(db)) === null) return null;
  const tables = await tablesIn(db);
  const rows = await db.batch(tables.map((t) => ({ text: `select * from ${quoted(t)}` })));
  const steps = rows[tables.indexOf("schema_steps")]!.length;
  const out = [JSON.stringify({ tally: FORMAT, id, steps, at: now.toISOString() } satisfies Head)];
  let n = 0;
  tables.forEach((table, i) => {
    if (table === "schema_steps" || !rows[i]!.length) return;
    const columns = Object.keys(rows[i]![0]);
    out.push(JSON.stringify({ table, columns }));
    for (const r of rows[i]!) out.push(JSON.stringify(columns.map((c) => r[c])));
    n += rows[i]!.length;
  });
  out.push(JSON.stringify({ rows: n }));
  return `${out.join("\n")}\n`;
}

/**
 * Puts a backup into a database, all or nothing. A database that has a ledger is refused, unless you say to `replace` it.
 * A backup from an older version is brought up to date afterwards. Returns how many rows there were.
 */
export async function loadBackup(db: Db, schema: Schema, text: string, o: { replace?: boolean } = {}): Promise<{ id: string; at: string; rows: number }> {
  const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l));
  const head = lines[0] as Head;
  if (head?.tally !== FORMAT) throw new Error("This isn't a tally backup, or one from a newer tally-sdk.");
  if (head.steps > schema.length) throw new Error(`This backup is from a newer tally-sdk (step ${head.steps} of ${schema.length}). Update the package.`);
  const there = await tablesIn(db);
  if (there.length && !o.replace) throw new Error("There is a ledger here already. Say replace to put the backup in its place.");

  // The tables as they were then: the steps that made them, less the rows those put in themselves.
  const make: Statement[] = [];
  await migrate({ query: async () => [], batch: async (s) => (make.push(...s), []) }, schema.slice(0, head.steps));
  const seeded = [...new Set(make.flatMap((s) => /^\s*insert into (\w+)/i.exec(s.text)?.[1] ?? []))].filter((t) => t !== "schema_steps");

  const rows: Statement[] = [];
  let into = "";
  for (const line of lines.slice(1, -1))
    if (Array.isArray(line)) rows.push({ text: into, params: line as SqlValue[] });
    else into = `insert into ${quoted(line.table)} (${line.columns.map(quoted).join(", ")}) values (${line.columns.map(() => "?").join(", ")})`;
  if (lines.at(-1)?.rows !== rows.length) throw new Error("This backup is cut off: some of its rows are missing. Nothing was changed.");

  await db.batch([
    ...there.reverse().map((t) => ({ text: `drop table ${quoted(t)}` })),
    ...make,
    ...seeded.map((t) => ({ text: `delete from ${quoted(t)}` })),
    ...rows,
  ]);
  await migrate(db, schema);
  return { id: head.id, at: head.at, rows: rows.length };
}

const folder = (id: string) => `backups/${id}/`;

/** The copies of one ledger or event, newest first. */
export async function listBackups(files: Files, id: string): Promise<{ key: string; day: string; size: number }[]> {
  return (await files.list(folder(id))).map((f) => ({ key: f.key, day: f.key.slice(folder(id).length, -".ndjson".length), size: f.size })).sort((a, b) => b.day.localeCompare(a.day));
}

/**
 * Saves today's copy as backups/<id>/<day>.ndjson and clears old ones: every day of the last five weeks stays, and before
 * that the first of each month. Null when there is nothing to save.
 */
export async function saveBackup(files: Files, id: string, db: Db, now = new Date()): Promise<string | null> {
  const text = await dumpLedger(db, id, now);
  if (text === null) return null;
  const key = `${folder(id)}${now.toISOString().slice(0, 10)}.ndjson`;
  await files.put(key, text, "application/x-ndjson");
  const since = new Date(now.getTime() - DAYS_KEPT * 86_400_000).toISOString().slice(0, 10);
  const months = new Set<string>();
  for (const f of await files.list(folder(id))) {
    const day = f.key.slice(folder(id).length, -".ndjson".length);
    const first = !months.has(day.slice(0, 7));
    months.add(day.slice(0, 7));
    if (/^\d{4}-\d\d-\d\d$/.test(day) && day < since && !first) await files.delete(f.key);
  }
  return key;
}
