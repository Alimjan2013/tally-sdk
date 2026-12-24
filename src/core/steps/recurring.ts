import type { Change } from "../store";
import { SEEN_DAYS } from "../subscriptions";
import { daysBefore } from "../util";
import { thingInsert, thingUpdate, thingsOf, type Loaded } from "../view";
import { categoryTags, findRecurring, findYearly } from "../report";
import type { StepContext } from "./context";

/** The bank text as a name: "NETFLIX.COM" -> "Netflix.com", "SPOTIFY AB" -> "Spotify Ab" (the merchant key drops dots and words). */
const displayName = (text: string) => text.trim().toLowerCase().replace(/(^|[\s*/-])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());

/** The recurring step: subscriptions and fixed costs, kept on their merchant thing. */
export function recurringStep(l: Loaded, ctx: Pick<StepContext, "today">) {
  // Judged as of the last imported line, not the clock: a statement imported weeks later
  // has no news after its end, so its payments haven't "stopped".
  const lastSeen = l.rows.reduce((m, t) => (t.date > m ? t.date : m), "");
  const asOf = lastSeen && lastSeen < ctx.today ? lastSeen : ctx.today;
  const known = new Map(thingsOf(l, "merchant").map((t) => [t.key, t]));
  const before = new Set([...known.values()].filter((t) => t.data.recurring).map((t) => t.key!));
  const tags = categoryTags(l.things);
  const paid = (days: number) => l.rows.filter((t) => t.date >= daysBefore(asOf, days) && t.kind === "Spend" && (t.amountHome ?? 0) <= 0);
  const monthly = findRecurring(paid(SEEN_DAYS.month), asOf, tags, before);
  // Only what was yearly before: a shop paid every month that also took a big payment twice stays monthly.
  const yearlyBefore = new Set([...before].filter((k) => known.get(k)!.data.recurring!.every === "year"));
  const isMonthly = new Set(monthly.map((f) => f.merchant));
  const yearly = findYearly(paid(SEEN_DAYS.year), asOf, tags, yearlyBefore).filter((f) => !isMonthly.has(f.merchant));
  const found = [...monthly, ...yearly];
  const changes: Change[][] = found.map((f) => {
    const cur = known.get(f.merchant);
    const was = cur?.data.recurring ?? {};
    const recurring = { ...was, every: f.every, amount: f.amount, amountSeen: was.amountSeen ?? f.amount, category: f.category, firstDate: was.firstDate ?? f.firstDate, lastDate: f.lastDate, nextDate: f.nextDate, hits: f.hits, status: was.status ?? "suggested" };
    return [cur ? thingUpdate(cur.id, { data: { ...cur.data, recurring } }) : thingInsert({ type: "merchant", key: f.merchant, name: displayName(f.lastName) || f.name, data: { recurring } })];
  });
  return { summary: { found: found.length }, changes };
}
