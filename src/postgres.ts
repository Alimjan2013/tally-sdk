/**
 * @is-ali/tally-sdk/postgres: the store that keeps data. Neon in a Worker, or PGlite (Postgres in a local
 * folder or in memory) in Node and Bun via `pgliteDb(pg)`. Run `applyMigrations(db, MIGRATIONS)` once, then use
 * `postgresStore(asUser(db, userId))`: row-level security scopes it to that user (OWNER_ID is the first user).
 */
export { asUser, neonDb, OWNER_ID, pgliteDb, type Db, type Statement } from "./core/db/client";
export { applyMigrations } from "./core/db/migrate";
export { MIGRATIONS } from "./core/db/migrations";
export { postgresStore } from "./core/db/postgres-store";
