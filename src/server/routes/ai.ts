/** The AIs connected over MCP, as their user sees them: who may do what, and what they changed. */
import { Hono } from "hono";
import { AI_ACCESS, listAiApps, listAiChanges, setAiAccess, undoAiChange, type AiAccess } from "../../sqlite/ai-apps";
import { st, type AppType } from "../context";
import { route } from "../route";

export const aiRoutes = new Hono<AppType>();

/** GET /api/ai -> { apps, changes (the last 50) }. */
route(aiRoutes, "get", "/ai", {}, async (c) => {
  const [apps, changes] = await Promise.all([listAiApps(st(c).db), listAiChanges(st(c).db)]);
  return { apps, changes };
});

const access = (b: any): { client: string; access: AiAccess } | string =>
  typeof b?.client === "string" && b.client && b.client.length <= 500 && AI_ACCESS.includes(b.access) ? { client: b.client, access: b.access } : `send { client, access: ${AI_ACCESS.join(" | ")} }`;

/** PUT /api/ai/access {client, access: "read" | "edit" | "off"} -> what this AI may do from now on; "off" cuts it off. */
route(aiRoutes, "put", "/ai/access", { body: access }, async (c, { client, access }) => {
  await setAiAccess(st(c).db, client, access);
  return { apps: await listAiApps(st(c).db) };
});

/** POST /api/ai/changes/:id/undo -> takes back everything one change did. */
route(aiRoutes, "post", "/ai/changes/:id/undo", {}, (c, _in, id) => undoAiChange(st(c), id));
