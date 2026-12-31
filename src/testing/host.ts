import type { Host, Platform, Remote, Unit } from "../server/platform";
import { same, type Case } from "./check";

/**
 * A small ledger or event for `hostContract`: run your adapter with this in place of createLedger and createEvent. It
 * answers `POST /add`, `GET /all`, `POST /wake?in=<ms>` (or `?in=none`), `POST /later` and `GET /ask?event=<id>`.
 */
export function contractUnit(id: string, { db, host, later, wakeAt }: Platform): Unit {
  const ready = () => db.query("create table if not exists notes (n integer primary key autoincrement, what text)");
  const add = async (what: string) => void (await ready(), await db.query("insert into notes (what) values (?)", [what]));
  const all = async () => (await ready(), (await db.query<{ what: string }>("select what from notes order by n")).map((r) => r.what));
  return {
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/add") await add(await req.text());
      else if (pathname === "/wake") await wakeAt(searchParams.get("in") === "none" ? null : new Date(Date.now() + Number(searchParams.get("in"))));
      else if (pathname === "/later") later(new Promise((r) => setTimeout(r, 20)).then(() => add("later")));
      else if (pathname === "/ask") return host.event(searchParams.get("event")!).fetch(new Request("https://unit.test/all"));
      return Response.json({ id, notes: await all() });
    },
    wake: () => add("woken"),
  };
}

/** A running host made of `contractUnit`s. */
export interface HostUnderTest {
  host: Host;
  /** Stops everything and starts it again on the same data, as a crash or a deploy does. */
  restart(): Promise<Host>;
}

/**
 * For a `Host` and the `Platform` it gives its units. `make` starts one, and may give the same one each time: the cases
 * use ids of their own. They wait for real alarms, so give a runner a minute.
 */
export function hostContract(make: () => Promise<HostUnderTest>): Case[] {
  const of = (name: string, run: (t: HostUnderTest) => Promise<void>): Case => ({ name: `host: ${name}`, run: async () => run(await make()) });
  const id = () => crypto.randomUUID();
  const ask = async (unit: Remote, path: string, body?: string) => {
    const res = await unit.fetch(new Request(`https://unit.test${path}`, body === undefined && !/wake|later/.test(path) ? {} : { method: "POST", body }));
    return ((await res.json()) as { notes: string[] }).notes;
  };
  const until = async (unit: () => Remote, want: string[], what: string) => {
    let notes: string[] = [];
    for (let i = 0; i < 50; i++) {
      notes = await ask(unit(), "/all");
      if (notes.length >= want.length) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    same(notes, want, what);
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return [
    of("the same id is the same one, another id or kind is another", async ({ host }) => {
      const [a, b] = [id(), id()];
      await ask(host.ledger(a), "/add", "mine");
      same(await ask(host.ledger(a), "/all"), ["mine"], "the same ledger");
      same(await ask(host.ledger(b), "/all"), [], "another ledger");
      same(await ask(host.event(a), "/all"), [], "an event with a ledger's id");
    }),
    of("one of it runs at a time, however many ask at once", async ({ host }) => {
      const a = id();
      await Promise.all(Array.from({ length: 20 }, (_, i) => ask(host.ledger(a), "/add", String(i))));
      same((await ask(host.ledger(a), "/all")).length, 20, "twenty at once");
    }),
    of("a ledger reaches an event through its own host", async ({ host }) => {
      const [a, e] = [id(), id()];
      await ask(host.event(e), "/add", "cost");
      same(await ask(host.ledger(a), `/ask?event=${e}`), ["cost"], "asked through the ledger");
    }),
    of("keeps everything over a restart", async (t) => {
      const a = id();
      await ask(t.host.ledger(a), "/add", "kept");
      same(await ask((await t.restart()).ledger(a), "/all"), ["kept"], "after the restart");
    }),
    of("finishes what `later` was given after the answer", async ({ host }) => {
      const a = id();
      await ask(host.ledger(a), "/later");
      await until(() => host.ledger(a), ["later"], "the later work");
    }),
    of("wakes at the time asked for, once", async ({ host }) => {
      const a = id();
      await ask(host.ledger(a), "/wake?in=300");
      same(await ask(host.ledger(a), "/all"), [], "not yet");
      await until(() => host.ledger(a), ["woken"], "woken");
      await wait(500);
      same(await ask(host.ledger(a), "/all"), ["woken"], "only once");
    }),
    of("a new time takes the old one's place, and none takes it away", async ({ host }) => {
      const [a, b] = [id(), id()];
      await ask(host.ledger(a), "/wake?in=60000");
      await ask(host.ledger(a), "/wake?in=100");
      await ask(host.ledger(b), "/wake?in=400");
      await ask(host.ledger(b), "/wake?in=none");
      await until(() => host.ledger(a), ["woken"], "the new time");
      await wait(800);
      same(await ask(host.ledger(b), "/all"), [], "the one that was taken away");
    }),
    of("still wakes after a restart, also when the time went by meanwhile", async (t) => {
      const a = id();
      await ask(t.host.ledger(a), "/wake?in=500");
      const host = await t.restart();
      await until(() => host.ledger(a), ["woken"], "woken after the restart");
    }),
  ];
}
