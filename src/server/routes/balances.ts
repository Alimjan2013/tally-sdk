import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expectedAt, makeSnapshot, validateCalibrate, type Snapshot } from "../../core/balances";
import { validateLoans } from "../../core/loans";
import { addDays, isDay } from "../../core/util";
import { st, type AppType } from "../context";
import { route } from "../route";
import { view } from "../reads";

// ---------- Balances ----------

export const balancesRoutes = new Hono<AppType>();

/** GET /api/balances -> every account's balance (last snapshot + rows since), net worth in EUR. */
balancesRoutes.get("/balances", async (c) => {
  return c.json(await view(st(c), "balances"));
});

/**
 * POST /api/balances[?dryRun=1]  body: { account, balance, date?, note? }
 * Calibrates an account to the real balance at the end of `date` (default today).
 * Returns what tally expected and the gap; saves a Manual snapshot unless dryRun.
 */
route(balancesRoutes, "post", "/balances", { body: (b) => b ?? {} }, async (c, body) => {
  const [defs, today] = await Promise.all([st(c).accounts.list(), st(c).today()]);
  // Someone further east can already be in tomorrow.
  const input = validateCalibrate({ ...body, date: body?.date ?? today }, addDays(today, 1), defs);
  if (typeof input === "string") throw new HTTPException(400, { message: input });
  const { snaps, rows, summary } = await st(c).balances.summary(today);
  const exp = expectedAt(snaps, rows, input.account, input.date, defs, summary.rates);
  const snap = makeSnapshot(snaps, rows, input, "Manual", defs, summary.rates);
  const result = { expected: snap.expected, gap: snap.gap, rowsSinceLast: exp?.count ?? 0, lastSnapshot: exp?.base ?? null };
  if (c.req.query("dryRun")) return { ...result, saved: false };
  return { ...result, saved: true, snapshot: await st(c).balances.addSnapshot(snap) };
});

/** DELETE /api/balances/:id -> removes a balance check (archives its page). Undo: POST /api/balances/:id/restore. */
route(balancesRoutes, "delete", "/balances/:id", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, true), removed: true }));
route(balancesRoutes, "post", "/balances/:id/restore", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, false), removed: false }));

/**
 * POST /api/balances/owed  body: { banks: [{ bank, owed, missed?: { name, category } }], held?: [{ account, balance }], date? }
 * What you still owe each bank in all, as a number above 0, and what accounts hold that had no balance yet (`summary.unknown`). `missed` books what you owe beyond what tally expected as spent.
 */
route(balancesRoutes, "post", "/balances/owed", { body: readOwed }, async (c, { banks, held, date }) => {
  // All of it is looked at before anything is written.
  const kinds = new Map((await st(c).accounts.list()).map((a) => [a.name, a.kind]));
  const wrong = banks.find((b) => (kinds.get(b.bank) ?? "owed") !== "owed")?.bank;
  if (wrong) throw new HTTPException(400, { message: `"${wrong}" is an account of yours, not a bank you owe.` });
  if (held.some((h) => (kinds.get(h.account) ?? "owed") === "owed")) throw new HTTPException(400, { message: "unknown balance account" });
  const saved: { snapshot: Snapshot; missed: string | null }[] = [];
  for (const b of banks) saved.push(await st(c).balances.owe({ ...b, date }));
  for (const h of held) saved.push({ snapshot: await st(c).balances.addSnapshot({ ...h, date }), missed: null });
  return { saved };
});

/** POST /api/balances/owed/undo  body: { saved } as the save answered: takes those numbers back, and what they booked as spent. */
route(balancesRoutes, "post", "/balances/owed/undo", { body: readSaved }, async (c, { snapshots, missed }) => {
  const owed = new Set((await st(c).accounts.list()).filter((a) => a.kind === "owed").map((a) => a.name));
  for (const id of missed) if (!owed.has((await st(c).rows.get(id))?.account ?? "")) throw new HTTPException(400, { message: "that was not booked with what you owe" });
  if (missed.length) await st(c).rows.remove(missed);
  for (const id of snapshots) await st(c).balances.archiveSnapshot(id, true);
  return { removed: snapshots.length };
});

/** POST /api/balances/paid-to  body: { ids, bank }: which bank these repayments paid; null: none. Undo: DELETE /api/places/:batch. */
route(balancesRoutes, "post", "/balances/paid-to", {
  body: (b) => (Array.isArray(b?.ids) && b.ids.length && b.ids.every((x: unknown) => typeof x === "string") && (b.bank === null || typeof b.bank === "string") ? { ids: b.ids as string[], bank: b.bank as string | null } : "body must be { ids, bank }"),
}, async (c, { ids, bank }) => st(c).balances.paidTo(ids, bank));

/** PUT /api/loans  body: { loans: [{ name, payments: [{ month, amount }], repaid?, savedIn?: [{ account, upTo? }] }] }: all your loans with set payments. How far they are is in GET /api/balances. */
route(balancesRoutes, "put", "/loans", { body: (b) => validateLoans(b?.loans) }, async (c, loans) => ({ loans: await st(c).balances.saveLoans(loans) }));

function readSaved(b: any): { snapshots: string[]; missed: string[] } | string {
  const ok = Array.isArray(b?.saved) && b.saved.length && b.saved.length <= 100 && b.saved.every((x: any) => typeof x?.snapshot?.id === "string" && (x.missed === null || typeof x.missed === "string"));
  return ok ? { snapshots: b.saved.map((x: any) => x.snapshot.id), missed: b.saved.flatMap((x: any) => x.missed ?? []) } : "body must be { saved }, as the save answered";
}

interface Owed {
  banks: { bank: string; owed: number; missed?: { name: string; category: string } }[];
  held: { account: string; balance: number }[];
  date?: string;
}
function readOwed(b: any): Owed | string {
  const text = (s: unknown) => typeof s === "string" && !!s.trim() && s.length <= 100;
  const sum = (n: unknown) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e9;
  const ok = (x: any) => text(x?.bank) && sum(x.owed) && (x.missed === undefined || (text(x.missed?.name) && text(x.missed?.category)));
  const held = b?.held ?? [];
  if (!Array.isArray(b?.banks) || b.banks.length > 50 || !b.banks.every(ok)) return "banks must be a list of { bank, owed }, owed a number";
  if (!Array.isArray(held) || held.length > 50 || !held.every((x: any) => text(x?.account) && sum(x.balance))) return "held must be a list of { account, balance }, balance a number";
  if (!b.banks.length && !held.length) return "banks must be a list of { bank, owed }, owed a number";
  if (b.date !== undefined && !isDay(b.date)) return "date must be a day that exists, as YYYY-MM-DD";
  return { banks: b.banks.map((x: any) => ({ bank: x.bank.trim(), owed: x.owed, ...(x.missed ? { missed: { name: x.missed.name.trim(), category: x.missed.category } } : {}) })), held: held.map((x: any) => ({ account: x.account, balance: x.balance })), ...(b.date ? { date: b.date } : {}) };
}
