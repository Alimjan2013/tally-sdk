import { beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";

const h = vi.hoisted(() => ({ db: null as any, read: { store: "Corner Market", date: "2026-12-10", currency: "EUR", total: 7.20, items: [{ item: "oranges", original: "LARANJA", price: 3.2, discount: false, subCategory: "Fruit & veg" }, { item: "olive bread", original: "YOG", price: 4, discount: false, subCategory: "Dairy" }] } as any, calls: 0 }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/core/receipts", async (orig) => ({ ...(await orig<any>()), readReceipt: async (ai: { fetch: typeof fetch }) => {
    if (!(await ai.fetch("https://ai.test")).ok) throw new Error("OpenAI 429");
    return h.calls++, h.read;
  },
}));
import api from "../src/worker/api";
import { shareRoutes } from "../src/worker/routes/share";

const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", AI_API_KEY: "k" } as any;
const owner = (method = "GET", body?: unknown) => ({ method, headers: { Authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const scan = (token: string, files: Uint8Array[] = [JPEG], e = env) => {
  const form = new FormData();
  files.forEach((f, i) => form.append(`p${i}`, new Blob([f as BlobPart], { type: "image/jpeg" }), `p${i}.jpg`));
  return shareRoutes.request("/scan", { method: "POST", headers: { "x-share-token": token }, body: form }, e);
};

describe("receipt scans from a share link", () => {
  let event: string;
  beforeAll(async () => {
    h.db = await testDb();
    vi.stubGlobal("fetch", async () => new Response("ok"));
    event = ((await (await api.request("/trips", owner("POST", { name: "Rome" }), env)).json()) as any).trip.id;
    await api.request(`/events/${event}/group`, owner("POST", { ownerName: "Robin", count: 3 }), env);
  });
  const link = async (body: object = {}) => ((await (await api.request(`/events/${event}/links`, owner("POST", body), env)).json()) as any).token as string;

  it("reads the receipt into items in cents, keeps nothing, and counts down the link's week", async () => {
    const t = await link({ scansPerWeek: 2 });
    expect(((await (await shareRoutes.request("/", { headers: { "x-share-token": t } }, env)).json()) as any).scansLeft).toBe(2);
    const r = await scan(t);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ store: "Corner Market", date: "2026-12-10", total: 720, items: [{ name: "oranges", cents: 320 }, { name: "olive bread", cents: 400 }], scansLeft: 1 });
    expect((await scan(t)).status).toBe(200);
    const no = await scan(t);
    expect(no.status).toBe(429);
    expect(((await no.json()) as any).error).toMatch(/2 receipt scans this week/);
    // Another link has its own week; the owner sees every scan.
    expect((await scan(await link())).status).toBe(200);
    expect(((await (await api.request(`/events/${event}/group`, owner(), env)).json()) as any).scansThisWeek).toBe(3);
  });

  it("refuses what isn't a photo, too many photos, and a link that is closed or off", async () => {
    const t = await link();
    const before = h.calls;
    expect((await scan(t, [new TextEncoder().encode("<svg onload=alert(1)>")])).status).toBe(415);
    expect((await scan(t, [JPEG, JPEG, JPEG, JPEG])).status).toBe(400);
    expect(h.calls).toBe(before);
    await api.request(`/events/${event}/lock`, owner("POST"), env);
    expect((await scan(t)).status).toBe(403);
    await api.request(`/events/${event}/lock`, owner("DELETE"), env);
    await api.request(`/events/${event}/links`, owner("DELETE"), env);
    expect((await scan(t)).status).toBe(404);
  });

  it("stops at the owner's daily cap across links, and without an API key there is no scanning", async () => {
    const t = await link();
    expect((await scan(t, [JPEG], { ...env, SHARE_SCANS_PER_DAY: "3" })).status).toBe(429);
    expect((await scan(t, [JPEG], { ...env, AI_API_KEY: undefined })).status).toBe(503);
    // A link is no way round the owner's AI allowance: every scan above counted, and this one is over it.
    const [{ n }] = await h.db.query("select n from ai_calls");
    expect(n).toBeGreaterThan(0);
    expect((await scan(await link(), [JPEG], { ...env, SHARE_SCANS_PER_DAY: "99", AI_CALLS_PER_DAY: String(n) })).status).not.toBe(200);
    expect((await h.db.query("select n from ai_calls"))[0].n).toBe(n);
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
