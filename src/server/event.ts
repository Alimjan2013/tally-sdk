/** One shared event: its page for friends with a link, and what its owner's ledger asks of it. */
import { Hono } from "hono";
import { aiKey } from "../core/ai";
import { GroupError, type EventInfo } from "../core/shared-event";
import { saveBackup } from "../sqlite/backup";
import { createEventIn, openEvent, type EventStore } from "../sqlite/event";
import { as } from "./context";
import { nextOf } from "./jobs";
import type { Platform, Unit, UnitOptions } from "./platform";
import { NO_LINK, shareRoutes } from "./routes/share";
import { OWNER_CALLS } from "./shared-events";

/** An event at work: what its routes have. */
export interface EventCtx {
  store: EventStore;
  info: EventInfo & { closed: boolean };
  /** Photos can be read here. */
  canRead: boolean;
  /** Asks the owner's ledger: "changed" (work out the owner's part again) or "scan" (read these photos). */
  ledger(what: "changed" | "scan", body?: FormData): Promise<Response>;
  later: Platform["later"];
}

const BACKUP = [{ hour: 2 }];

export function createEvent(id: string, { db, host, files, later, wakeAt }: Platform, { settings, now = () => new Date() }: UnitOptions): Unit {
  const guests = new Hono<{ Bindings: EventCtx }>().route("/share", shareRoutes);
  let open: EventStore | null = null;
  const plan = () => (files ? wakeAt(nextOf(BACKUP, id, now())) : Promise.resolve());

  /** What the owner's ledger asks. Only a ledger can: the front passes nothing on to this path. */
  async function forOwner(what: string, req: Request): Promise<Response> {
    const { ledger, args } = (await req.json()) as { ledger: string; args: any[] };
    try {
      if (what === "create") {
        const [info, ownerName, count] = args;
        const is = await open?.about();
        if (is && is.ledger !== ledger) return Response.json({ error: "This is another ledger's event." }, { status: 403 });
        open = await createEventIn(db, id, ledger, info, ownerName, count);
        // Deleted once and shared again: it opens again.
        await open.tell(info);
        await plan();
        return Response.json({ result: null });
      }
      if (!open) return Response.json({ error: "No such event." }, { status: 404 });
      if ((await open.about())?.ledger !== ledger) return Response.json({ error: "This is another ledger's event." }, { status: 403 });
      if (!(OWNER_CALLS as readonly string[]).includes(what)) return Response.json({ error: "not found" }, { status: 404 });
      const result = await (open[what as (typeof OWNER_CALLS)[number]] as (...a: unknown[]) => Promise<unknown>)(...args);
      return Response.json({ result: result ?? null });
    } catch (e) {
      if (e instanceof GroupError) return Response.json({ error: e.message }, { status: 400 });
      throw e;
    }
  }

  return {
    async fetch(req) {
      try {
        open ??= await openEvent(db, id);
        const { pathname } = new URL(req.url);
        const owner = /^\/owner\/(\w+)$/.exec(pathname)?.[1];
        if (owner) return await forOwner(owner, req);
        const about = await open?.about();
        if (!open || !about) return Response.json(NO_LINK, { status: 404 });
        const { ledger, ...info } = about;
        return await guests.fetch(req, {
          store: open,
          info,
          canRead: !!aiKey(settings),
          ledger: (what, body) => host.ledger(ledger).fetch(as({ by: "event", event: id }, new Request(`https://ledger.tally/event/${what}`, { method: "POST", body }))),
          later,
        } satisfies EventCtx);
      } catch (e) {
        console.error("event", id, e);
        return Response.json({ error: "Something went wrong here. Try again." }, { status: 500 });
      }
    },
    async wake() {
      open ??= await openEvent(db, id);
      if (!open || !files) return;
      await saveBackup(files, id, db, now()).catch((e) => console.error("backup of event", id, e));
      await plan();
    },
  };
}
