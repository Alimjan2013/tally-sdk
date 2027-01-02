/** What a ledger and an event do by themselves: when, once, and again after something went wrong (src/server/jobs.ts). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEMO, type Mirror } from "../src/server/platform";
import { listAlerts } from "../src/sqlite/alerts";
import { listBackups } from "../src/sqlite/backup";
import { ledgerOf, memoryFiles, OWNER, testApp, type TestApp } from "./helpers/app";

let app: TestApp;
let files: ReturnType<typeof memoryFiles>;
let clock: Date;
const now = () => clock;
const HOUR = 3_600_000;
const get = (path: string) => app.request(path, { headers: { authorization: "Bearer t" } });
const alarm = (name = `ledger ${OWNER}`) => app.alarms.get(name)!;
const jobs = async () => Object.fromEntries((await app.db("ledger", OWNER).query("select * from jobs")).map((j) => [j.name, j]));
/** Lets the time come that the ledger asked for, and wakes it. */
const nextWake = async (kind: "ledger" | "event" = "ledger", id = OWNER) => {
  clock = new Date(alarm(`${kind} ${id}`));
  await app.unit(kind, id).wake();
};

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
  files = memoryFiles();
  clock = new Date("2026-12-30T12:00:00Z"); // a Wednesday
  app = await testApp({ files, now });
});
afterEach(() => (vi.restoreAllMocks(), vi.unstubAllGlobals()));

it("a ledger someone opens is on the clock: books twice a day, a backup every night", async () => {
  await get("/api/me");
  expect(Object.keys(await jobs()).sort()).toEqual(["backup", "books"]);
  expect(alarm().toISOString()).toMatch(/^2026-12-30T16:\d\d:00/);
  await nextWake();
  expect(alarm().toISOString()).toMatch(/^2026-12-31T02:\d\d:00/);
  expect(await listBackups(files, OWNER)).toEqual([]);
  await nextWake();
  expect((await listBackups(files, OWNER)).map((b) => b.day)).toEqual(["2026-12-31"]);
  expect((await jobs()).backup).toMatchObject({ tries: 0, last_error: null });
});

it("woken twice or early does nothing twice; woken days late does it once and goes on from there", async () => {
  await get("/api/me");
  await app.unit("ledger", OWNER).wake();
  expect((await jobs()).books.last_ok_at).toBeNull();
  await nextWake();
  const { last_ok_at } = (await jobs()).books;
  await app.unit("ledger", OWNER).wake();
  expect((await jobs()).books.last_ok_at).toBe(last_ok_at);
  clock = new Date("2027-01-10T10:00:00Z");
  await app.unit("ledger", OWNER).wake();
  expect((await listBackups(files, OWNER)).map((b) => b.day)).toEqual(["2027-01-10"]);
  expect(alarm().getTime()).toBeGreaterThan(clock.getTime());
});

it("a job that was cut off is tried again half an hour later, three times, and then waits for its next time", async () => {
  await get("/api/me");
  clock = new Date(alarm());
  // As if the computer stopped in the middle: written down as begun, never as done.
  await app.db("ledger", OWNER).query("update jobs set due_at = ?, tries = 3 where name = 'books'", [new Date(clock.getTime() - 1).toISOString()]);
  await app.unit("ledger", OWNER).wake();
  const { books } = await jobs();
  expect(books).toMatchObject({ tries: 0, last_error: "It was cut off three times.", last_ok_at: null });
  expect(books.due_at > clock.toISOString()).toBe(true);
});

it("a part that fails is an alert, and the rest still runs", async () => {
  const broken: Mirror = { ledger: OWNER, run: async () => Promise.reject(new Error("The other side is down.")) };
  app = await testApp({ files, now, mirror: broken });
  await get("/api/me");
  expect(Object.keys(await jobs()).sort()).toEqual(["backup", "books", "mirror"]);
  clock = new Date("2026-12-31T05:00:00Z");
  await app.unit("ledger", OWNER).wake();
  const alerts = await listAlerts(app.db("ledger", OWNER));
  expect(alerts.filter((a) => a.kind === "job_failed").map((a) => a.text)).toEqual(["The other side is down."]);
  expect((await jobs()).backup.last_ok_at).not.toBeNull();
  // Nobody else has the copy.
  await app.request("/api/me", { headers: { cookie: "session=bea" } });
  expect((await app.db("ledger", ledgerOf("bea")).query("select name from jobs order by name")).map((j) => j.name)).toEqual(["backup", "books"]);
});

it("a copy that couldn't write some pages is an alert too", async () => {
  app = await testApp({ files, now, mirror: { ledger: OWNER, run: async () => ({ writes: 2, done: true, tables: { rules: { errors: ["No access.", "No access."] } } }) } });
  await get("/api/me");
  clock = new Date((await jobs()).mirror.due_at);
  await app.unit("ledger", OWNER).wake();
  expect((await listAlerts(app.db("ledger", OWNER))).filter((a) => a.kind === "job_failed").map((a) => a.text)).toEqual(["No access. (and 1 more)"]);
});

it("a job that runs more often since this version comes forward", async () => {
  const mirror: Mirror = { ledger: OWNER, run: async () => ({ writes: 0, done: true, tables: {} }) };
  app = await testApp({ files, now, mirror });
  await get("/api/me");
  const daily = (await jobs()).mirror.due_at;
  await app.db("ledger", OWNER).query("update jobs set due_at = '2027-01-04T03:10:00.000Z' where name = 'mirror'");
  app = await testApp({ files, now, mirror, databases: app.dbs }); // started again, as after a deploy
  await get("/api/me");
  expect((await jobs()).mirror.due_at).toBe(daily);
});

it("each ledger has a minute of its own, and `watch` starts one whose alarm was lost", async () => {
  for (const name of ["ann", "bea", "cal"]) await app.request("/api/me", { headers: { cookie: `session=${name}` } });
  expect(new Set(["ann", "bea", "cal"].map((n) => alarm(`ledger ${ledgerOf(n)}`).getUTCMinutes())).size).toBeGreaterThan(1);
  app.alarms.clear();
  expect(await app.front.watch([ledgerOf("ann")])).toEqual({ failed: [] });
  expect(alarm(`ledger ${ledgerOf("ann")}`)).toBeInstanceOf(Date);
});

it("the demo starts over every day, whatever was done to it", async () => {
  const names = async () => ((await (await app.request("/api/accounts?demo=1")).json()) as any).accounts.map((a: any) => a.name);
  const before = await names();
  expect((await app.request("/api/accounts?demo=1", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Prank" }) })).status).toBeLessThan(500);
  await app.store(DEMO).accounts.save({ name: "Prank" });
  expect(await names()).toContain("Prank");
  await nextWake("ledger", DEMO);
  expect(await names()).toEqual(before);
});

it("a shared event is backed up too, and goes on after a restart", async () => {
  const json = (body: unknown) => ({ method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify(body) });
  const { trip } = (await (await app.request("/api/trips", json({ name: "Cabin" }))).json()) as any;
  await app.request(`/api/events/${trip.id}/group`, json({ ownerName: "Me", count: 2 }));
  await nextWake("event", trip.id);
  expect((await listBackups(files, trip.id)).map((b) => b.day)).toEqual(["2026-12-31"]);
  expect(alarm(`event ${trip.id}`).getTime() - clock.getTime()).toBe(24 * HOUR);
  // Another app on the same databases: a server that was started again.
  const again = await testApp({ files, now, databases: app.dbs });
  clock = new Date(clock.getTime() + 24 * HOUR);
  await again.unit("event", trip.id).wake();
  expect(await listBackups(files, trip.id)).toHaveLength(2);
});
