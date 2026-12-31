/** The whole of tally on one computer: the public address, with every ledger and shared event in one folder behind it. */
import { createEvent, createFront, createLedger, type Front, type FrontOptions, type UnitOptions } from "../server";
import { openFolder, type Folder } from "./folder";

const DAY = 86_400_000;

export interface Server extends Front {
  /** The folder it works in: its `store(id)` is the same ledger, for code in this process. */
  folder: Folder;
  /** Waits for what is still being done and lets go of the folder. Stop taking requests first. */
  close(): Promise<void>;
}

/**
 * `fetch` takes any Request: `Bun.serve({ fetch: server.fetch })`, a route of your framework, or `@hono/node-server`.
 * It has to run all the time for bank sync and backups; what came due while it was off is done at the start.
 */
export function openServer(path: string, { settings, mirror, mcpChangeView, mayCallAi, fetch, now, ...front }: Omit<FrontOptions, "host"> & UnitOptions): Server {
  const folder = openFolder(path);
  const host = folder.host({ ledger: createLedger, event: createEvent }, { settings, mirror, mcpChangeView, mayCallAi, fetch, now });
  const it = createFront({ ...front, settings, host });
  // Also for a ledger that only `folder.store` has opened so far: it has no moment to wake yet.
  const watch = () => folder.later(it.watch(folder.ledgers()));
  watch();
  const daily = setInterval(watch, DAY);
  daily.unref();
  return {
    ...it,
    folder,
    close() {
      clearInterval(daily);
      return folder.close();
    },
  };
}
