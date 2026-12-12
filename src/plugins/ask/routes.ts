import { Hono } from "hono";
import { ask, askOffline, type AskGroup } from "./ask";
import type { AskTurn } from "./ask-types";
import { validatePatch } from "../../core/ledger";
import { type Txn } from "../../core/report";
import { createTrip, listTrips } from "../../core/trips";
import { HTTPException } from "hono/http-exception";
import { engineStore, st, today, UUID_RE, type AppType } from "../../worker/context";
import { route } from "../../worker/route";

export const askRoutes = new Hono<AppType>();

// ---------- Ask tally ----------

/**
 * POST /api/ask {question, history?: [{q, a}]} -> an answer with the chart and rows behind it,
 * and maybe a proposed change (nothing is written here).
 */
route(
  askRoutes,
  "post",
  "/ask",
  {
    ids: [],
    body: (b) => {
      const question = typeof b?.question === "string" ? b.question.trim().slice(0, 1000) : "";
      if (!question) return "Ask a question.";
      const history: AskTurn[] = Array.isArray(b.history) ? b.history.filter((h: any) => typeof h?.q === "string" && typeof h?.a === "string").slice(-4) : [];
      return { question, history };
    },
  },
  async (c, { question, history }) => {
  const now = today();
  if (!c.env.OPENAI_API_KEY && !c.get("demo")) throw new HTTPException(503, { message: "Ask tally needs the OPENAI_API_KEY secret." });
  // Trips (tags) show to Ask as groups flagged isTrip, with your net cost as the final cost.
  const groupsFor = async (): Promise<AskGroup[]> => {
    const [groups, trips] = await Promise.all([st(c).listGroups(), listTrips(engineStore(c.env).db)]);
    return [
      ...trips.map((t) => ({
        id: t.id, name: t.name, isTrip: true, date: t.start, notes: t.notes,
        paid: t.myShare, paidBack: Math.round((t.myShare - t.netCost) * 100) / 100, netCost: t.netCost,
        rows: t.rows.map(({ id, date, name, account, amountEur, kind }) => ({ id, date, name, account, amountEur, kind })),
        myShare: t.netCost,
      })),
      ...groups,
    ];
  };
  const [rows, groups, categories, know] = await Promise.all([st(c).listTxns("2020-01-01", now), groupsFor().catch(() => st(c).listGroups()), st(c).categoryOptions(), st(c).know()]);
  // The demo has no OpenAI key: it answers a few questions from the same tools, without a model.
  if (!c.env.OPENAI_API_KEY) return askOffline({ rows, groups, categories, know, today: now }, question);
  try {
    return await ask({ apiKey: c.env.OPENAI_API_KEY, model: c.env.OPENAI_ASK_MODEL || c.env.OPENAI_MODEL }, { rows, groups, categories, know, today: now }, question, history);
  } catch (e) {
    console.error("ask", e);
    throw new HTTPException(502, { message: (e as Error).message });
  }
  },
);

/**
 * POST /api/ask/apply {changes: [{id, patch}], newGroup?} -> applies a proposal you tapped.
 * Undo sends the `before` values back the same way.
 */
route(
  askRoutes,
  "post",
  "/ask/apply",
  {
    ids: [],
    body: (b) => {
      const raw: any[] = Array.isArray(b?.changes) ? b.changes.slice(0, 200) : [];
      if (!raw.length) return "No changes.";
      const changes = raw.map((x) => ({ id: String(x?.id ?? ""), patch: validatePatch(x?.patch) }));
      const bad = changes.find((x) => typeof x.patch === "string");
      if (bad) return bad.patch as string;
      if (changes.some((x) => !UUID_RE.test(x.id))) return "bad id";
      const newGroup = typeof b.newGroup === "string" && b.newGroup.trim() ? b.newGroup.trim().slice(0, 80) : null;
      return { changes: changes as { id: string; patch: object }[], newGroup };
    },
  },
  async (c, { changes, newGroup }) => {
    let tripId: string | null = null;
    if (newGroup) {
      // A new trip from Ask is a trip tag.
      const db = engineStore(c.env).db;
      const existing = (await listTrips(db)).find((t) => t.name.toLowerCase() === newGroup.toLowerCase());
      tripId = existing?.id ?? (await createTrip(db, { name: newGroup })).id;
    }
    const rows: Txn[] = [];
    const errors: string[] = [];
    for (const { id, patch } of changes) {
      try {
        rows.push(await st(c).updateTxn(id, { ...patch, ...(tripId ? { trip: tripId, group: null } : {}) }));
      } catch (e) {
        errors.push(`${id}: ${(e as Error).message}`);
      }
    }
    return { rows, groupId: tripId, errors };
  },
);
