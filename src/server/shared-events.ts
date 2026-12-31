/**
 * A ledger and the events it shares. Each event is a database of its own that friends with a link can reach, and the
 * ledger isn't: they only talk through these few calls. The event asks nothing about money; the ledger gives and takes
 * what its owner does, and tells the event what its page says (name, days, notes).
 */
import { homeCurrency } from "../core/currency";
import { GroupError, type EventInfo } from "../core/shared-event";
import type { GroupsIO } from "../core/store";
import { thingsOf, viewOf } from "../core/view";
import { json, marks, parsed, type Db } from "../sqlite/db";
import type { EventStore } from "../sqlite/event";
import type { LedgerStore } from "../sqlite/ledger";
import type { Host, Remote } from "./platform";

/** What an event does for its owner's ledger. */
export const OWNER_CALLS = [
  "load", "tell", "addMember", "renameMember", "setMember", "removeMember", "addCost", "updateCost", "deleteCost", "addPayment", "deletePayment", "linkRow", "saveLinks",
  "createLink", "revokeLinks", "lockLinks", "links", "scansThisWeek",
] as const;
export type OwnerCalls = Pick<EventStore, (typeof OWNER_CALLS)[number]> & { create(info: EventInfo, ownerName: string, count: number): Promise<void> };

/** The event as its owner's ledger sees it. */
export function eventOf(remote: Remote, ledger: string): OwnerCalls {
  const call = (what: string) => async (...given: unknown[]) => {
    const args = [...given];
    // JSON has no undefined: what was left out at the end stays left out.
    while (args.length && args.at(-1) === undefined) args.pop();
    const res = await remote.fetch(new Request(`https://event.tally/owner/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ledger, args }) }));
    const said: any = await res.json().catch(() => null);
    if (res.status === 400) throw new GroupError(said?.error ?? "That can't be done.");
    if (!res.ok) throw new Error(`The shared event didn't answer (${res.status}): ${said?.error ?? ""}`);
    return said?.result;
  };
  return Object.fromEntries(["create", ...OWNER_CALLS].map((what) => [what, call(what)])) as unknown as OwnerCalls;
}

export const sharedIds = async (db: Db) => (await db.query<{ event_id: string }>("select event_id from shared_events order by rowid")).map((r) => r.event_id);

/** For the engine's groups step. An event that can't be reached stops the step: without its costs their lines would be let go. */
export const groupsOf = (db: Db, ledger: string, host: Host): GroupsIO => ({
  load: async () => Promise.all((await sharedIds(db)).map((id) => eventOf(host.event(id), ledger).load())),
  async save(links, created) {
    for (const id of new Set([...links, ...created].map((x) => x.eventId)))
      await eventOf(host.event(id), ledger).saveLinks(links.filter((x) => x.eventId === id), created.filter((x) => x.eventId === id));
  },
});

/** What an event's page says now, or null when you deleted the event. */
export async function infoOf(store: LedgerStore, id: string): Promise<EventInfo | null> {
  const l = viewOf(await store.store.load());
  const t = thingsOf(l, "event").find((x) => x.id === id);
  return t ? { name: t.name, start: t.data.start ?? null, end: t.data.end ?? null, notes: t.data.notes ?? "", currency: homeCurrency(l.things) } : null;
}

/** Tells each shared event what changed about it since it was last told. After every write, so a page is never behind for long. */
export async function tellEvents(store: LedgerStore, ledger: string, host: Host): Promise<void> {
  const { db } = store;
  for (const { event_id: id, told } of await db.query<{ event_id: string; told: string | null }>("select event_id, told from shared_events")) {
    const info = await infoOf(store, id);
    if (json(info) === told) continue;
    await eventOf(host.event(id), ledger).tell(info);
    if (info) await db.query("update shared_events set told = ? where event_id = ?", [json(info), id]);
    else await db.query("delete from shared_events where event_id = ?", [id]);
  }
}
