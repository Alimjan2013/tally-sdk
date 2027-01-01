/**
 * Everything of one person as one zip, to keep somewhere that isn't the server: the ledger as it is now, the shared events
 * as of last night, and the original photos, PDFs and emails. Inside, each is where the server keeps it, and
 * `restoreCopy` (../node) makes a working tally of it again.
 *
 *   ledger.ndjson
 *   events/<id>.ndjson
 *   documents/…            as in files.ts
 */
import { dayOf } from "../core/util";
import { dumpLedger, listBackups } from "../sqlite/backup";
import { copyTaken } from "../sqlite/alerts";
import type { LedgerCtx } from "./context";
import { listFiles } from "./files";
import { sharedIds } from "./shared-events";
import { zipped, type ZipFile } from "./zip";

/** Every original of this ledger: its own folder, and the older ones that only its receipts name. */
async function originals({ id, files, store }: LedgerCtx): Promise<string[]> {
  if (!files) return [];
  const named = new Set((await store.store.load()).facts.flatMap((f) => (f.type === "document" && f.data.fileKey ? [f.data.fileKey as string] : [])));
  const mine = `documents/${id}/`;
  const older = await Promise.all([...named].filter((key) => !key.startsWith(mine)).map((key) => listFiles(files, key)));
  return [...(await files.list(mine)), ...older.flat()].map((f) => f.key);
}

async function* contents(ctx: LedgerCtx, ledger: string): AsyncGenerator<ZipFile> {
  yield { name: "ledger.ndjson", data: new TextEncoder().encode(ledger) };
  const { files } = ctx;
  if (!files) return;
  const read = async (key: string) => {
    const file = await files.get(key);
    return file && new Uint8Array(await new Response(file.body).arrayBuffer());
  };
  for (const id of await sharedIds(ctx.store.db)) {
    const [last] = await listBackups(files, id);
    const data = last && (await read(last.key));
    if (data) yield { name: `events/${id}.ndjson`, data };
  }
  for (const key of await originals(ctx)) {
    const data = await read(key);
    if (data) yield { name: key, data };
  }
}

/** The zip, as it is made. Only one that was sent to its end counts as taken: from then on tally asks for one each month. */
export async function copyOf(ctx: LedgerCtx): Promise<{ name: string; body: ReadableStream<Uint8Array> }> {
  const now = ctx.now();
  const ledger = await dumpLedger(ctx.store.db, ctx.id, now);
  if (ledger === null) throw new Error("There is nothing to copy yet.");
  const day = dayOf(now, (await ctx.store.know()).timeZone);
  const parts = zipped(contents(ctx, ledger), now);
  const body = new ReadableStream<Uint8Array>({
    async pull(to) {
      const { done, value } = await parts.next();
      if (!done) return to.enqueue(value);
      await copyTaken(ctx.store.db, day);
      to.close();
    },
    async cancel() {
      await parts.return(undefined);
    },
  });
  return { name: `tally-${day}.zip`, body };
}
