/// <reference types="@cloudflare/vitest-plugin/types" />
/** All of tally inside Cloudflare's own runtime: what the tests in memory can't show. */
import { env as bound, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { objectOf, r2Files, type Bindings } from "../../../src/cloudflare";
import { newToken } from "../../../src/core/tokens";
import { unzip } from "../../../src/server/zip";
import { ledgerOf, OWNER } from "./accounts";
import worker from "./worker";

const env = bound as unknown as Required<Bindings>;
const call = async (who: Record<string, string>, path: string, method = "GET", body?: unknown) => {
  const res: Response = await (exports as any).default.fetch(`https://tally.test${path}`, { method, headers: { ...who, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const token = { Authorization: "Bearer t" };
const as = (name: string) => ({ cookie: `session=${name}` });
const ledger = (id: string) => objectOf(env.LEDGERS, id, "eu") as any;
const event = (id: string) => objectOf(env.EVENTS, id, "eu") as any;
const alarmOf = async (stub: any) => (await stub.state()).wakesAt as number | null;

const CSV = `Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance
Card Payment,Current,2026-11-03 10:00:00,2026-11-04 10:00:00,Corner shop,-12.50,0.00,EUR,COMPLETED,100.00
Card Payment,Current,2026-11-05 10:00:00,2026-11-06 10:00:00,Bakery,-7.50,0.00,EUR,COMPLETED,92.50
`;

describe("tally on Cloudflare", () => {
  it("imports a bill, keeps it when the object is put away, and asks to be woken", async () => {
    expect(await call(token, "/import/revolut", "POST", CSV)).toMatchObject({ status: 200 });
    const before = await call(token, "/api/ledger");
    expect(before.body.rows).toHaveLength(2);
    expect(await alarmOf(ledger(OWNER))).toBeGreaterThan(Date.now());
    await evictDurableObject(ledger(OWNER));
    expect((await call(token, "/api/ledger")).body.rows).toEqual(before.body.rows);
  });

  it("gives each person a ledger of their own", async () => {
    expect((await call({}, "/api/ledger")).status).toBe(401);
    expect((await call(as("bea"), "/api/ledger")).body.rows).toEqual([]);
  });

  it("does its nightly work by alarm: the backup is in R2 and the next moment is set", async () => {
    await call(as("ann"), "/api/me");
    const id = ledgerOf("ann");
    await runInDurableObject(ledger(id), (_: unknown, state: DurableObjectState) => void state.storage.sql.exec("update jobs set due_at = '2026-01-01T00:00:00.000Z' where name = 'backup'"));
    expect(await runDurableObjectAlarm(ledger(id))).toBe(true);
    expect((await call(as("ann"), "/api/backups")).body.files).toHaveLength(1);
    expect((await r2Files(env.FILES).list(`backups/${id}/`))).toHaveLength(1);
    expect(await alarmOf(ledger(id))).toBeGreaterThan(Date.now());
  });

  it("hands over a copy of everything, with the photos from R2", async () => {
    await call(as("ann"), "/api/me");
    const key = `documents/${ledgerOf("ann")}/2026-12-01/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10/1.jpg`;
    await r2Files(env.FILES).put(key, new Uint8Array(3_000_000).buffer, "image/jpeg");
    const r = (await (exports as any).default.fetch("https://tally.test/api/copy", { headers: as("ann") })) as Response;
    expect(unzip(new Uint8Array(await r.arrayBuffer())).map((f) => [f.name, f.data.length])).toEqual([["ledger.ndjson", expect.any(Number)], [key, 3_000_000]]);
  });

  it("shares an event through an object of its own, which a friend's link opens and nothing else", async () => {
    const trip = (await call(token, "/api/trips", "POST", { name: "Cabin", start: "2026-12-20", end: "2026-12-22" })).body.trip.id;
    expect((await call(token, `/api/events/${trip}/group`, "POST", { ownerName: "Me", count: 2 })).status).toBe(200);
    const link = (await call(token, `/api/events/${trip}/links`, "POST", { days: 30 })).body.token;
    await evictDurableObject(event(trip));
    const page = await call({ "x-share-token": link }, "/share");
    expect(page.body).toMatchObject({ event: { name: "Cabin" }, members: [{ name: "Me" }, { name: "Person 2" }] });
    expect((await call({ "x-share-token": link }, "/api/ledger")).status).toBe(401);
    expect(await alarmOf(event(trip))).toBeGreaterThan(Date.now());
  });

  it("makes no tables for a link someone made up", async () => {
    const id = crypto.randomUUID();
    expect((await call({ "x-share-token": newToken(id) }, "/share")).status).toBe(404);
    expect((await call({ "x-upload-token": newToken(id) }, "/upload")).status).toBe(404);
    for (const stub of [event(id), ledger(id)]) expect(await stub.state()).toMatchObject({ steps: null, wakesAt: null });
  });

  it("starts a ledger again whose alarm got lost", async () => {
    await call(token, "/api/me");
    await runInDurableObject(ledger(OWNER), (_: unknown, state: DurableObjectState) => state.storage.deleteAlarm());
    await worker.scheduled({} as any, env);
    expect(await alarmOf(ledger(OWNER))).toBeGreaterThan(Date.now());
  });

  it("puts a backup in place of a ledger, and the app shows that one at once", async () => {
    await call(as("cat"), "/import/revolut", "POST", CSV);
    const id = ledgerOf("cat");
    const { key } = (await call(as("cat"), "/api/backups", "POST")).body;
    await call(as("cat"), "/import/revolut", "POST", CSV.replaceAll("2026-11", "2026-10"));
    expect((await call(as("cat"), "/api/ledger")).body.rows).toHaveLength(4);
    await ledger(id).loadBackup(await (await env.FILES.get(key))!.text(), { replace: true });
    expect((await call(as("cat"), "/api/ledger")).body.rows).toHaveLength(2);
  });
});
