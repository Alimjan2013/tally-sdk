import { describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { mirrorToNotion } from "../src/plugins/notion-mirror/mirror";
import { OWNER_ID } from "../src/core/db/client";
import { testDb } from "./helpers/pglite";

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

describe("mirror Neon to Notion", () => {
  it("writes only what changed, makes new pages, links them and trashes removed ones", async () => {
    const db = await testDb();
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
    // Neon as it was after the one-time copy from Notion (p-gone was deleted in tally since).
    const store = neonStore(db);
    await db.query(`insert into things (type, name, data) values ('event', 'Rome', '{"kind": "group", "notionId": "g-1", "date": "2026-12-08", "notes": ""}')`);
    await store.import([
      { importId: "s|1", account: "Business", date: "2026-11-01", name: "Greengrocer", amount: -20, currency: "EUR", amountHome: -20, fee: 0, bankType: "", kind: "Spend", category: "Groceries", share: 0.333333, needsReview: false } as any,
    ]);
    await db.query(`insert into facts (type, source, date, amount, currency, data) values ('bank', 'notion', '2025-07-01', -3.5, 'EUR', '{"bankText": "Coffee", "notionId": "p-old"}')`);
    await db.query(`update facts set data = data || '{"notionId": "p-1"}' where external_id = 's|1'`);
    const [p1Row] = await db.query("select id::text from facts where external_id = 's|1'");
    const [doc] = await db.query(
      `insert into facts (type, source, external_id, date, currency, data) values ('document', 'notion', 'notion-p-1', '2026-11-01', 'EUR',
        '{"items": [{"id": "it-1", "line": 0, "item": "Milk", "price": 2, "subCategory": "Food", "notionId": "i-1"}]}') returning id::text`,
    );
    await db.query("insert into judgments (subject_type, subject_id, field, value, by) values ('fact', $1, 'entry', to_jsonb($2::text), 'legacy')", [doc.id, p1Row.id]);

    // Straight after the copy nothing differs (rounded shares included).
    const first = await mirrorToNotion(env, db, { delayMs: 0, dryRun: true });
    expect(first.tables.transactions).toMatchObject({ created: 0, updated: 0, archived: 1 });
    expect(first.tables.groups).toMatchObject({ updated: 0, unchanged: 1 });
    expect(first.tables.receiptItems).toMatchObject({ updated: 0, unchanged: 1 });

    // Changes in tally: a rename, a new pair of transfer rows in a group, a removed item, a snapshot.
    await store.rows.update(p1Row.id, { name: "Greengrocer Central", category: "Eating Out" });
    const [g] = await db.query("select id::text from things where type = 'event'");
    const move = (importId: string, account: string, name: string, amount: number, share: number) =>
      ({ importId, account, date: "2026-11-03", name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", kind: "Move", category: null, share, needsReview: false }) as any;
    await store.import([move("r|2", "Everyday", "To joint", -50, 1), move("rj|2", "Our Home", "From Everyday", 50, 0.5)]);
    const [a] = await db.query("select id::text from facts where external_id = 'r|2'");
    const [b] = await db.query("select id::text from facts where external_id = 'rj|2'");
    await store.rows.update(a.id, { group: g.id });
    await db.query("insert into judgments (subject_type, subject_id, field, value, by) values ('fact', $1, 'transfer', to_jsonb($2::text), 'transfer')", [a.id, b.id]);
    await store.receipts.remove({ ledgerRow: p1Row.id });
    await store.balances.addSnapshot({ account: "Everyday", date: "2026-11-30", balance: 40.5, currency: "EUR", source: "Manual", expected: null, gap: null, note: "" } as any);

    const run = await mirrorToNotion(env, db, { delayMs: 0 });
    expect(run.done).toBe(true);
    expect(run.tables.transactions).toMatchObject({ created: 2, updated: 1, archived: 1, errors: [] });
    expect(run.tables.receiptItems).toMatchObject({ archived: 1 });
    expect(run.tables.balances).toMatchObject({ created: 1 });

    const p1 = notion.pages.get("p-1")!.properties;
    expect(p1.Name.title[0].plain_text).toBe("Greengrocer Central");
    expect(p1.Category.multi_select).toEqual([{ name: "Eating Out" }]);
    expect(notion.pages.get("p-gone")!.archived).toBe(true);
    expect(notion.pages.get("i-1")!.archived).toBe(true);

    const [na] = await db.query("select data ->> 'notionId' as notion_id from facts where id = $1", [a.id]);
    const [nb] = await db.query("select data ->> 'notionId' as notion_id from facts where id = $1", [b.id]);
    const pa = notion.pages.get(na.notion_id)!.properties;
    expect(pa["Matched transfer"].relation).toEqual([{ id: nb.notion_id.replace(/-/g, "") }]);
    expect(pa.Group.relation).toEqual([{ id: "g1" }]);
    expect(pa["Is Internal Transfer"].checkbox).toBe(true);
    // Bank text column was missing: it is added and filled.
    expect(notion.calls).toContain(`PATCH /databases/${L}`);
    expect(p1["Bank text"].rich_text[0].plain_text).toBe("Greengrocer");

    // Run again: nothing left to write.
    const callsAfter = notion.calls.length;
    const again = await mirrorToNotion(env, db, { delayMs: 0 });
    expect(again.writes).toBe(0);
    expect(notion.calls.slice(callsAfter).every((c) => c.startsWith("POST /databases") || c.startsWith("GET"))).toBe(true);
  });

  it("stops at the write limit and finishes on the next run", async () => {
    const db = await testDb();
    const notion = fakeNotion();
    await neonStore(db).import(
      [0, 1, 2, 3, 4].map((i) => ({ importId: `r|${i}`, account: "Everyday", date: "2026-11-01", name: "x", amount: -1, currency: "EUR", amountHome: -1, fee: 0, bankType: "", kind: "Spend", category: null, share: 1, needsReview: false }) as any),
    );
    const env = { token: "x", ledger: L, fetch: notion.f };
    const one = await mirrorToNotion(env, db, { delayMs: 0, maxWrites: 6 });
    expect(one).toMatchObject({ done: false, writes: 6 });
    expect(one.tables.transactions).toMatchObject({ created: 3, left: 2 });
    const two = await mirrorToNotion(env, db, { delayMs: 0, maxWrites: 6 });
    expect(two.done).toBe(true);
    expect(two.tables.transactions).toMatchObject({ created: 2, unchanged: 3 });
  });

  it("writes what Notion can't hold as it is (long text, a comma in an option) only once", async () => {
    const db = (await testDb()).as(OWNER_ID);
    const notion = fakeNotion();
    await db.query(`insert into facts (type, source, external_id, date, currency, data) values ('document', 'photo', 'r-1', '2026-11-01', 'EUR', '{"items": [{"id": "it-1", "item": "", "price": 2, "subCategory": "Food, cold"}]}')`);
    await db.query("insert into things (type, name, data) values ('event', 'Rome', jsonb_build_object('kind', 'group', 'notes', repeat('x', 2100)))");
    const env = { token: "x", ledger: L, groups: G, receipts: R, fetch: notion.f };
    const one = await mirrorToNotion(env, db, { delayMs: 0 });
    expect([one.tables.groups!.created, one.tables.receiptItems!.created]).toEqual([1, 1]);
    expect((await mirrorToNotion(env, db, { delayMs: 0 })).writes).toBe(0);
  });

  it("keeps what was changed in tally while a page was being made", async () => {
    const db = (await testDb()).as(OWNER_ID);
    const notion = fakeNotion();
    await db.query(`insert into facts (type, source, external_id, date, currency, data) values ('document', 'photo', 'r-1', '2026-11-01', 'EUR', '{"items": [{"id": "it-1", "item": "Milk", "price": 3}, {"id": "it-2", "item": "Bread", "price": 4}]}')`);
    let changed = false;
    const f = (async (u: string, i: RequestInit) => {
      if (String(u).endsWith("/pages") && !changed) {
        changed = true;
        await db.query(`update facts set data = jsonb_set(data, '{items,0,price}', '99'), updated_at = clock_timestamp() where external_id = 'r-1'`);
      }
      return notion.f(u, i);
    }) as typeof fetch;
    const res = await mirrorToNotion({ token: "x", ledger: L, receipts: R, fetch: f }, db, { delayMs: 0 });
    expect(res.tables.receiptItems).toMatchObject({ created: 2, errors: [] });
    const [doc] = await db.query("select data -> 'items' as items from facts where external_id = 'r-1'");
    expect(doc.items).toMatchObject([{ price: 99, notionId: expect.any(String) }, { price: 4, notionId: expect.any(String) }]);
  });

  it("refuses to trash most of the database", async () => {
    const db = await testDb();
    const notion = fakeNotion();
    for (let i = 0; i < 30; i++) notion.add(L, `p-${i}`, { Name: { title: t("x") }, Date: { date: { start: "2026-11-01" } } });
    const res = await mirrorToNotion({ token: "x", ledger: L, fetch: notion.f }, db, { delayMs: 0 });
    expect(res.tables.transactions!.archived).toBe(0);
    expect(res.tables.transactions!.errors[0]).toMatch(/not trashing 30/);
  });
});
