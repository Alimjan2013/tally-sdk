import { beforeAll, describe, expect, it, vi } from "vitest";
import { OWNER, testApp, type TestApp } from "./helpers/app";

const h = vi.hoisted(() => ({ read: { store: "Corner Market", date: "2026-12-10", currency: "EUR", total: 7.20, items: [{ item: "oranges", original: "LARANJA", price: 3.2, discount: false, subCategory: "Fruit & veg" }, { item: "olive bread", original: "YOG", price: 4, discount: false, subCategory: "Dairy" }] } as any, calls: 0 }));
vi.mock("../src/core/receipts", async (orig) => ({ ...(await orig<any>()), readReceipt: async (ai: { fetch: typeof fetch }) => {
    if (!(await ai.fetch("https://ai.test")).ok) throw new Error("OpenAI 429");
    if (!h.read) throw new Error("nothing to read");
    return h.calls++, h.read;
  },
}));

let app: TestApp;
const owner = (method = "GET", body?: unknown) => ({ method, headers: { Authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const scan = (token: string, files: Uint8Array[] = [JPEG]) => {
  const form = new FormData();
  files.forEach((f, i) => form.append(`p${i}`, new Blob([f as BlobPart], { type: "image/jpeg" }), `p${i}.jpg`));
  return app.request("/share/scan", { method: "POST", headers: { "x-share-token": token }, body: form });
};

describe("receipt scans from a share link", () => {
  let event: string;
  beforeAll(async () => {
    app = await testApp({ settings: { AI_API_KEY: "k" } });
    vi.stubGlobal("fetch", async () => new Response("ok"));
    event = ((await (await app.request("/api/trips", owner("POST", { name: "Rome" }))).json()) as any).trip.id;
    await app.request(`/api/events/${event}/group`, owner("POST", { ownerName: "Robin", count: 3 }));
  });
  const link = async (body: object = {}) => ((await (await app.request(`/api/events/${event}/links`, owner("POST", body))).json()) as any).token as string;

  it("reads the receipt into items in cents, keeps nothing, and counts down the link's week", async () => {
    const t = await link({ scansPerWeek: 2 });
    expect(((await (await app.request("/share", { headers: { "x-share-token": t } })).json()) as any).scansLeft).toBe(2);
    const r = await scan(t);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ store: "Corner Market", date: "2026-12-10", total: 720, items: [{ name: "oranges", cents: 320 }, { name: "olive bread", cents: 400 }], scansLeft: 1 });
    expect((await scan(t)).status).toBe(200);
    const no = await scan(t);
    expect(no.status).toBe(429);
    expect(((await no.json()) as any).error).toMatch(/2 receipt scans this week/);
    // Another link has its own week; the owner sees every scan.
    expect((await scan(await link())).status).toBe(200);
    expect(((await (await app.request(`/api/events/${event}/group`, owner())).json()) as any).scansThisWeek).toBe(3);
  });

  it("refuses what isn't a photo, too many photos, and a link that is closed or off", async () => {
    const t = await link();
    const before = h.calls;
    expect((await scan(t, [new TextEncoder().encode("<svg onload=alert(1)>")])).status).toBe(415);
    expect((await scan(t, [JPEG, JPEG, JPEG, JPEG])).status).toBe(400);
    expect(h.calls).toBe(before);
    await app.request(`/api/events/${event}/lock`, owner("POST"));
    expect((await scan(t)).status).toBe(403);
    await app.request(`/api/events/${event}/lock`, owner("DELETE"));
    await app.request(`/api/events/${event}/links`, owner("DELETE"));
    expect((await scan(t)).status).toBe(404);
  });

  it("stops at the owner's daily cap across links, and without an API key there is no scanning", async () => {
    const t = await link();
    const { settings } = app;
    settings.SHARE_SCANS_PER_DAY = "3";
    expect((await scan(t)).status).toBe(429);
    delete settings.SHARE_SCANS_PER_DAY;
    delete settings.AI_API_KEY;
    expect((await scan(t)).status).toBe(503);
    settings.AI_API_KEY = "k";
    // A link is no way round the owner's AI allowance: every scan above counted, and this one is over it.
    const used = async () => (await app.db("ledger", OWNER).query("select sum(n) as n from ai_calls"))[0]!.n as number;
    const n = await used();
    expect(n).toBeGreaterThan(0);
    settings.SHARE_SCANS_PER_DAY = "99";
    settings.AI_CALLS_PER_DAY = String(n);
    expect((await scan(await link())).status).toBe(429);
    expect(await used()).toBe(n);
    delete settings.SHARE_SCANS_PER_DAY;
    delete settings.AI_CALLS_PER_DAY;
  });

  it("says so when the reader fails, and what is left", async () => {
    const t = await link({ scansPerWeek: 2 });
    const { read } = h;
    h.read = null;
    const r = await scan(t);
    h.read = read;
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: "The receipt couldn't be read now. Type the amounts instead.", scansLeft: 1 });
  });

  it("a receipt in another currency can't be split item by item", async () => {
    const t = await link();
    h.read = { ...h.read, currency: "USD" };
    const r = await scan(t);
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).error).toMatch(/USD/);
  });
});
