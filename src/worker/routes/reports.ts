import { Hono, type Context } from "hono";
import { listMonthlyReports, loadWorth, makeMonthlyReport, saveMonthlyReport } from "../../core/db/reports";
import { reportCsv } from "../../core/monthly-report";
import { engineStore, MONTH, type AppType } from "../context";
import { route } from "../route";
import { view } from "../views";

export const reportsRoutes = new Hono<AppType>();

// ---------- Subscriptions, net worth curve, monthly reports ----------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDaysTo = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

/** GET /api/subscriptions -> monthly payments with their next charge, yearly cost, price changes and the quiet ones. */
route(reportsRoutes, "get", "/subscriptions", { ids: [] }, (c) => view(engineStore(c.env), "subscriptions"));

/** GET /api/net-worth?from=YYYY-MM-DD&to=YYYY-MM-DD -> one point a day (recorded, or rebuilt for days before recording began). */
route(reportsRoutes, "get", "/net-worth", { ids: [] }, async (c) => {
  const to = ISO_DAY.test(c.req.query("to") ?? "") ? c.req.query("to")! : await engineStore(c.env).today();
  let from = ISO_DAY.test(c.req.query("from") ?? "") ? c.req.query("from")! : addDaysTo(to, -183);
  if (Date.parse(to) - Date.parse(from) > 800 * 86_400_000) from = addDaysTo(to, -800);
  if (from > to) throw new Error("from is after to");
  return loadWorth(engineStore(c.env), from, to);
});

/** GET /api/reports -> saved monthly reports (newest first). */
route(reportsRoutes, "get", "/reports", { ids: [] }, async (c) => ({ reports: await listMonthlyReports(engineStore(c.env)) }));

/** The `:month` of a report route, checked (not in the future; `finished` also leaves out the running month). */
async function monthParam(c: Context<AppType>, finished = false) {
  const month = c.req.param("month") ?? "";
  // Someone further east can already be in the next month.
  const today = await engineStore(c.env).today();
  const limit = (finished ? today : addDaysTo(today, 1)).slice(0, 7);
  if (!MONTH.test(month) || (finished ? month >= limit : month > limit)) throw new Error(finished ? "only a finished month can be saved" : "month must be YYYY-MM, not in the future");
  return month;
}

/** GET /api/reports/:month -> the report, always worked out from the rows as they are now. */
route(reportsRoutes, "get", "/reports/:month", { ids: [] }, async (c) => {
  const month = await monthParam(c);
  return { report: await makeMonthlyReport(engineStore(c.env), month), saved: false };
});

/** POST /api/reports/:month -> work out the report again and save it. */
route(reportsRoutes, "post", "/reports/:month", { ids: [] }, async (c) => {
  const month = await monthParam(c, true);
  const store = engineStore(c.env);
  return { report: await saveMonthlyReport(store, await makeMonthlyReport(store, month)), saved: true };
});

/** GET /api/reports/:month/csv -> the report as a CSV file. */
route(reportsRoutes, "get", "/reports/:month/csv", { ids: [] }, async (c) => {
  const month = await monthParam(c);
  const report = await makeMonthlyReport(engineStore(c.env), month);
  return new Response(reportCsv(report), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tally-report-${month}.csv"` },
  });
});
