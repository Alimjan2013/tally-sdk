/**
 * Where you live, as an IANA time zone ("Europe/Paris"): a new day and month start at its midnight. Set with
 * `tell({ timeZone })`, UTC until you do. It is yours to say and stays when you travel: it never follows a device,
 * so "today" doesn't move because you took a plane. Bank lines keep the date the bank gave them either way.
 */
import type { Thing } from "./project";
import { dayOf } from "./util";

export const isTimeZone = (name: unknown): name is string => {
  if (typeof name !== "string" || !name) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: name });
    return true;
  } catch {
    return false;
  }
};

/** The time zone you told tally (a "setting" thing with key "timeZone"), null when you haven't. */
export function timeZoneOf(things: readonly Thing[]): string | null {
  const value = things.find((x) => x.type === "setting" && x.key === "timeZone" && !x.archived)?.data.value;
  return isTimeZone(value) ? value : null;
}

/** The date it is for you. */
export const todayOf = (things: readonly Thing[], now?: Date): string => dayOf(now, timeZoneOf(things));
