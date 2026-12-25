/**
 * Apply SQL migrations the database doesn't have yet. Used by the Worker (at start-up and before each cron)
 * and by scripts/db-migrate.ts, so the live schema can never lag behind the code.
 * Each file records its own version in schema_migrations as its last statement.
 *
 * `0000_schema` is the whole schema at once (the old migrations squashed).
 */
import { splitSql, type Db } from "./client";

export type MigrationFiles = Record<string, string>; // version -> SQL text

/** The migrations squashed into `0000_schema`, by name, still recorded in a database that ran them: later migrations use the same numbers again. */
const SQUASHED = new Set([
  "0001_init", "0002_bank", "0003_engine", "0004_alerts", "0004_people", "0004_reports", "0005_debts", "0006_trips", "0007_accounts", "0008_users", "0009_facts",
  "0010_core_sync", "0011_three_kinds", "0012_core_only", "0013_rules_as_data", "0014_categories_pockets_as_data", "0015_accounts_only_data", "0016_rows_about",
  "0017_about_is_a_judgment", "0018_category_answers",
]);

async function versionsIn(db: Db): Promise<Set<string>> {
  const none = (e: { code?: string }) => {
    if (e.code === "42P01") return [] as { version: string }[]; // no such table: a new database
    throw e;
  };
  return new Set((await db.query("select version from schema_migrations").catch(none)).map((r) => r.version));
}

/** Throws when the database's schema is not the one these files make. Changes nothing. */
export async function checkMigrations(db: Db, files: MigrationFiles): Promise<void> {
  const done = await versionsIn(db);
  if (!done.size) throw new Error("This database has no tally schema yet: open it once without { migrate: false }.");
  const known = Object.keys(files).sort();
  const missing = known.filter((v) => !done.has(v));
  if (missing.length) throw new Error(`This database is older than this tally-sdk (it lacks ${missing.join(", ")}). Open it without { migrate: false } to update it.`);
  const newer = [...done].filter((v) => !(v in files) && !SQUASHED.has(v)).sort();
  if (newer.length) throw new Error(`This database is newer than this tally-sdk (it has ${newer.join(", ")}). Update the package.`);
}

export async function applyMigrations(db: Db, files: MigrationFiles): Promise<string[]> {
  const done = await versionsIn(db);
  const applied: string[] = [];
  for (const version of Object.keys(files).sort()) {
    if (done.has(version)) continue;
    // The lock makes two Worker isolates starting together take turns instead of racing. The one that waited
    // finds its tables already there and fails; it then sees the version recorded and moves on quietly.
    const body = splitSql(files[version]!).map((text) => ({ text }));
    const statements = [{ text: "select pg_advisory_xact_lock(7461001)" }, ...body];
    const already = async () => (await db.query("select 1 from schema_migrations where version = $1", [version]).catch(() => [])).length > 0;
    if (await already()) continue;
    try {
      await db.transaction(statements);
    } catch (e) {
      if (await already()) continue; // the other isolate applied it while this one waited
      throw e;
    }
    applied.push(version);
  }
  return applied;
}
