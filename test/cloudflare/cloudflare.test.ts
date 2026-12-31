/// <reference types="@cloudflare/vitest-plugin/types" />
import { env as bound, exports } from "cloudflare:workers";
import { createExecutionContext, evictDurableObject, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { durableDb } from "../../src/cloudflare/db";
import { r2Files } from "../../src/cloudflare/files";
import { durableHost, objectOf } from "../../src/cloudflare/host";
import { loadBackup, saveBackup } from "../../src/sqlite/backup";
import { migrate } from "../../src/sqlite/migrate";
import { EVENT, LEDGER } from "../../src/sqlite/schema";
import { dbContract, filesContract, hostContract } from "../../src/testing";
import worker, { idOf, type TrialEnv } from "./trial/worker";

const env = bound as unknown as TrialEnv;
const call = async (path: string, method = "GET"): Promise<any> => {
  const res = await (exports as any).default.fetch(`https://trial.example/${path}`, { method, headers: { authorization: "Bearer test" } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const object = (id: string) => objectOf(env.LEDGERS, idOf(id), env.PLACE);
const inside = <T>(id: string, run: (db: ReturnType<typeof durableDb>, state: DurableObjectState) => Promise<T>) =>
  runInDurableObject(object(id) as any, (_: unknown, state: DurableObjectState) => run(durableDb(state.storage), state));

describe("what every platform does the same", () => {
  let n = 0;
  // The database only exists inside its object, so the whole case runs there.
  for (const [i, { name }] of dbContract(() => { throw new Error("only for the names"); }).entries()) it(name, () => inside(`contract-${i}`, (db) => dbContract(() => db)[i]!.run()));
  const files = r2Files(env.FILES);
  const under = (prefix: string): typeof files => ({
    put: (key, ...rest) => files.put(prefix + key, ...rest),
    get: async (key) => { const f = await files.get(prefix + key); return f && { ...f, key: f.key.slice(prefix.length) }; },
    list: async (start) => (await files.list(prefix + start)).map((f) => ({ ...f, key: f.key.slice(prefix.length) })),
    delete: (key) => files.delete(prefix + key),
  });
  for (const c of filesContract(() => under(`contract-${n++}/`))) it(c.name, c.run);
  for (const c of hostContract(async () => {
    const used = new Map<string, any>();
    const all = durableHost(env.LEDGERS, env.EVENTS, env.PLACE);
    const host: typeof all = {
      ledger: (id) => (used.set(`l${id}`, objectOf(env.LEDGERS, id, env.PLACE)), all.ledger(id)),
      event: (id) => (used.set(`e${id}`, objectOf(env.EVENTS, id, env.PLACE)), all.event(id)),
    };
    return { host, restart: async () => { for (const o of used.values()) await evictDurableObject(o); return host; } };
  })) it(c.name, c.run);
});

describe("the database in a Durable Object", () => {
  it("runs a batch all or nothing", () =>
    inside("batch", async (db) => {
      await db.query("create table t (n integer unique)");
      await expect(db.batch([{ text: "insert into t values (?)", params: [1] }, { text: "insert into t values (1)" }])).rejects.toThrow(/UNIQUE/);
      expect(await db.query("select * from t")).toEqual([]);
      expect(await db.batch([{ text: "insert into t values (?) returning n", params: [2] }, { text: "select n from t" }])).toEqual([[{ n: 2 }], [{ n: 2 }]]);
    }));

  it("keeps the books after the object was put away, and works out the same report", async () => {
    await call("kept/fill?n=300", "POST");
    const before = await call("kept/report");
    expect(before).toMatchObject({ rows: 300 });
    await evictDurableObject(object("kept") as any);
    const after = await call("kept/report");
    expect(after.instance).not.toBe(before.instance);
    expect({ ...after, ms: 0, instance: "" }).toEqual({ ...before, ms: 0, instance: "" });
  });
});

describe("one object for each ledger", () => {
  it("never shows one ledger to another, and writes nothing for an id someone made up", async () => {
    await call("mine/fill?n=5", "POST");
    await call("yours/fill?n=2", "POST");
    expect((await call("mine/report")).rows).toBe(5);
    expect((await call("yours/report")).rows).toBe(2);
    await call("made-up/ping");
    expect(await call("made-up/operator/state")).toMatchObject({ steps: null, wakesAt: null });
    expect(await inside("made-up", (db) => db.query("select name from sqlite_master"))).toEqual([]);
  });

  it("asks again when an object restarted during a read, and never repeats a write", async () => {
    const tries: string[] = [];
    const flaky = { getByName: () => ({ fetch: async (r: Request) => { tries.push(r.method); if (tries.length % 2) throw Object.assign(new Error("reset"), { retryable: true }); return new Response("ok"); } }) } as any;
    const ledger = durableHost(flaky, flaky).ledger(idOf("x"));
    expect(() => durableHost(flaky, flaky).ledger(idOf("x").replace("2", "A"))).toThrow(/small letters/);
    expect(await (await ledger.fetch(new Request("https://x/"))).text()).toBe("ok");
    await expect(ledger.fetch(new Request("https://x/", { method: "POST" }))).rejects.toThrow("reset");
    expect(tries).toEqual(["GET", "GET", "POST"]);
  });
});

describe("the alarm", () => {
  it("does what is due and then asks for the next moment, or none", async () => {
    await call("jobs/fill?n=1", "POST");
    await call("jobs/job?name=late&in=3600000", "POST");
    await call("jobs/job?name=soon&in=0", "POST");
    expect(await runDurableObjectAlarm(object("jobs") as any)).toBe(true);
    const { jobs } = await call("jobs/jobs");
    expect(jobs.map((j: any) => [j.name, !!j.last_ok_at])).toEqual([["soon", true], ["late", false]]);
    expect((await call("jobs/operator/state")).wakesAt).toBe(Date.parse(jobs[1].due_at));
  });

  it("tries again a quarter of an hour later when waking failed", async () => {
    await call("fails/fill?n=1", "POST");
    await call("fails/job?in=3600000&fails=1", "POST");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(object("fails") as any);
    log.mockRestore();
    const wait = (await call("fails/operator/state")).wakesAt - Date.now();
    expect(wait).toBeGreaterThan(14 * 60_000);
    expect(wait).toBeLessThanOrEqual(15 * 60_000);
  });
});

describe("new tables", () => {
  it("come before the first request, with a note of what was there", async () => {
    // The trial's events have one step more than the SDK's.
    const event = () => objectOf(env.EVENTS, "older", env.PLACE);
    await runInDurableObject(event() as any, async (_: unknown, state: DurableObjectState) => void (await migrate(durableDb(state.storage), EVENT)));
    await evictDurableObject(event() as any);
    expect(await event().state()).toMatchObject({ steps: EVENT.length + 1, beforeUpgrade: { steps: EVENT.length } });
  });
});

describe("backups", () => {
  beforeEach(async () => { for (const f of await r2Files(env.FILES).list("")) await r2Files(env.FILES).delete(f.key); });

  it("come back in another object, row for row, and count the same", async () => {
    await call("from/fill?n=200", "POST");
    const { key } = await call("from/backup", "POST");
    expect(key).toMatch(/^backups\/[0-9a-f-]{36}\/\d{4}-\d\d-\d\d\.ndjson$/);
    // `wrangler dev` keeps a table of its own beside ours.
    await inside("to", (db) => db.query("create table __platform (n integer)"));
    expect(await call(`to/operator/load?key=${key}`)).toMatchObject({ id: idOf("from"), rows: 200 + 800 + 1 });
    const rows = (id: string) => inside(id, async (db) => JSON.stringify([await db.query("select * from facts order by seq"), await db.query("select * from judgments order by seq"), await db.query("select * from ledger")]));
    expect(await rows("to")).toBe(await rows("from"));
    expect((await call("to/report")).spent).toBe((await call("from/report")).spent);
    // New rows get numbers after the ones that came back.
    await call("to/pay", "POST");
    expect((await call("to/report")).rows).toBe(201);
  });

  it("never land on top of a ledger, unless you say so", async () => {
    await call("small/fill?n=3", "POST");
    const { key } = await call("small/backup", "POST");
    await call("big/fill?n=9", "POST");
    await call("big/report");
    await expect(inside("big", async (db) => loadBackup(db, LEDGER, await (await env.FILES.get(key))!.text()))).rejects.toThrow(/already/);
    expect((await call("big/report")).rows).toBe(9);
    await call(`big/operator/load?key=${key}&replace=1`);
    expect((await call("big/report")).rows).toBe(3);
  });

  it("change nothing when the file is cut off", async () => {
    await call("cut/fill?n=3", "POST");
    const { key } = await call("cut/backup", "POST");
    const text = await (await env.FILES.get(key))!.text();
    await inside("cut", async (db) => {
      await expect(loadBackup(db, LEDGER, text.split("\n").slice(0, -4).join("\n"), { replace: true })).rejects.toThrow(/cut off/);
      expect(await db.query("select count(*) as n from facts")).toEqual([{ n: 3 }]);
    });
  });

  it("keep five weeks of days and the first of each month before that; nothing is saved for an empty database", () =>
    inside("tidy", async (db) => {
      const files = r2Files(env.FILES);
      expect(await saveBackup(files, "tidy", db)).toBeNull();
      await migrate(db, LEDGER);
      for (const day of ["2026-01-05", "2026-01-06", "2026-02-01", "2026-02-02", "2026-03-20"]) await files.put(`backups/tidy/${day}.ndjson`, "x", "text/plain");
      await files.put("backups/tidy-too/2026-01-06.ndjson", "x", "text/plain");
      await saveBackup(files, "tidy", db, new Date("2026-04-01T04:00:00Z"));
      expect((await files.list("backups/")).map((f) => f.key.slice(8, -7))).toEqual(["tidy-too/2026-01-06", "tidy/2026-01-05", "tidy/2026-02-01", "tidy/2026-03-20", "tidy/2026-04-01"]);
    }));
});

describe("the Worker", () => {
  it("lets nobody in without the token", async () => {
    expect((await (exports as any).default.fetch("https://trial.example/mine/report")).status).toBe(401);
  });

  it("answers a receipt by email, and refuses a stranger's mail when there is nowhere to send it", async () => {
    const mail = (from: string) => ({ from, to: "receipts@example.com", raw: new Response("Subject: x\r\n\r\nhello").body, reply: vi.fn(async () => {}), setReject: vi.fn(), forward: vi.fn() });
    const mine = mail("me@example.com");
    await worker.email(mine as any, env);
    expect(mine.reply).toHaveBeenCalledOnce();
    const other = mail("stranger@example.com");
    await worker.email(other as any, env);
    expect(other.setReject).toHaveBeenCalledOnce();
    expect(other.reply).not.toHaveBeenCalled();
  });

  it("looks after every ledger once a day", async () => {
    const ctx = createExecutionContext();
    await worker.scheduled({} as any, env);
    await waitOnExecutionContext(ctx);
    expect((await call("watched/report")).rows).toBe(1);
  });
});
