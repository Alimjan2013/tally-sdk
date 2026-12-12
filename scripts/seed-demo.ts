/**
 * Fill the demo user with made-up data, or empty it first with --reset.
 * The Worker does this by itself (and again every night); this is for running it by hand.
 * Apply migrations first (scripts/db-migrate.ts).
 *   DATABASE_URL=postgres://... bun scripts/seed-demo.ts [--reset]
 */
import { neonDb } from "../src/core/db/client";
import { prepareDemo } from "../src/core/users";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
console.log(await prepareDemo(neonDb(url), process.argv.includes("--reset")));
