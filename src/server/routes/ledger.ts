import { Hono } from "hono";
import { KINDS, validatePatch } from "../../core/ledger";
import { addMonths, monthEnd } from "../../core/monthly-report";
import { MONTH, st, type AppType } from "../context";
import { readLedger, readMonth } from "../reads";
import { route } from "../route";
import { version as release } from "../../../package.json";

export const ledgerRoutes = new Hono<AppType>();

async function range(today: () => Promise<string>, from?: string, to?: string) {
  const toM = to && MONTH.test(to) ? to : (await today()).slice(0, 7);
  const fromM = from && MONTH.test(from) ? from : addMonths(toM, -5); // the last 6 months
  return { from: `${fromM}-01`, to: monthEnd(toM) };
}

/**
 * GET /api/ledger?from=YYYY-MM&to=YYYY-MM  -> rows, report (every month), category and kind lists.
 * It is the largest answer there is, and most opens find nothing new: send the ETag you have in If-None-Match and
 * an unchanged ledger is an empty 304.
 */
ledgerRoutes.get("/ledger", async (c) => {
  const { from, to } = await range(st(c).today, c.req.query("from"), c.req.query("to"));
  // This version of the books, as this version of the code reads them. Taken back to an earlier day, a ledger counts its versions again: the last decision tells those apart.
  const [now] = await st(c).db.query<{ version: number; last: string | null }>("select version, (select id from judgments order by seq desc limit 1) as last from ledger");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([c.env.id, now!.version, now!.last, release, from, to].join("|")));
  const etag = `W/"${[...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  // Kept by the app itself (it empties its copy on sign-out), not by the browser.
  c.header("ETag", etag);
  c.header("Cache-Control", "private, no-store");
  if (c.req.header("If-None-Match") === etag) return c.body(null, 304);
  const { rows, summary } = await readLedger(st(c), { from, to });
  return c.json({ demo: (c.get("who").by === "demo"), from, to, rows, report: summary.report, categories: summary.categories, tags: summary.tags, currency: summary.currency ?? "EUR", kinds: KINDS });
});

/** GET /api/month/:month (YYYY-MM)  -> that month's rows and its report, plus every month's totals (for trends). */
ledgerRoutes.get("/month/:month", async (c) => {
  const month = c.req.param("month");
  if (!MONTH.test(month)) return c.json({ error: "month is YYYY-MM" }, 400);
  const { rows, summary } = await readMonth(st(c), month);
  const { months, ...rest } = summary.report;
  return c.json({ demo: (c.get("who").by === "demo"), month, rows, report: months.find((m) => m.month === month) ?? null, months, ...rest, categories: summary.categories, tags: summary.tags, currency: summary.currency ?? "EUR", kinds: KINDS });
});

/** PATCH /api/transactions/:id  body: { kind?, category?, needsReview?, share? } */
route(ledgerRoutes, "patch", "/transactions/:id", { body: validatePatch }, async (c, patch, id) => {
  const row = await st(c).rows.update(id, patch);
  // Filed the same shop the same way twice: a rule to ask about. Nothing is saved until the user says yes.
  let offer = null;
  if ((patch.kind !== undefined || patch.category !== undefined) && patch.needsReview !== true)
    offer = await st(c).rules.offer(id).catch((e) => (console.error("offer rule", e), null));
  return { row, offer };
});

