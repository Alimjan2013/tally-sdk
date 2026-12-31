import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTally } from "../src/index";
import { openFolder, type Folder, type MakeUnit } from "../src/node";
import { fileName, nameOf } from "../src/node/names";
import type { Host, Platform } from "../src/server/platform";
import { contractUnit, filesContract, hostContract } from "../src/testing";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ROBIN, KIM] = [id(1), id(2)];

let path: string;
let folder: Folder;
beforeEach(() => {
  path = mkdtempSync(join(tmpdir(), "tally-node-"));
  folder = openFolder(path);
});
afterEach(async () => {
  vi.useRealTimers();
  await folder.close();
  rmSync(path, { recursive: true });
});
const reopen = async () => {
  await folder.close();
  folder = openFolder(path);
};
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe("ledgers in a folder", () => {
  it("each person has a file of their own, and it is there after a restart", async () => {
    await createTally({ store: await folder.store(ROBIN) }).tell({ accounts: [{ name: "Main" }] });
    expect(await createTally({ store: await folder.store(KIM) }).accounts.list()).toEqual([]);
    await reopen();
    expect(folder.ledgers().sort()).toEqual([ROBIN, KIM]);
    expect(await createTally({ store: await folder.store(ROBIN) }).accounts.list()).toMatchObject([{ name: "Main" }]);
  });

  it("takes only a UUID for an id", async () => {
    for (const bad of ["", "me", "../x", `${ROBIN}/x`, "ABCDEF00-0000-4000-8000-000000000000"]) expect(() => folder.store(bad), bad).toThrow("UUID");
  });

  it("no key reaches outside the folder, and no two share a file", () => {
    const keys = ["../x", "..", ".", "a/b", "a\\b", "a~2fb", "A", "a", "~41", "張", "a.b", "a b"];
    const names = keys.map(fileName);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(keys.length);
    expect(names.filter((n) => /[/\\]|^\./.test(n))).toEqual([]);
    expect(names.map(nameOf)).toEqual(keys);
    expect(() => fileName("")).toThrow();
  });

  it("works with more ledgers than it keeps open", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => id(i));
    const stores = await Promise.all(ids.map((id) => folder.store(id)));
    await stores[0]!.apply([{ op: "putThing", thing: { type: "category", key: "food", name: "Food" } }]);
    expect((await stores[0]!.load()).things).toHaveLength(1);
    expect((await stores[59]!.load()).things).toEqual([]);
  });

  it("a second process can't open it, and can once this one is done", async () => {
    const other = () => execFileSync(process.execPath, ["--no-warnings", "-e", `const d = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(join(path, "host.sqlite"))}); d.exec("begin exclusive")`], { stdio: "pipe" });
    expect(other).toThrow(/locked/);
    expect(() => openFolder(path)).toThrow("has this folder open");
    await folder.close();
    other();
    folder = openFolder(path);
  });
});

describe("files in a folder", () => {
  it("keeps bytes and type, replaces, lists by prefix in order, and deletes", async () => {
    const { files } = folder;
    await files.put("receipts/A1/Photo 1.jpg", bytes(ROBIN), "image/jpeg");
    await files.put("receipts/a1/photo 1.jpg", bytes("three"), "image/png");
    await files.put("backups/2026.json", "{}", "application/json");
    await files.put("receipts/A1/Photo 1.jpg", bytes("again"), "image/webp");
    const got = await files.get("receipts/A1/Photo 1.jpg");
    expect(got).toMatchObject({ key: "receipts/A1/Photo 1.jpg", size: 5, type: "image/webp" });
    expect(Math.abs(got!.saved.getTime() - Date.now())).toBeLessThan(60_000);
    expect(await new Response(got!.body).text()).toBe("again");
    const keys = async (prefix: string) => (await files.list(prefix)).map((f) => f.key);
    expect(await keys("")).toEqual(["backups/2026.json", "receipts/A1/Photo 1.jpg", "receipts/a1/photo 1.jpg"]);
    expect(await keys("receipts/A")).toEqual(["receipts/A1/Photo 1.jpg"]);
    expect(await keys("nothing/")).toEqual([]);
    await files.delete("receipts/A1/Photo 1.jpg");
    await files.delete("receipts/A1/Photo 1.jpg");
    expect(await files.get("receipts/A1/Photo 1.jpg")).toBeNull();
    expect(await files.get("receipts/A1")).toBeNull();
    expect(await keys("receipts/")).toEqual(["receipts/a1/photo 1.jpg"]);
  });

  it("a key stays inside, and a file someone else put there is left alone", async () => {
    await folder.files.put("../../out", "x", "text/plain");
    expect(existsSync(join(path, "..", "out"))).toBe(false);
    writeFileSync(join(path, "files", "My Notes.txt"), "mine");
    expect((await folder.files.list("")).map((f) => f.key)).toEqual(["../../out"]);
  });
});

