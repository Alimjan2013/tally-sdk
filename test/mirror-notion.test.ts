import { describe, expect, it } from "vitest";
import { mirrorToNotion } from "../src/plugins/notion-mirror/mirror";
import type { LedgerStore } from "../src/sqlite/ledger";
import { storeOf, testDb } from "./helpers/db";

const t = (s: string) => [{ plain_text: s, text: { content: s } }];
const L = "ledger0000000000000000000000000000";
const G = "groups0000000000000000000000000000";
const R = "receipts00000000000000000000000000";
const B = "balances0000000000000000000000000";

const schemas: Record<string, Record<string, string>> = {
  [L]: {
    Name: "title", Date: "date", Account: "select", "Amount (EUR)": "number", Price: "number", Kind: "select", "Is Internal Transfer": "checkbox",
    Share: "number", "Import ID": "rich_text", "Needs review": "checkbox", "Original Amount": "number", "Original Currency": "select",
    "Fee (EUR)": "number", Type: "select", Category: "multi_select", Notes: "rich_text", Group: "relation", "Matched transfer": "relation",
  },
  [G]: { Name: "title", Type: "select", Date: "date", "My part (EUR)": "number", Notes: "rich_text" },
  [R]: { Item: "title", Date: "date", "Price (EUR)": "number", Discount: "checkbox", "Sub-category": "select", "Ledger row": "relation", "Receipt ID": "rich_text", Store: "rich_text", "Receipt total": "number", "Shared by": "number", Currency: "rich_text", Note: "rich_text", "Date guessed": "checkbox" },
  [B]: { Name: "title", Account: "select", Date: "date", Balance: "number", Currency: "select", Source: "select", Expected: "number", Gap: "number", Note: "rich_text" },
};

