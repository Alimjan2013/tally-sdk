/** A copy someone downloaded (../server/copy.ts) as a working tally on this computer, without the server it came from. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { typeOf } from "../server/files";
import { unzip } from "../server/zip";
import { loadBackup } from "../sqlite/backup";
import { EVENT, LEDGER, type Schema } from "../sqlite/schema";
import { nodeDb } from "./db";
import { openFolder } from "./folder";

/**
 * Puts the copy into a folder for `openFolder` or `openServer`, and says whose ledger it is. A ledger that is there
 * already is never written over.
 */
export async function restoreCopy(path: string, zip: Uint8Array): Promise<{ id: string; at: string; rows: number; files: number }> {
  const inside = unzip(zip);
  const ledger = inside.find((f) => f.name === "ledger.ndjson");
  if (!ledger) throw new Error("There is no ledger in this zip.");
  const text = (data: Uint8Array) => new TextDecoder().decode(data);
  mkdirSync(path, { recursive: true });
  const folder = openFolder(path); // nobody else has it meanwhile
  try {
    const load = async (kind: string, id: string, schema: Schema, data: Uint8Array) => {
      const sqlite = new DatabaseSync(join(path, kind, `${id}.sqlite`));
      try {
        return await loadBackup(nodeDb(sqlite), schema, text(data));
      } finally {
        sqlite.close();
      }
    };
    const { id } = JSON.parse(text(ledger.data).split("\n", 1)[0]!) as { id: string };
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("This copy doesn't say whose ledger it is.");
    const done = await load("ledgers", id, LEDGER, ledger.data);
    for (const f of inside) {
      const event = /^events\/([0-9a-f-]{36})\.ndjson$/.exec(f.name)?.[1];
      if (event) await load("events", event, EVENT, f.data);
      else if (f.name.startsWith("documents/")) await folder.files.put(f.name, new Uint8Array(f.data).buffer, typeOf(f.name));
    }
    return { ...done, files: inside.filter((f) => f.name.startsWith("documents/")).length };
  } finally {
    await folder.close();
  }
}
