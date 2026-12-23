import type { Thing } from "../project";
import { todayOf } from "../time-zone";

/** What every step gets besides the core: the day, and a maker of ids (a counter in tests, random UUIDs otherwise). */
export interface StepContext {
  /** Today, "YYYY-MM-DD". */
  today: string;
  id: () => string;
}

/** `things`: what you told tally, for the day it is where you live. */
export const stepContext = (o: Partial<StepContext>, things: readonly Thing[]): StepContext => ({
  today: o.today ?? todayOf(things),
  id: o.id ?? (() => crypto.randomUUID()),
});