/** A tiny in-memory Notion: databases with pages, query / create / patch. */
function fakeNotion() {
  const pages = new Map<string, any>();
  let n = 0;
  const calls: string[] = [];
  // Notion returns rich text with plain_text; keep the shape the readers expect.
  const norm = (props: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(props)) {
      if (v.title) out[k] = { title: v.title.map((x: any) => ({ plain_text: x.text.content, text: x.text })) };
      else if (v.rich_text) out[k] = { rich_text: v.rich_text.map((x: any) => ({ plain_text: x.text.content, text: x.text })) };
      else out[k] = v;
    }
    return out;
  };
  const add = (db: string, id: string, properties: any) => pages.set(id, { id, db, archived: false, properties });
  const f = (async (url: string, init: any) => {
    const path = String(url).replace("https://api.notion.com/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push(`${method} ${path}`);
    let m = path.match(/^\/databases\/([^/]+)(\/query)?$/);
    if (m && m[2]) return Response.json({ results: [...pages.values()].filter((p) => p.db === m![1]), has_more: false });
    if (m && method === "PATCH") for (const [k, v] of Object.entries<any>(body.properties)) schemas[m[1]][k] = Object.keys(v)[0];
    if (m) return Response.json({ properties: Object.fromEntries(Object.entries(schemas[m[1]] ?? {}).map(([k, type]) => [k, { type }])) });
    if (path === "/pages" && method === "POST") {
      const id = `new-${++n}`;
      add(body.parent.database_id, id, norm(body.properties));
      return Response.json({ id });
    }
    m = path.match(/^\/pages\/(.+)$/);
    if (m && method === "PATCH") {
      const p = pages.get(m[1]);
      if (!p) return new Response("nope", { status: 404 });
      if ("archived" in body) p.archived = body.archived;
      if (body.properties) Object.assign(p.properties, norm(body.properties));
      return Response.json(p);
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, pages, add, calls };
}

/** A document with its items, as an import or a photo left it. */
const doc = (externalId: string, items: object[], source: "notion" | "photo" = "photo") => ({ op: "addFact", fact: { id: crypto.randomUUID(), type: "document", source, externalId, account: null, amount: null, date: "2026-11-01", currency: "EUR", data: { items } } }) as const;
const factOf = async (store: LedgerStore, externalId: string) => (await store.store.load()).facts.find((f) => f.externalId === externalId)!;

describe("mirror tally to Notion", () => {
  it("writes only what changed, makes new pages, links them and trashes removed ones", async () => {
    const notion = fakeNotion();
    notion.add(G, "g-1", { Name: { title: t("Rome") }, Type: { select: { name: "Trip" } }, Date: { date: { start: "2026-12-08" } }, "My part (EUR)": { number: 500 }, Notes: { rich_text: [] } });
    notion.add(L, "p-1", {
      Name: { title: t("Greengrocer") }, Date: { date: { start: "2026-11-01" } }, Account: { select: { name: "Business" } }, "Amount (EUR)": { number: -20 },
      Kind: { select: { name: "Spend" } }, Share: { number: 0.333333 }, "Original Amount": { number: -20 }, "Original Currency": { select: { name: "EUR" } }, "Import ID": { rich_text: t("s|1") }, Category: { multi_select: [{ name: "Groceries" }] }, Notes: { rich_text: [] },
    });
    notion.add(L, "p-old", { Name: { title: t("Coffee") }, Date: { date: { start: "2025-07-01" } }, "Amount (EUR)": { number: -3.5 }, Notes: { rich_text: [] } });
    notion.add(L, "p-gone", { Name: { title: t("Deleted in tally") }, Date: { date: { start: "2026-10-01" } }, Price: { number: 1 } });
    notion.add(R, "i-1", { Item: { title: t("Milk") }, Date: { date: { start: "2026-11-01" } }, "Price (EUR)": { number: 2 }, "Ledger row": { relation: [{ id: "p-1" }] }, "Receipt ID": { rich_text: t("notion-p-1") }, "Sub-category": { select: { name: "Food" } } });
    const env = { token: "x", ledger: L, groups: G, receipts: R, balances: B, fetch: notion.f };
    // tally as it was after the one-time copy from Notion (p-gone was deleted in tally since).
    const store = storeOf(await testDb());
    const [G1, OLD] = [crypto.randomUUID(), crypto.randomUUID()];
    await store.store.apply([
      { op: "putThing", thing: { id: G1, type: "event", name: "Rome", data: { kind: "trip", notionId: "g-1", start: "2026-12-08", notes: "" } } },
      { op: "addFact", fact: { id: OLD, type: "bank", source: "notion", account: null, date: "2025-07-01", amount: -3.5, currency: "EUR", data: { bankText: "Coffee", notionId: "p-old" } } },
    ]);
    await store.import([
      { importId: "s|1", account: "Business", date: "2026-11-01", name: "Greengrocer", amount: -20, currency: "EUR", amountHome: -20, fee: 0, bankType: "", kind: "Spend", category: "Groceries", share: 0.333333, needsReview: false } as any,
    ]);
    const p1Row = await factOf(store, "s|1");
    const milk = doc("notion-p-1", [{ id: "it-1", line: 0, item: "Milk", price: 2, subCategory: "Food", notionId: "i-1" }], "notion");
    await store.store.apply([
      { op: "setFact", id: p1Row.id, set: { data: { ...p1Row.data, notionId: "p-1" } } },
      milk,
      { op: "judge", judgment: { of: milk.fact.id, field: "entry", value: p1Row.id, by: "legacy" } },
    ]);

    // Straight after the copy nothing differs (rounded shares included).
    const first = await mirrorToNotion(env, store.store, { delayMs: 0, dryRun: true });
    expect(first.tables.transactions).toMatchObject({ created: 0, updated: 0, archived: 1 });
    expect(first.tables.groups).toMatchObject({ updated: 0, unchanged: 1 });
    expect(first.tables.receiptItems).toMatchObject({ updated: 0, unchanged: 1 });

    // Changes in tally: a rename, a new pair of transfer rows in a group, a removed item, a snapshot.
    await store.rows.update(p1Row.id, { name: "Greengrocer Central", category: "Eating Out" });
    const move = (importId: string, account: string, name: string, amount: number, share: number) =>
      ({ importId, account, date: "2026-11-03", name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", kind: "Move", category: null, share, needsReview: false }) as any;
    await store.import([move("r|2", "Everyday", "To joint", -50, 1), move("rj|2", "Our Home", "From Everyday", 50, 0.5)]);
    const [a, b] = [await factOf(store, "r|2"), await factOf(store, "rj|2")];
    await store.rows.update(a.id, { trip: G1 });
    await store.store.apply([{ op: "judge", judgment: { of: a.id, field: "transfer", value: b.id, by: "transfer" } }]);
    await store.receipts.remove({ ledgerRow: p1Row.id });
    await store.balances.addSnapshot({ account: "Everyday", date: "2026-11-30", balance: 40.5, currency: "EUR", source: "Manual", expected: null, gap: null, note: "" } as any);

    const run = await mirrorToNotion(env, store.store, { delayMs: 0 });
    expect(run.done).toBe(true);
    expect(run.tables.transactions).toMatchObject({ created: 2, updated: 1, archived: 1, errors: [] });
    expect(run.tables.receiptItems).toMatchObject({ archived: 1 });
    expect(run.tables.balances).toMatchObject({ created: 1 });

    const p1 = notion.pages.get("p-1")!.properties;
    expect(p1.Name.title[0].plain_text).toBe("Greengrocer Central");
    expect(p1.Category.multi_select).toEqual([{ name: "Eating Out" }]);
    expect(notion.pages.get("p-gone")!.archived).toBe(true);
    expect(notion.pages.get("i-1")!.archived).toBe(true);

    const [na, nb] = [await factOf(store, "r|2"), await factOf(store, "rj|2")].map((f) => f.data.notionId as string);
    const pa = notion.pages.get(na!)!.properties;
    expect(pa["Matched transfer"].relation).toEqual([{ id: nb!.replace(/-/g, "") }]);
    expect(pa.Group.relation).toEqual([{ id: "g1" }]);
    expect(pa["Is Internal Transfer"].checkbox).toBe(true);
    // Bank text column was missing: it is added and filled.
    expect(notion.calls).toContain(`PATCH /databases/${L}`);
    expect(p1["Bank text"].rich_text[0].plain_text).toBe("Greengrocer");

    // Run again: nothing left to write.
    const callsAfter = notion.calls.length;
    const again = await mirrorToNotion(env, store.store, { delayMs: 0 });
    expect(again.writes).toBe(0);
    expect(notion.calls.slice(callsAfter).every((c) => c.startsWith("POST /databases") || c.startsWith("GET"))).toBe(true);
  });

  it("stops at the write limit and finishes on the next run", async () => {
    const store = storeOf(await testDb());
    const notion = fakeNotion();
    await store.import(
      [0, 1, 2, 3, 4].map((i) => ({ importId: `r|${i}`, account: "Everyday", date: "2026-11-01", name: "x", amount: -1, currency: "EUR", amountHome: -1, fee: 0, bankType: "", kind: "Spend", category: null, share: 1, needsReview: false }) as any),
    );
    const env = { token: "x", ledger: L, fetch: notion.f };
    const one = await mirrorToNotion(env, store.store, { delayMs: 0, maxWrites: 6 });
    expect(one).toMatchObject({ done: false, writes: 6 });
    expect(one.tables.transactions).toMatchObject({ created: 3, left: 2 });
    const two = await mirrorToNotion(env, store.store, { delayMs: 0, maxWrites: 6 });
    expect(two.done).toBe(true);
    expect(two.tables.transactions).toMatchObject({ created: 2, unchanged: 3 });
  });

  it("writes what Notion can't hold as it is (long text, a comma in an option) only once", async () => {
    const store = storeOf(await testDb());
    const notion = fakeNotion();
    await store.store.apply([doc("r-1", [{ id: "it-1", item: "", price: 2, subCategory: "Food, cold" }]), { op: "putThing", thing: { type: "event", name: "Rome", data: { kind: "group", notes: "x".repeat(2100) } } }]);
    const env = { token: "x", ledger: L, groups: G, receipts: R, fetch: notion.f };
    const one = await mirrorToNotion(env, store.store, { delayMs: 0 });
    expect([one.tables.groups!.created, one.tables.receiptItems!.created]).toEqual([1, 1]);
    expect((await mirrorToNotion(env, store.store, { delayMs: 0 })).writes).toBe(0);
  });

  it("keeps what was changed in tally while a page was being made", async () => {
    const store = storeOf(await testDb());
    const notion = fakeNotion();
    const both = doc("r-1", [{ id: "it-1", item: "Milk", price: 3 }, { id: "it-2", item: "Bread", price: 4 }]);
    await store.store.apply([both]);
    let changed = false;
    const f = (async (u: string, i: RequestInit) => {
      if (String(u).endsWith("/pages") && !changed) {
        changed = true;
        await store.store.apply([{ op: "setFact", id: both.fact.id, set: { data: { items: [{ id: "it-1", item: "Milk", price: 99 }, { id: "it-2", item: "Bread", price: 4 }] } } }]);
      }
      return notion.f(u, i);
    }) as typeof fetch;
    const res = await mirrorToNotion({ token: "x", ledger: L, receipts: R, fetch: f }, store.store, { delayMs: 0 });
    expect(res.tables.receiptItems).toMatchObject({ created: 2, errors: [] });
    expect((await factOf(store, "r-1")).data.items).toMatchObject([{ price: 99, notionId: expect.any(String) }, { price: 4, notionId: expect.any(String) }]);
  });

  it("keeps each page's id, also once two people were merged", async () => {
    const store = storeOf(await testDb());
    const notion = fakeNotion();
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await store.store.apply([
      { op: "putThing", thing: { id: a, type: "person", name: "Ann", data: {} } },
      { op: "putThing", thing: { id: b, type: "person", name: "Annie", data: { into: a } } },
      { op: "putThing", thing: { type: "event", name: "Rome", data: { kind: "trip" } } },
      doc("r-1", [{ id: "it-1", item: "Milk", price: 3 }]),
    ]);
    const env = { token: "x", ledger: L, groups: G, receipts: R, fetch: notion.f };
    const one = await mirrorToNotion(env, store.store, { delayMs: 0 });
    expect(Object.values(one.tables).flatMap((x) => x!.errors)).toEqual([]);
    expect((await mirrorToNotion(env, store.store, { delayMs: 0 })).writes).toBe(0);
  });

  it("refuses to trash most of the database", async () => {
    const store = storeOf(await testDb());
    const notion = fakeNotion();
    for (let i = 0; i < 30; i++) notion.add(L, `p-${i}`, { Name: { title: t("x") }, Date: { date: { start: "2026-11-01" } } });
    const res = await mirrorToNotion({ token: "x", ledger: L, fetch: notion.f }, store.store, { delayMs: 0 });
    expect(res.tables.transactions!.archived).toBe(0);
    expect(res.tables.transactions!.errors[0]).toMatch(/not trashing 30/);
  });
});
