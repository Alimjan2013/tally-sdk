/**
 * Apply the SQL files in migrations/ by hand (the Worker also does this itself at start-up).
 *   DATABASE_URL=postgres://... bun scripts/db-migrate.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { neonDb } from "../src/core/db/client";
import { applyMigrations } from "../src/core/db/migrate";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const dir = join(import.meta.dirname, "../migrations");
const files = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".sql")).map((f) => [f.replace(/\.sql$/, ""), readFileSync(join(dir, f), "utf8")]));
const applied = await applyMigrations(neonDb(url), files);
console.log(applied.length ? `applied ${applied.join(", ")}` : "schema up to date");
