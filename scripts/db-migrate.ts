/**
 * Apply the schema in src/core/db/migrations.ts by hand (the Worker also does this itself at start-up).
 *   DATABASE_URL=postgres://... bun scripts/db-migrate.ts
 */
import { neonDb } from "../src/core/db/client";
import { applyMigrations } from "../src/core/db/migrate";
import { MIGRATIONS } from "../src/core/db/migrations";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const applied = await applyMigrations(neonDb(url), MIGRATIONS);
console.log(applied.length ? `applied ${applied.join(", ")}` : "schema up to date");
