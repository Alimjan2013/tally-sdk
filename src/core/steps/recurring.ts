import type { Change } from "../store";
import { chargesOf, newNames, SEEN_DAYS } from "../subscriptions";
import { addMonth, daysBefore } from "../util";
import { thingInsert, thingUpdate, thingsOf, type Loaded } from "../view";
import { bankText, categoryTags, isExpense, merchantKey, findRecurring, findRenamed, findYearly, type RecurringFound, type Renamed } from "../report";
import type { StepContext } from "./context";

/** The bank text as a name: "NETFLIX.COM" -> "Netflix.com", "SPOTIFY AB" -> "Spotify Ab" (the merchant key drops dots and words). */
export const merchantName = (text: string) => text.trim().toLowerCase().replace(/(^|[\s*/-])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());

/** The recurring step: subscriptions and fixed costs, kept on their merchant thing. */
export function recurringStep(l: Loaded, ctx: Pick<StepContext, "today">) {
  // Judged as of the last imported line, not the clock: a statement imported weeks later
  // has no news after its end, so its payments haven't "stopped".
  const lastSeen = l.rows.reduce((m, t) => (t.date > m ? t.date : m), "");
  const asOf = lastSeen && lastSeen < ctx.today ? lastSeen : ctx.today;
  const known = new Map(thingsOf(l, "merchant").map((t) => [t.key, t]));
  const before = new Set([...known.values()].filter((t) => t.data.recurring).map((t) => t.key!));
  const tags = categoryTags(l.things);
  const recurringOf = (key: string) => known.get(key)?.data.recurring;
  // Payments the bank gave a new name count under that one.
  const now = newNames([...before].map((merchant) => ({ merchant, status: recurringOf(merchant)!.status, also: recurringOf(merchant)!.also })));
  const rows = now.size ? l.rows.map((t) => { const to = now.get(merchantKey(bankText(t))); return to ? { ...t, bankName: to } : t; }) : l.rows;
  const paid = (days: number) => rows.filter((t) => t.date >= daysBefore(asOf, days) && isExpense(t));
  const monthly = findRecurring(paid(SEEN_DAYS.month), asOf, tags, before);
  // Only what was yearly before: a shop paid every month that also took a big payment twice stays monthly.
  const yearlyBefore = new Set([...before].filter((k) => known.get(k)!.data.recurring!.every === "year"));
  const isMonthly = new Set(monthly.map((f) => f.merchant));
  const yearly = findYearly(paid(SEEN_DAYS.year), asOf, tags, yearlyBefore).filter((f) => !isMonthly.has(f.merchant));
  const listed = [...monthly, ...yearly];
  const taken = new Set([...before, ...listed.map((f) => f.merchant)]);
  const renamed = findRenamed(paid(SEEN_DAYS.month), asOf, tags, taken).filter((f) => recurringOf(f.was)?.status !== "dismissed");
  const found: (RecurringFound & Partial<Renamed>)[] = [...listed, ...renamed];
  const changes: Change[][] = found.map((f) => {
    const cur = known.get(f.merchant);
    const was = cur?.data.recurring ?? {};
    const name = f.was ? { also: [f.was, ...(recurringOf(f.was)?.also ?? [])], wasName: f.wasName } : {};
    // "Not the same" was about its old name; now it comes back often enough by itself to ask again.
    const { notSame, ...rest } = was;
    const status = notSame ? "suggested" : (was.status ?? "suggested");
    const recurring = { ...rest, ...name, every: was.by === "you" ? was.every : f.every, amount: f.amount, amountSeen: was.amountSeen ?? f.amount, category: f.category, firstDate: was.firstDate ?? f.firstDate, lastDate: f.lastDate, nextDate: f.nextDate, hits: f.hits, status };
    return [cur ? thingUpdate(cur.id, { data: { ...cur.data, recurring } }) : thingInsert({ type: "merchant", key: f.merchant, name: merchantName(f.wasName ?? f.lastName), data: { recurring } })];
  });
  // What you marked yourself, too irregular for the detector: its last charge and price are kept up all the same.
  for (const key of before) {
    const was = recurringOf(key)!;
    if (was.by !== "you" || was.status !== "active" || found.some((f) => f.merchant === key)) continue;
    const every: "month" | "year" = was.every ?? "month";
    const charges = chargesOf(paid(SEEN_DAYS[every]), key, was.amount, every);
    const last = charges.at(-1);
    if (!last || (last.date === was.lastDate && last.price === was.amount)) continue;
    const t = known.get(key)!;
    changes.push([thingUpdate(t.id, { data: { ...t.data, recurring: { ...was, amount: last.price, lastDate: last.date, nextDate: addMonth(last.date, every === "year" ? 12 : 1), hits: charges.length } } })]);
  }
  return { summary: { found: found.length }, changes };
}
