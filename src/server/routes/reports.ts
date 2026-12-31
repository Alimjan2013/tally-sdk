import { Hono, type Context } from "hono";
import { loadWorth, makeMonthlyReport } from "../reports";
import { reportCsv } from "../../core/monthly-report";
import { addDays } from "../../core/util";
import { MONTH, type AppType, st } from "../context";
import { route } from "../route";
import { view } from "../reads";

export const reportsRoutes = new Hono<AppType>();

// ---------- Subscriptions, net worth curve, monthly reports ----------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** GET /api/subscriptions -> monthly payments with their next charge, yearly cost, price changes and the quiet ones. */
route(reportsRoutes, "get", "/subscriptions", { ids: [] }, (c) => view(st(c), "subscriptions"));

/** GET /api/net-worth?from=YYYY-MM-DD&to=YYYY-MM-DD -> one point a day (known, or estimated before an account's first balance check). */
route(reportsRoutes, "get", "/net-worth", { ids: [] }, async (c) => {
  const to = ISO_DAY.test(c.req.query("to") ?? "") ? c.req.query("to")! : await st(c).today();
  let from = ISO_DAY.test(c.req.query("from") ?? "") ? c.req.query("from")! : addDays(to, -183);
  if (Date.parse(to) - Date.parse(from) > 800 * 86_400_000) from = addDays(to, -800);
  if (from > to) throw new Error("from is after to");
  return loadWorth(st(c), from, to, c.env.fetch);
});

/** The `:month` of a report route, checked: not in the future. */
async function monthParam(c: Context<AppType>) {
  const month = c.req.param("month") ?? "";
  // Someone further east can already be in the next month.
  if (!MONTH.test(month) || month > addDays(await st(c).today(), 1).slice(0, 7)) throw new Error("month must be YYYY-MM, not in the future");
  return month;
}

/** GET /api/reports/:month -> the report, always worked out from the rows as they are now. */
route(reportsRoutes, "get", "/reports/:month", { ids: [] }, async (c) => {
  const month = await monthParam(c);
  return { report: await makeMonthlyReport(st(c), month, new Date(), c.env.fetch), saved: false };
});

/** GET /api/reports/:month/csv -> the report as a CSV file. */
route(reportsRoutes, "get", "/reports/:month/csv", { ids: [] }, async (c) => {
  const month = await monthParam(c);
  const report = await makeMonthlyReport(st(c), month, new Date(), c.env.fetch);
  return new Response(reportCsv(report), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tally-report-${month}.csv"` },
  });
});
