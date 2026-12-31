/** The real ledger, event and front on the Node adapter (test/node.test.ts tests the adapter's own parts). */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTally } from "../src/index";
import { openServer, type Server } from "../src/node";
import { cookieSignIn, ledgerOf, OWNER } from "./helpers/app";

let path: string;
let server: Server;
let clock = new Date("2026-12-29T12:00:00Z");
const start = () => openServer(path, { settings: { API_TOKEN: "t" }, owner: OWNER, signIn: cookieSignIn, now: () => clock, fetch: async () => Response.json({}, { status: 503 }) });
const restart = async () => {
  await server.close();
  server = start();
};
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  clock = new Date("2026-12-29T12:00:00Z");
  path = mkdtempSync(join(tmpdir(), "tally-server-"));
  server = start();
});
afterEach(async () => {
  await server.close();
  rmSync(path, { recursive: true });
});

const asks = (headers: Record<string, string>) => async (method: string, url: string, body?: unknown) => {
  const r = await server.fetch(new Request(`https://tally.test${url}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
const owner = asks({ authorization: "Bearer t" });
const ann = asks({ cookie: "session=ann" });
const backups = async (id: string) => (await server.folder.files.list("")).filter((f) => f.key.includes(id) && f.key.endsWith(".ndjson")).map((f) => f.key);

it("each account has a ledger of its own, kept over a restart; nobody and a made-up link make none", async () => {
  expect((await owner("POST", "/api/trips", { name: "Cabin" })).status).toBeLessThan(300);
  expect((await ann("GET", "/api/trips")).body.trips).toEqual([]);
  await restart();
  expect((await owner("GET", "/api/trips")).body.trips).toMatchObject([{ name: "Cabin" }]);
  expect((await asks({})("GET", "/api/trips")).status).toBe(401);
  const made = `${"0".repeat(8)}-0000-4000-8000-${"9".repeat(12)}`;
  for (const header of ["x-share-token", "x-upload-token"]) expect((await asks({ [header]: `${made}.${"x".repeat(43)}` })("GET", header === "x-share-token" ? "/share" : "/upload")).status).toBe(404);
  expect(server.folder.ledgers().sort()).toEqual([OWNER, ledgerOf("ann")].sort());
  expect(readdirSync(join(path, "events"))).toEqual([]);
});

it("a friend's change in a shared event is there for the owner, also after a restart", async () => {
  const id = (await owner("POST", "/api/trips", { name: "Cabin" })).body.trip.id;
  const [me, friend] = (await owner("POST", `/api/events/${id}/group`, { ownerName: "Me", count: 2 })).body.group.members;
  const { token } = (await owner("POST", `/api/events/${id}/links`, { days: 30 })).body;
  expect(readdirSync(join(path, "events"))).toEqual([`${id}.sqlite`]);
  await restart();
  const guest = asks({ "x-share-token": token, "x-member": friend.id });
  const cost = { title: "Food", cents: 3000, paidBy: friend.id, split: { by: "weights", weights: { [me.id]: 1, [friend.id]: 1 } } };
  expect((await guest("POST", "/share/costs", cost)).status).toBeLessThan(300);
  await restart();
  expect(JSON.stringify((await owner("GET", `/api/events/${id}/group`)).body)).toContain("Food");
});

it("what came due while it was off is done after the restart, and the next moment is set", async () => {
  await owner("POST", "/api/trips", { name: "Cabin" });
  expect(await backups(OWNER)).toEqual([]);
  clock = new Date("2026-12-31T12:00:00Z");
  await restart();
  await vi.waitFor(async () => expect(await backups(OWNER)).toHaveLength(1), 5000);
  // And not again before the next day.
  clock = new Date("2026-12-31T23:00:00Z");
  await restart();
  await new Promise((r) => setTimeout(r, 100));
  expect(await backups(OWNER)).toHaveLength(1);
  clock = new Date("2027-01-01T12:00:00Z");
  await restart();
  await vi.waitFor(async () => expect(await backups(OWNER)).toHaveLength(2), 5000);
});

it("code in the same process and the API see each other's changes, and a ledger only code opened gets its jobs too", async () => {
  const tally = createTally({ store: await server.folder.store(OWNER) });
  await tally.trips.create({ name: "From code" });
  await owner("POST", "/api/trips", { name: "From the API" });
  expect((await tally.trips.list()).map((t) => t.name).sort()).toEqual(["From code", "From the API"]);
  const robin = ledgerOf("robin");
  await createTally({ store: await server.folder.store(robin) }).trips.create({ name: "Only code" });
  await restart(); // finds it and plans its jobs,
  await restart(); // which closing waits for, so before the clock moves on
  clock = new Date("2026-12-31T12:00:00Z");
  await restart();
  await vi.waitFor(async () => expect(await backups(robin)).toHaveLength(1), 5000);
});
