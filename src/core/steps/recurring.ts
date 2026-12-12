import type { Change } from "../store";
import { thingInsert, thingUpdate, thingsOf, type Loaded } from "../view";
import { categoryTags, findRecurring } from "../report";
import type { StepContext } from "./context";

/** The recurring step: subscriptions and fixed costs, kept on their merchant thing. */
export function recurringStep(l: Loaded, ctx: Pick<StepContext, "today">) {
  const since = new Date(Date.parse(ctx.today) - 400 * 86_400_000).toISOString().slice(0, 10);
  const found = findRecurring(l.rows.filter((t) => t.date >= since && t.kind === "Spend" && (t.amountEur ?? 0) <= 0), ctx.today, categoryTags(l.things));
  const known = new Map(thingsOf(l, "merchant").map((t) => [t.key, t]));
  const changes: Change[][] = found.map((f) => {
    const cur = known.get(f.merchant);
    const was = cur?.data.recurring ?? {};
    const recurring = { ...was, amount: f.amount, amountSeen: was.amountSeen ?? f.amount, category: f.category, firstDate: was.firstDate ?? f.firstDate, lastDate: f.lastDate, nextDate: f.nextDate, hits: f.hits, status: was.status ?? "suggested" };
    return [cur ? thingUpdate(cur.id, { data: { ...cur.data, recurring } }) : thingInsert({ type: "merchant", key: f.merchant, name: f.name, data: { recurring } })];
  });
  return { summary: { found: found.length }, changes };
}
