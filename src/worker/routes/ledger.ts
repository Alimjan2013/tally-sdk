import { Hono } from "hono";
import { buildReport, type Txn } from "../../core/report";
import { summarizeGroup, validateGroup, type Group } from "../../core/groups";
import { KINDS, validatePatch } from "../../core/ledger";
import { learnRule } from "../../core/engine/engine";
import { storeFor } from "../../core/store-env";
import { MONTH, st, type AppType } from "../context";
import { route } from "../route";

export const ledgerRoutes = new Hono<AppType>();

function range(from?: string, to?: string) {
  const now = new Date();
  const toM = to && MONTH.test(to) ? to : now.toISOString().slice(0, 7);
  let fromM = from && MONTH.test(from) ? from : "";
  if (!fromM) {
    const d = new Date(Date.UTC(Number(toM.slice(0, 4)), Number(toM.slice(5)) - 1 - 5, 1)); // last 6 months
    fromM = d.toISOString().slice(0, 7);
  }
  const [y, m] = toM.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${fromM}-01`, to: `${toM}-${String(lastDay).padStart(2, "0")}` };
}

/** GET /api/ledger?from=YYYY-MM&to=YYYY-MM  -> rows, monthly report, category and kind lists. */
ledgerRoutes.get("/ledger", async (c) => {
  const { from, to } = range(c.req.query("from"), c.req.query("to"));
  const [rows, cats, know] = await Promise.all([st(c).listTxns(from, to), st(c).categoryOptions(), st(c).know()]);
  const report = buildReport(rows, know);
  const categories = [...new Set([...cats, ...report.categories])].sort();
  return c.json({ demo: c.get("demo"), from, to, rows, report, categories, tags: know.tags, kinds: KINDS });
});

/** PATCH /api/transactions/:id  body: { kind?, category?, needsReview?, share? } */
route(ledgerRoutes, "patch", "/transactions/:id", { body: validatePatch }, async (c, patch, id) => {
  if (patch.group && !st(c).isId(patch.group)) throw new Error("bad group id");
  const row = await st(c).updateTxn(id, patch);
  // Filed the same merchant the same way twice: tally makes it a rule (shown with Undo).
  let learned = null;
  if ((patch.kind !== undefined || patch.category !== undefined) && patch.needsReview !== true)
    learned = await learnRule(storeFor(c.env), id).catch((e) => (console.error("learn rule", e), null));
  return { row, learned };
});

/** GET /api/groups -> every group (related rows) with its rows, paid and paid back. */
route(ledgerRoutes, "get", "/groups", { ids: [] }, async (c) => ({ groups: await st(c).listGroups() }));

/** POST /api/groups  body: { name, date?, notes? } */
route(ledgerRoutes, "post", "/groups", { body: (b) => validateGroup(b, true) }, async (c, input) => ({ group: await st(c).createGroup(input) }));

/** PATCH /api/groups/:id  body: any of { name, date, notes } */
route(ledgerRoutes, "patch", "/groups/:id", { body: (b) => validateGroup(b, false) }, async (c, input, id) => ({ group: await st(c).updateGroup(id, input) }));
