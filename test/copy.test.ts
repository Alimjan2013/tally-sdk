/** The copy someone downloads and keeps: everything is in it, it opens without tally, and a working tally comes out of it. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openServer, restoreCopy, type Server } from "../src/node";
import { newFileKey } from "../src/server/files";
import { unzip } from "../src/server/zip";
import { copyDue, listAlerts } from "../src/sqlite/alerts";
import { cookieSignIn, ledgerOf, memoryFiles, OWNER, testApp } from "./helpers/app";

const servers: Server[] = [];
const folders: string[] = [];
const folder = () => folders[folders.push(mkdtempSync(join(tmpdir(), "tally-copy-"))) - 1]!;
const clock = new Date("2026-12-29T12:00:00Z");
function serve(path: string) {
  const server = openServer(path, { settings: { API_TOKEN: "t" }, owner: OWNER, signIn: cookieSignIn, now: () => clock, fetch: async () => Response.json({}, { status: 503 }) });
  servers.push(server);
  return (method: string, url: string, body?: unknown, headers: Record<string, string> = { authorization: "Bearer t" }) =>
    server.fetch(new Request(`https://tally.test${url}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));
}
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true });
});

const PHOTO = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 251);
const CSV = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCard Payment,Current,2026-12-01 10:00:00,2026-12-02 10:00:00,Corner Shop,-12.34,0.00,EUR,COMPLETED,100.00\n";

it("brings everything back on another computer: payments, photos, shared events, and nobody else's", async () => {
  const from = serve(folder());
  expect((await from("POST", "/import/revolut", CSV)).status).toBe(200);
  const event = ((await (await from("POST", "/api/trips", { name: "Cabin" })).json()) as any).trip.id;
  await from("POST", `/api/events/${event}/group`, { ownerName: "Me", count: 2 });
  const files = servers[0]!.folder.files;
  const key = `${newFileKey(OWNER, clock)}/1.jpg`;
  await files.put(key, PHOTO.buffer, "image/jpeg");
  // An older photo says no ledger, only the receipt does; and someone else's is not in the copy.
  const old = "documents/2026-11-30/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10";
  await files.put(`${old}/1.png`, PHOTO.slice(0, 10).buffer, "image/png");
  const store = await servers[0]!.folder.store(OWNER);
  await store.apply([{ op: "addFact", fact: { id: crypto.randomUUID(), type: "document", source: "receipt", externalId: null, account: null, date: "2026-11-30", amount: 1, currency: "EUR", data: { fileKey: old, items: [] } } as any }]);
  await files.put(`${newFileKey(ledgerOf("ann"), clock)}/1.jpg`, PHOTO.buffer, "image/jpeg");
  // What last night's run keeps of the event.
  await files.put(`backups/${event}/2026-12-29.ndjson`, await eventText(event), "application/x-ndjson");

  const r = await from("GET", "/api/copy");
  expect([r.status, r.headers.get("content-disposition")]).toEqual([200, 'attachment; filename="tally-2026-12-29.zip"']);
  const zip = new Uint8Array(await r.arrayBuffer());
  expect(unzip(zip).map((f) => f.name)).toEqual(["ledger.ndjson", `events/${event}.ndjson`, key, `${old}/1.png`]);

  const to = folder();
  expect(await restoreCopy(to, zip)).toMatchObject({ id: OWNER, files: 2 });
  await expect(restoreCopy(to, zip)).rejects.toThrow("already");
  const back = serve(to);
  for (const path of ["/api/ledger", "/api/trips", `/api/events/${event}/group`]) expect(await (await back("GET", path)).json(), path).toEqual(await (await from("GET", path)).json());
  const photo = await back("GET", `/api/files/${key}`);
  expect([photo.headers.get("content-type"), new Uint8Array(await photo.arrayBuffer())]).toEqual(["image/jpeg", PHOTO]);
});

/** The event's own backup, made the way the nightly job does. */
async function eventText(id: string): Promise<string> {
  const { DatabaseSync } = await import("node:sqlite");
  const { nodeDb } = await import("../src/node");
  const { dumpLedger } = await import("../src/sqlite/backup");
  const sqlite = new DatabaseSync(join(folders[0]!, "events", `${id}.sqlite`));
  const text = await dumpLedger(nodeDb(sqlite), id);
  sqlite.close();
  return text!;
}

it("is a zip any program opens, and one that is cut off or damaged is refused", async () => {
  const app = await testApp({ files: memoryFiles() });
  const zip = new Uint8Array(await (await app.request("/api/copy", { headers: { authorization: "Bearer t" } })).arrayBuffer());
  const file = join(folder(), "copy.zip");
  writeFileSync(file, zip);
  expect(execFileSync("python3", ["-I", "-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip(), z.namelist())", file], { encoding: "utf8" }).trim()).toBe("None ['ledger.ndjson']");
  expect(() => unzip(zip.slice(0, -5))).toThrow("cut off");
  const bad = zip.slice();
  bad[200]! ^= 1;
  expect(() => unzip(bad)).toThrow("damaged");
});

it("asks for the next one from the 1st, only after a first one, and not again that month", async () => {
  const app = await testApp({ files: memoryFiles(), now: () => clock });
  const db = app.db("ledger", OWNER);
  const due = async (today: string) => (await copyDue(db, today), (await listAlerts(db)).filter((a) => a.kind === "copy_due").map((a) => [a.ref, a.detail.last]));
  expect(await due("2026-12-28")).toEqual([]);
  // Broken off halfway: that one isn't kept anywhere.
  await (await app.request("/api/copy", { headers: { authorization: "Bearer t" } })).body!.cancel();
  expect(await due("2027-01-01")).toEqual([]);
  await (await app.request("/api/copy", { headers: { authorization: "Bearer t" } })).arrayBuffer();
  expect(await due("2026-12-30")).toEqual([]);
  expect(await due("2027-01-01")).toEqual([["2027-01", "2026-12-29"]]);
  expect(await due("2027-02-01")).toEqual([["2027-02", "2026-12-29"]]);
});
