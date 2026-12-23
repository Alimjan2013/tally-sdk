import { Hono } from "hono";
import { isTimeZone } from "../../core/time-zone";
import { st, type AppType } from "../context";
import { route } from "../route";
import { view } from "../views";

export const settingsRoutes = new Hono<AppType>();

/** GET /api/settings -> { currency, timeZone }: your home currency, and where you live (null: not said yet, so days start at midnight UTC). */
settingsRoutes.get("/settings", async (c) => c.json(await view(st(c), "settings")));

/** PUT /api/settings {timeZone: "Europe/Paris"} -> where you live: a new day and month start at its midnight. */
route(settingsRoutes, "put", "/settings", { ids: [], body: (b) => (isTimeZone(b?.timeZone) ? { timeZone: b.timeZone as string } : 'timeZone must be a name like "Europe/Paris"') }, async (c, said) => {
  await st(c).tell(said);
  const { currency, timeZone } = await st(c).know();
  return { currency, timeZone };
});
