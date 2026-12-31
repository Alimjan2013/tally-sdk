import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { dayOf } from "../src/core/util";
import { view } from "../src/server/reads";
import { ledgerOf, testApp, type TestApp } from "./helpers/app";


let app: TestApp;
const LATE = new Date("2026-11-30T22:30:00Z");
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: "Bearer t", "content-type": "application/json" } });
  return { status: res.status, body: (await res.json()) as any };
};

describe("the day it is where you live", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: LATE });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    app = await testApp({ empty: true });
    await app.request("/api/me", { headers: { cookie: "session=matti" } });
  });
  afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals()));

  it("starts at local midnight", () => {
    expect([dayOf(LATE), dayOf(LATE, "Europe/Athens"), dayOf(LATE, "America/New_York")]).toEqual(["2026-11-30", "2026-12-01", "2026-11-30"]);
  });

  it("is each person's own: one having said it moves nobody else's day, in the same server", async () => {
    const [mine, theirs] = [() => app.store(), () => app.store(ledgerOf("matti"))];
    expect(await mine().today()).toBe("2026-11-30");
    await mine().tell({ timeZone: "Europe/Athens" });
    expect([await mine().today(), await theirs().today()]).toEqual(["2026-12-01", "2026-11-30"]);
    expect([(await mine().balances.summary()).summary.asOf, (await theirs().balances.summary()).summary.asOf]).toEqual(["2026-12-01", "2026-11-30"]);
  });

  it("a saved answer that depends on the day is built again when you say where you live", async () => {
    const days: string[] = [];
    const store = app.store();
    const summary = store.balances.summary;
    store.balances.summary = async (day, f) => (days.push(day!), summary(day, f));
    await view(store, "balances");
    await store.tell({ timeZone: "Europe/Athens" });
    await view(store, "balances");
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
