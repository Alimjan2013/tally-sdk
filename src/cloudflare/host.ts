/** Finds the Durable Object of a ledger or an event by its id. */
import type { Host, Remote } from "../server/platform";
import type { Operator } from "./object";

export type Objects = DurableObjectNamespace<Operator>;

/**
 * Where ledgers are kept, for good: the same id in another place is another, empty ledger. So choose before the first
 * one is made and never change it. "eu" keeps the data in the European Union; leave it out for no such promise.
 */
export type Place = DurableObjectJurisdiction;

function placed(objects: Objects, place: Place | undefined) {
  if (!place) return objects;
  try {
    return objects.jurisdiction(place);
  } catch (e) {
    // `wrangler dev` and the tests: on your own computer there is no other place. Any other failure must not end up outside `place`.
    if (/not implemented in workerd/.test((e as Error).message)) return objects;
    throw e;
  }
}

/** The object itself, for what an operator does with it (restore, load a backup). */
export const objectOf = (objects: Objects, id: string, place?: Place) => placed(objects, place).getByName(id);

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function durableHost(ledgers: Objects, events: Objects, place?: Place): Host {
  const remote = (objects: Objects, id: string): Remote => ({
    async fetch(req) {
      try {
        return await objectOf(objects, id, place).fetch(req);
      } catch (e) {
        // An object restarts now and then, for new code for one. Reading again is safe; a write may have happened, so the caller decides.
        const { retryable, overloaded } = e as { retryable?: boolean; overloaded?: boolean };
        if (!retryable || overloaded || (req.method !== "GET" && req.method !== "HEAD")) throw e;
        return objectOf(objects, id, place).fetch(req);
      }
    },
  });
  // In capitals it would be another, empty ledger.
  const checked = (id: string) => {
    if (!ID.test(id)) throw new Error(`The id of a ledger or an event is a UUID in small letters, not "${id}".`);
    return id;
  };
  return { ledger: (id) => remote(ledgers, checked(id)), event: (id) => remote(events, checked(id)) };
}
