/**
 * Apply SQL migrations the database doesn't have yet. Used by the Worker (at start-up and before each cron)
 * and by scripts/db-migrate.ts, so the live schema can never lag behind the code.
 * Each file records its own version in schema_migrations as its last statement.
 *
 * `0000_schema` is the whole schema at once (the old migrations squashed). It only runs on an empty database:
 * one that already ran the old migrations has the same schema, so it is marked done without running.
 */
import { splitSql, type Db } from "./client";

export type MigrationFiles = Record<string, string>; // version -> SQL text

export const BASELINE = "0000_schema";
/** The last of the squashed migrations: a database that ran some of them but not this one needs them from git history first. */
const SQUASHED_UP_TO = "0018_category_answers";

export async function applyMigrations(db: Db, files: MigrationFiles): Promise<string[]> {
  const done = new Set(
    (await db.query("select version from schema_migrations").catch(() => [] as { version: string }[])).map((r) => r.version),
  );
  const applied: string[] = [];
  for (const version of Object.keys(files).sort()) {
    if (done.has(version)) continue;
    if (version === BASELINE && done.size) {
      if (!done.has(SQUASHED_UP_TO)) throw new Error(`This database stopped before ${SQUASHED_UP_TO}: apply the old migrations from git history first.`);
      await db.query("insert into schema_migrations (version) values ($1) on conflict do nothing", [version]);
      continue;
    }
    // The lock makes two Worker isolates starting together take turns instead of racing.
    const statements = [{ text: "select pg_advisory_xact_lock(7461001)" }, ...splitSql(files[version]!).map((text) => ({ text }))];
    await db.transaction(statements);
    await db.query("insert into schema_migrations (version) values ($1) on conflict do nothing", [version]);
    applied.push(version);
  }
  return applied;
}
