import type { Change } from "../store";
import { thingInsert, thingUpdate, thingsOf, type Loaded } from "../view";
import { categoryTags, findRecurring } from "../report";
import type { StepContext } from "./context";

/** The bank text as a name: "NETFLIX.COM" -> "Netflix.com", "SPOTIFY AB" -> "Spotify Ab" (the merchant key drops dots and words). */
const displayName = (text: string) => text.trim().toLowerCase().replace(/(^|[\s*/-])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());

/** The recurring step: subscriptions and fixed costs, kept on their merchant thing. */
export function recurringStep(l: Loaded, ctx: Pick<StepContext, "today">) {
  // Judged as of the last imported line, not the clock: a statement imported weeks later
  // has no news after its end, so its payments haven't "stopped".
  const lastSeen = l.rows.reduce((m, t) => (t.date > m ? t.date : m), "");
  const asOf = lastSeen && lastSeen < ctx.today ? lastSeen : ctx.today;
  const since = new Date(Date.parse(asOf) - 400 * 86_400_000).toISOString().slice(0, 10);
  const known = new Map(thingsOf(l, "merchant").map((t) => [t.key, t]));
  const before = new Set([...known.values()].filter((t) => t.data.recurring).map((t) => t.key!));
  const found = findRecurring(l.rows.filter((t) => t.date >= since && t.kind === "Spend" && (t.amountHome ?? 0) <= 0), asOf, categoryTags(l.things), before);
  const changes: Change[][] = found.map((f) => {
    const cur = known.get(f.merchant);
    const was = cur?.data.recurring ?? {};
    const recurring = { ...was, amount: f.amount, amountSeen: was.amountSeen ?? f.amount, category: f.category, firstDate: was.firstDate ?? f.firstDate, lastDate: f.lastDate, nextDate: f.nextDate, hits: f.hits, status: was.status ?? "suggested" };
    return [cur ? thingUpdate(cur.id, { data: { ...cur.data, recurring } }) : thingInsert({ type: "merchant", key: f.merchant, name: displayName(f.lastName) || f.name, data: { recurring } })];
  });
  return { summary: { found: found.length }, changes };
}
