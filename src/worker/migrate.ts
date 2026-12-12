/// <reference types="vite/client" />
import { neonDb } from "../core/db/client";
import { applyMigrations, type MigrationFiles } from "../core/db/migrate";
import { prepareDemo } from "../core/users";

// Bundled into the Worker at build time, so a deploy carries its own schema.
const raw = import.meta.glob("../../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const FILES: MigrationFiles = Object.fromEntries(Object.entries(raw).map(([p, sql]) => [p.replace(/^.*\/|\.sql$/g, ""), sql]));

let running: Promise<void> | null = null;

/** Apply pending migrations once per Worker start. Never throws: a failure is logged and tried again on the next start. */
export function ensureSchema(env: { DATABASE_URL?: string }): Promise<void> {
  if (!env.DATABASE_URL) return Promise.resolve();
  running ??= applyMigrations(neonDb(env.DATABASE_URL), FILES)
    .then((applied) => { if (applied.length) console.log("migrations applied", applied.join(", ")); })
    .catch((e) => { running = null; console.error("migration failed", e); });
  return running;
}

let demo: Promise<void> | null = null;

/** The demo account, seeded once per Worker start if it is empty; `reset` remakes it (the nightly cron). */
export function ensureDemo(env: { DATABASE_URL?: string }, reset = false): Promise<void> {
  if (!env.DATABASE_URL) return Promise.reject(new Error("The demo needs the database (DATABASE_URL)."));
  if (reset) demo = null;
  demo ??= ensureSchema(env)
    .then(() => prepareDemo(neonDb(env.DATABASE_URL!), reset))
    .then((r) => { if (r.seeded) console.log("demo seeded", JSON.stringify(r.seeded)); })
    .catch((e) => { demo = null; throw e; });
  return demo;
}
