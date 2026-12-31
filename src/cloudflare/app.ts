/**
 * The one call an app makes. It puts the parts together: the Worker is the front, and each ledger and each shared event
 * is a Durable Object behind it.
 *
 *   const tally = onCloudflare<Env>((env) => ({ settings: env, signIn: …, ledgers: async () => […], place: "eu" }));
 *   export class Ledger extends tally.Ledger {}
 *   export class Event extends tally.Event {}
 *   export default tally.worker;
 */
import { createEvent, createFront, createLedger, type Files, type Front, type FrontOptions, type UnitOptions } from "../server";
import { EVENT, LEDGER } from "../sqlite/schema";
import { r2Files } from "./files";
import { durableHost, type Objects, type Place } from "./host";
import { tallyObject } from "./object";
import { workerHandlers } from "./worker";

/** What the Worker has to be bound to, by these names (docs/cloudflare.md has the wrangler file). */
export interface Bindings {
  LEDGERS: Objects;
  EVENTS: Objects;
  /** Leave it out and photos and backups aren't kept. */
  FILES?: R2Bucket;
}

export interface CloudflareOptions extends Omit<FrontOptions, "host">, UnitOptions {
  /** The id of every ledger there is, for the daily look at whether each still wakes by itself. */
  ledgers(): Promise<string[]>;
  /** Where ledgers are kept, for good (host.ts). Choose before the first one is made. */
  place?: Place;
  /** Where mail that isn't a receipt goes: an address you verified in Email Routing. Without one it is refused. */
  forwardTo?: string;
}

/** `options` is asked once for each copy of the Worker and of an object, so it can use everything in `env`. */
export function onCloudflare<E extends Bindings>(options: (env: E) => CloudflareOptions) {
  const known = new WeakMap<E, CloudflareOptions>();
  const of = (env: E): CloudflareOptions => {
    let o = known.get(env);
    if (!o) known.set(env, (o = options(env)));
    return o;
  };
  const host = (env: E) => durableHost(env.LEDGERS, env.EVENTS, of(env).place);
  const files = (env: E): Files | undefined => env.FILES && r2Files(env.FILES);
  const front = (env: E): Front => createFront({ ...of(env), host: host(env) });
  return {
    Ledger: tallyObject<E>({ schema: LEDGER, host, files, make: (id, platform, env) => createLedger(id, platform, of(env)) }),
    Event: tallyObject<E>({ schema: EVENT, host, files, make: (id, platform, env) => createEvent(id, platform, of(env)) }),
    /** `fetch`, `email` and `scheduled`. An app with pages of its own passes on what isn't theirs. */
    worker: workerHandlers<E>({ front, ledgers: (env) => of(env).ledgers(), forwardTo: (env) => of(env).forwardTo }),
  };
}
