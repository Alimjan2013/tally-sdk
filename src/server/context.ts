import { HTTPException } from "hono/http-exception";
import type { LedgerStore } from "../sqlite/ledger";
import type { Files, Host, Platform, Settings, UnitOptions } from "./platform";

/** One ledger at work: what every route and job of it has. Everything here is this ledger's, so nothing has to ask whose. */
export interface LedgerCtx {
  id: string;
  store: LedgerStore;
  settings: Settings;
  options: UnitOptions;
  host: Host;
  files?: Files;
  fetch: typeof fetch;
  later: Platform["later"];
  now: () => Date;
  /** Fills the demo again. */
  resetDemo(): Promise<void>;
}

/** Who a request is from, as the front found out. The front takes this header off everything that comes in, so a unit can believe it. */
export type Caller = { by: "account"; owner: boolean; email?: string; name?: string } | { by: "token"; owner: true } | { by: "demo" } | { by: "app"; client: string } 
  // Never a person with the whole ledger: each of these reaches one path of it only.
  | { by: "link" } | { by: "event"; event: string } | { by: "mail" } | { by: "watch" };
export const CALLER = "x-tally-caller";
/** The request, as this caller's. */
export const as = (caller: Caller, req: Request): Request => {
  const out = new Request(req);
  // Whoever is behind it was let in by the front; the ledger has no use for what they showed there.
  for (const name of [...out.headers.keys()]) if (name.startsWith("x-tally-") || name === "cookie" || name === "authorization") out.headers.delete(name);
  out.headers.set(CALLER, encodeURIComponent(JSON.stringify(caller)));
  return out;
};
export const callerOf = (req: Request): Caller | null => {
  const said = req.headers.get(CALLER);
  return said ? JSON.parse(decodeURIComponent(said)) : null;
};

/** The Hono generic shared by every route module of a ledger. */
export type AppType = { Bindings: LedgerCtx; Variables: { who: Caller } };

/** This ledger's store. */
export const st = (c: { env: LedgerCtx }) => c.env.store;

export const MONTH = /^\d{4}-\d{2}$/;

export const UUID_RE = /^[0-9a-f-]{36}$/i;

export const fail = (c: any, e: unknown) => {
  if (e instanceof HTTPException) throw e;
  return c.json({ error: (e as Error).message }, 400);
};
