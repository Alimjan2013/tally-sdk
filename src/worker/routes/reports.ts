import { Hono } from "hono";
import { getMonthlyReport, listMonthlyReports, loadWorth, makeMonthlyReport, saveMonthlyReport } from "../../core/db/reports";
import { reportCsv } from "../../core/monthly-report";
import { engineStore, MONTH, today, type AppType } from "../context";
import { route } from "../route";
import { view } from "../views";

export const reportsRoutes = new Hono<AppType>();

// ---------- Subscriptions, net worth curve, monthly reports ----------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDaysTo = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

/** GET /api/subscriptions -> monthly payments with their next charge, yearly cost, price changes and the quiet ones. */
route(reportsRoutes, "get", "/subscriptions", { ids: [] }, (c) => view(engineStore(c.env), "subscriptions", today()));

/** GET /api/net-worth?from=YYYY-MM-DD&to=YYYY-MM-DD -> one point a day (recorded, or rebuilt for days before recording began). */
route(reportsRoutes, "get", "/net-worth", { ids: [] }, (c) => {
  const to = ISO_DAY.test(c.req.query("to") ?? "") ? c.req.query("to")! : today();
  let from = ISO_DAY.test(c.req.query("from") ?? "") ? c.req.query("from")! : addDaysTo(to, -183);
  if (Date.parse(to) - Date.parse(from) > 800 * 86_400_000) from = addDaysTo(to, -800);
  if (from > to) throw new Error("from is after to");
  return loadWorth(engineStore(c.env), from, to);
});

/** GET /api/reports -> saved monthly reports (newest first). */
route(reportsRoutes, "get", "/reports", { ids: [] }, async (c) => ({ reports: await listMonthlyReports(engineStore(c.env)) }));

/** The `:month` of a report route, checked (not in the future; `finished` also leaves out the running month). */
function monthParam(c: { req: { param: (k: string) => string | undefined } }, finished = false) {
  const month = c.req.param("month") ?? "";
  const limit = today().slice(0, 7);
  if (!MONTH.test(month) || (finished ? month >= limit : month > limit)) throw new Error(finished ? "only a finished month can be saved" : "month must be YYYY-MM, not in the future");
  return month;
}

/** GET /api/reports/:month -> the saved report, or (not saved yet / month still running) one worked out now. */
route(reportsRoutes, "get", "/reports/:month", { ids: [] }, async (c) => {
  const month = monthParam(c);
  const store = engineStore(c.env);
  const saved = await getMonthlyReport(store, month);
  if (saved && c.req.query("fresh") !== "1") return { report: saved, saved: true };
  return { report: await makeMonthlyReport(store, month), saved: false };
});

/** POST /api/reports/:month -> work out the report again and save it. */
route(reportsRoutes, "post", "/reports/:month", { ids: [] }, async (c) => {
  const month = monthParam(c, true);
  const store = engineStore(c.env);
  return { report: await saveMonthlyReport(store, await makeMonthlyReport(store, month)), saved: true };
});

/** GET /api/reports/:month/csv -> the report as a CSV file. */
route(reportsRoutes, "get", "/reports/:month/csv", { ids: [] }, async (c) => {
  const month = monthParam(c);
  const store = engineStore(c.env);
  const report = (await getMonthlyReport(store, month)) ?? (await makeMonthlyReport(store, month));
  return new Response(reportCsv(report), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tally-report-${month}.csv"` },
  });
});
