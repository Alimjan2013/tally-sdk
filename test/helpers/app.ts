/** A whole tally in memory: the front, and the ledgers and events behind it, each in a database of its own. */
import type { SignIn } from "../../src/auth";
import { createEvent, createFront, createLedger, type FrontOptions, type Host, type Settings, type Unit, type UnitOptions } from "../../src/server";
import type { Files } from "../../src/server/platform";
import { eventOf, groupsOf, type OwnerCalls } from "../../src/server/shared-events";
import type { Db } from "../../src/sqlite/db";
import { ledgerStore, type LedgerStore } from "../../src/sqlite/ledger";
import { migrate } from "../../src/sqlite/migrate";
import { LEDGER } from "../../src/sqlite/schema";
import { emptyDb, storeOf } from "./db";
import { tellTally } from "./know";

export const OWNER = "00000000-0000-4000-8000-000000000001";
/** The ledger of a made-up account: always the same for one name. */
export const ledgerOf = (name: string) => `11111111-1111-4111-8111-${[...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1e12, 7).toString().padStart(12, "0")}`;
export const ISSUER = "https://auth.test/api/auth";
export const CLAUDE = "https://claude.ai/oauth/client.json";
/** The bearer token of an AI app this account let in. */
export const tokenFor = (name: string, client = CLAUDE) => `${name}|${client}`;
const NEW = "new";
/** Accounts by cookie: "session=ann" is ann, whose ledger is `ledgerOf("ann")`. By token: `tokenFor("ann")`; "new" has no ledger yet. */
export const cookieSignIn: SignIn = {
  issuer: ISSUER,
  async bearer(token) {
    const [name, client] = token.split("|");
    return name && client ? { id: name, client, ...(name !== NEW && { ledger: name === "owner" ? OWNER : ledgerOf(name) }) } : null;
  },
  async session(req) {
    const name = /session=(\w+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    return name ? { user: { id: name, email: `${name}@x.test`, emailVerified: true, name }, ledger: name === "owner" ? OWNER : ledgerOf(name) } : null;
  },
};

export function memoryFiles(): Files & { all: Map<string, { data: ArrayBuffer; type: string }> } {
  const all = new Map<string, { data: ArrayBuffer; type: string }>();
  const info = (key: string) => ({ key, size: all.get(key)!.data.byteLength, type: all.get(key)!.type, saved: new Date(0) });
  return {
    all,
    put: async (key, data, type) => void all.set(key, { data: typeof data === "string" ? (new TextEncoder().encode(data).buffer as ArrayBuffer) : data, type }),
    get: async (key) => (all.has(key) ? { ...info(key), body: all.get(key)!.data } : null),
    list: async (prefix) => [...all.keys()].filter((k) => k.startsWith(prefix)).sort().map(info),
    delete: async (key) => void all.delete(key),
  };
}

export interface TestApp {
  request(path: string, init?: RequestInit): Promise<Response>;
  front: ReturnType<typeof createFront>;
  /** The settings everything here reads: a test may change one on the way. */
  settings: Settings;
  /** A store of a ledger, on the same database the app uses: a new one each time, that has read nothing yet. */
  store(id?: string): LedgerStore;
  db(kind: "ledger" | "event", id: string): Db;
  /** Every database there is, also those only asked about. */
  dbs: Map<string, Db>;
  unit(kind: "ledger" | "event", id: string): Unit;
  /** A shared event as its owner's ledger sees it. */
  event(id: string, ledger?: string): OwnerCalls;
  /** When each was asked to be woken. */
  alarms: Map<string, Date | null>;
  /** What was still going on after the answers is done. */
  settled(): Promise<void>;
}

/** `databases`: another app's, so both have the same ledgers. `empty`: the owner has told tally nothing yet. Otherwise it is the test household. */
export async function testApp(o: { settings?: Settings; empty?: boolean; databases?: Map<string, Db>; files?: Files } & Partial<Omit<FrontOptions, "host" | "settings">> & Partial<Omit<UnitOptions, "settings">> = {}): Promise<TestApp> {
  const settings: Settings = { API_TOKEN: "t", ...o.settings };
  const dbs = o.databases ?? new Map<string, Db>();
  const units = new Map<string, Unit>();
  const alarms = new Map<string, Date | null>();
  const working = new Set<Promise<unknown>>();
  const db = (kind: string, id: string) => dbs.get(`${kind} ${id}`) ?? dbs.set(`${kind} ${id}`, emptyDb()).get(`${kind} ${id}`)!;
  const unit = (kind: "ledger" | "event", id: string): Unit => {
    const name = `${kind} ${id}`;
    const make = kind === "ledger" ? createLedger : createEvent;
    if (!units.has(name))
      units.set(name, make(id, {
        db: db(kind, id),
        host,
        files: o.files,
        later: (work) => {
          const p = work.catch(() => {}).finally(() => working.delete(p));
          working.add(p);
        },
        wakeAt: async (at) => void alarms.set(name, at),
      }, { settings, mirror: o.mirror, mcpChangeView: o.mcpChangeView, mayCallAi: o.mayCallAi, fetch: o.fetch ?? ((...a) => fetch(...a)), now: o.now }));
    return units.get(name)!;
  };
  const host: Host = { ledger: (id) => unit("ledger", id), event: (id) => unit("event", id) };
  await migrate(db("ledger", OWNER), LEDGER);
  if (!o.empty && !o.databases) await tellTally(storeOf(db("ledger", OWNER)), { employer: "example employer", kitty: { account: "Everyday", pocket: "Kitty" } });
  const front = createFront({ signIn: cookieSignIn, owner: OWNER, ...o, host, settings });
  return {
    front,
    settings,
    request: (path, init) => front.fetch(new Request(new URL(path, "https://tally.test"), init)),
    store: (id = OWNER) => ledgerStore(db("ledger", id), { groups: groupsOf(db("ledger", id), id, host) }),
    db,
    dbs,
    unit,
    event: (id, ledger = OWNER) => eventOf(host.event(id), ledger),
    alarms,
    async settled() {
      while (working.size) await Promise.all(working);
    },
  };
}