describe("what every platform does the same", () => {
  for (const c of filesContract(() => folder.files)) it(c.name, c.run);
  const host = () => folder.host({ ledger: contractUnit, event: contractUnit }, { settings: {} });
  for (const c of hostContract(async () => ({ host: host(), restart: async () => (await reopen(), host()) }))) it(c.name, c.run);
});

describe("ledgers and events that answer requests", () => {
  // Stands in for createLedger and createEvent: "/write" keeps something, anything else only looks.
  function start(o: { wake?: (id: string, p: Platform) => Promise<void>; now?: () => Date } = {}) {
    const platforms = new Map<string, Platform>();
    const make: MakeUnit = (id, p) => {
      platforms.set(id, p);
      return {
        async fetch(req) {
          const [there] = await p.db.query("select 1 from sqlite_master where name = 't'");
          if (new URL(req.url).pathname === "/write") await p.db.batch(there ? [] : [{ text: "create table t (x)" }]);
          else if (!there) return new Response(null, { status: 404 });
          return Response.json({ id });
        },
        wake: () => o.wake?.(id, p) ?? Promise.resolve(),
      };
    };
    const host: Host = folder.host({ ledger: make, event: make }, { settings: {}, now: o.now });
    return { host, platforms };
  }
  const ask = (url: string) => new Request(`http://tally.test${url}`);

  it("the same id is the same one, a ledger and an event aren't, and a made-up id leaves nothing behind", async () => {
    const { host } = start();
    expect((await host.event(KIM).fetch(ask("/"))).status).toBe(404);
    expect(readdirSync(join(path, "events"))).toEqual([]);
    await host.ledger(ROBIN).fetch(ask("/write"));
    expect(await (await host.ledger(ROBIN).fetch(ask("/"))).json()).toEqual({ id: ROBIN });
    expect((await host.event(ROBIN).fetch(ask("/"))).status).toBe(404);
    expect(folder.ledgers()).toEqual([ROBIN]);
    expect(() => host.event("made-up")).toThrow("UUID");
  });

  it("closing waits for work that goes on after the answer", async () => {
    const { host, platforms } = start();
    await host.ledger(ROBIN).fetch(ask("/write"));
    let done = false;
    platforms.get(ROBIN)!.later(new Promise<void>((r) => setTimeout(r, 20)).then(() => void (done = true)));
    await folder.close();
    expect(done).toBe(true);
    folder = openFolder(path);
  });

  it("wakes at the moment asked for, once; a new moment replaces the old one and null takes it away", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T12:00:00Z") });
    const woken: string[] = [];
    const { host, platforms } = start({ wake: async (id) => void woken.push(id) });
    const [a, b, c] = [id(1), id(2), id(3)];
    for (const each of [a, b, c]) await host.ledger(each).fetch(ask("/write"));
    const at = (id: string, ms: number | null) => platforms.get(id)!.wakeAt(ms === null ? null : new Date(Date.now() + ms));
    await at(a, 1000);
    await at(a, 5000);
    await at(b, 1000);
    await at(b, null);
    await at(c, 40 * 86_400_000); // longer than one setTimeout can wait
    await vi.advanceTimersByTimeAsync(4000);
    expect(woken).toEqual([]);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(woken).toEqual([a]);
    await vi.advanceTimersByTimeAsync(39 * 86_400_000);
    expect(woken).toEqual([a, c]);
  });

  it("a moment set while waking stays, and a failed one comes again", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T12:00:00Z") });
    vi.spyOn(console, "error").mockImplementation(() => {});
    let times = 0;
    const { host, platforms } = start({
      wake: async (_, p) => {
        times++;
        if (times === 1) await p.wakeAt(new Date(Date.now() + 1000));
        if (times === 2) throw new Error("no network");
      },
    });
    await host.ledger(ROBIN).fetch(ask("/write"));
    await platforms.get(ROBIN)!.wakeAt(new Date());
    await vi.advanceTimersByTimeAsync(0);
    expect(times).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(times).toBe(2);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(times).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(times).toBe(3);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(times).toBe(3);
  });

  it("a moment asked for while closing isn't lost", async () => {
    const { host, platforms } = start();
    await host.ledger(ROBIN).fetch(ask("/write"));
    const { later, wakeAt } = platforms.get(ROBIN)!;
    later(new Promise((r) => setTimeout(r, 20)).then(() => wakeAt(new Date())));
    await reopen();
    expect(await new Promise<string>((r) => start({ wake: async (id) => r(id) }))).toBe(ROBIN);
  });

  it("a moment that passed while the server was off comes after the restart", async () => {
    const { host, platforms } = start();
    await host.event(KIM).fetch(ask("/write"));
    await platforms.get(KIM)!.wakeAt(new Date(Date.now() + 50));
    await reopen();
    await new Promise((r) => setTimeout(r, 60));
    const woken = await new Promise<string>((r) => start({ wake: async (id) => r(id) }));
    expect(woken).toBe(KIM);
  });
});
