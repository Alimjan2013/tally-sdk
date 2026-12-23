import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkLogin, OWNER_ID } from "../src/core/users";
import { neonStore } from "../src/core/db/neon-store";
import { monthlyReportCron } from "../src/core/db/reports";
import { createTally, memoryStore } from "../src/index";
import { dayOf } from "../src/core/util";
import { view } from "../src/worker/views";
import { testDb } from "./helpers/pglite";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
import api from "../src/worker/api";

const LATE = new Date("2026-11-30T22:30:00Z");
const OTHER = "00000000-0000-4000-8000-000000000002";
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", NEON_AUTH_URL: "https://auth.test" } as any;
const call = async (method: string, path: string, body?: unknown) => {
  const res = await api.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: "Bearer t", "content-type": "application/json" } }, env);
  return { status: res.status, body: (await res.json()) as any };
};

describe("the day it is where you live", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: LATE });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    h.db = await testDb({ empty: true });
    await linkLogin(h.db.root, "auth-owner", OWNER_ID);
    await h.db.root.query("insert into users (id, kind, name) values ($1, 'person', 'Matti')", [OTHER]);
  });
  afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals()));

  it("starts at local midnight", () => {
    expect([dayOf(LATE), dayOf(LATE, "Europe/Athens"), dayOf(LATE, "America/New_York")]).toEqual(["2026-11-30", "2026-12-01", "2026-11-30"]);
  });

  it("is each person's own: one having said it moves nobody else's day, in the same Worker", async () => {
    const [mine, theirs] = [() => neonStore(h.db.as(OWNER_ID)), () => neonStore(h.db.as(OTHER))];
    expect(await mine().today()).toBe("2026-11-30");
    await mine().tell({ timeZone: "Europe/Athens" });
    expect([await mine().today(), await theirs().today()]).toEqual(["2026-12-01", "2026-11-30"]);
    expect([(await mine().balances.summary()).summary.asOf, (await theirs().balances.summary()).summary.asOf]).toEqual(["2026-12-01", "2026-11-30"]);
    // The monthly run at the same moment: November is over for one, October is the last whole month of the other.
    expect([(await monthlyReportCron(mine())).month, (await monthlyReportCron(theirs())).month]).toEqual(["2026-11", "2026-10"]);
  });

  it("a saved answer that depends on the day is built again when you say where you live", async () => {
    const days: string[] = [];
    const store = () => {
      const s = neonStore(h.db.as(OWNER_ID));
      const summary = s.balances.summary;
      s.balances.summary = async (day, f) => (days.push(day!), summary(day, f));
      return s;
    };
    await view(store(), "balances");
    await store().tell({ timeZone: "Europe/Athens" });
    await view(store(), "balances");
    expect(days).toEqual(["2026-11-30", "2026-12-01"]);
  });

  it("the app reads it and saves it; a name that isn't one is refused", async () => {
    expect((await call("GET", "/settings")).body).toEqual({ currency: "EUR", timeZone: null });
    expect((await call("PUT", "/settings", { timeZone: "Nowhere/City" })).status).toBe(400);
    expect((await call("PUT", "/settings", { timeZone: "Europe/Athens" })).body).toEqual({ currency: "EUR", timeZone: "Europe/Athens" });
    expect((await call("GET", "/settings")).body.timeZone).toBe("Europe/Athens");
  });

  it("works without a database, and an app can still fix the day", async () => {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({ timeZone: "Asia/Tokyo" });
    expect(await tally.today()).toBe("2026-12-01");
    await expect(tally.tell({ timeZone: "Mars" })).rejects.toThrow(/time zone|timeZone/i);
    expect(await createTally({ store: memoryStore(), today: () => "2026-01-02" }).today()).toBe("2026-01-02");
  });
});
