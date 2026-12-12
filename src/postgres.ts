/**
 * @is-ali/tally-sdk/postgres: the store that keeps data. Neon in a Worker, or PGlite (Postgres in a local
 * folder or in memory) in Node and Bun. Run `applyMigrations(db, MIGRATIONS)` once, then use
 * `postgresStore(asUser(db, userId))`: row-level security scopes it to that user.
 */
export { asUser, OWNER_ID, type Db, type Statement } from "./core/db/client";
export { applyMigrations } from "./core/db/migrate";
export { MIGRATIONS } from "./core/db/migrations";
export { postgresStore } from "./core/db/postgres-store";
