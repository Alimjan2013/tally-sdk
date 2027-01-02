/**
 * Daily read-only copy of tally in Notion (tally is the data; Notion is only a mirror).
 *
 * For each table (groups, transactions, receipt items, balances, rules):
 *   - a tally row with a notion_id: its Notion page is updated where a field differs;
 *   - a tally row without one: a Notion page is made (a ledger row first reuses an unclaimed
 *     page with the same Import ID), and its id is saved back in notion_id;
 *   - removed items, archived snapshots and Notion pages no tally row points at go to the trash.
 * Fields are compared with what Notion shows, so an unchanged row costs no write.
 * Writes stop at `maxWrites` (a platform may limit the calls of one run); the next run carries on.
 */
import { Changed, type Change, type Store, type Version } from "../../core/store";
import type { Core } from "../../core/project";
import { viewOf, type Loaded } from "../../core/view";

const API = "https://api.notion.com/v1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MirrorEnv {
  token: string;
  ledger: string;
  groups?: string;
  receipts?: string;
  balances?: string;
  rules?: string;
  fetch?: typeof fetch;
}

export interface MirrorOptions {
  dryRun?: boolean;
  /** Most writes in one run (Notion creates, updates, archives, and saving new page ids in tally). */
  maxWrites?: number;
  /** Pause between writes; Notion allows about 3 requests a second. */
  delayMs?: number;
}

type Val = string | number | boolean | null;

interface Field {
  /** Value as Notion shows it now. */
  read: (page: any) => Val;
  /** Value tally has, as Notion can hold it: else it would differ again on every run. */
  want: (row: any) => Val;
  /** Notion properties that set it. */
  write: (v: Val, row: any) => Record<string, unknown>;
  /** Property names this field needs on the database (skipped if missing and not addable). */
  props: string[];
}

interface Table {
  key: "groups" | "transactions" | "receiptItems" | "balances" | "rules";
  databaseId?: string;
  /** The rows (flat, Notion's field names); `gone` rows only send their page to the trash. */
  rows: (l: Loaded) => any[];
  /** Saves a row's new Notion page id (none: the page is found again by `adoptKey`). */
  saveId?: (l: Loaded, row: any, id: string) => Change;
  fields: Field[];
  gone?: (row: any) => boolean;
  /** Notion page to reuse for a row with no notion_id (ledger: same Import ID). */
  adoptKey?: { row: (row: any) => string | null; page: (page: any) => string | null };
}

// ---------- Notion values ----------

const plain = (rt: any[] | undefined) => (rt ?? []).map((x: any) => x.plain_text ?? x.text?.content ?? "").join("");
const rich = (s: Val) => (s ? [{ type: "text", text: { content: String(s) } }] : []);
const numOf = (p: any) => (typeof p?.number === "number" ? p.number : null);
const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
/** Text, cut to the 2,000 characters Notion takes. */
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).slice(0, 2000));
/** The name of an option: Notion allows no comma in one. */
const option = (v: unknown) => (v ? String(v).replace(/,/g, " ") : null);
const day = (v: unknown) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

const title = (prop: string, want: (r: any) => Val): Field => ({
  props: [prop],
  read: (pg) => plain(pg.properties[prop]?.title),
  want,
  write: (v) => ({ [prop]: { title: rich(v) } }),
});
const text = (prop: string, col: string): Field => ({
  props: [prop],
  read: (pg) => plain(pg.properties[prop]?.rich_text),
  want: (r) => str(r[col]),
  write: (v) => ({ [prop]: { rich_text: rich(v) } }),
});
const number = (prop: string, col: string, dflt: number | null = null): Field => ({
  props: [prop],
  read: (pg) => numOf(pg.properties[prop]) ?? dflt,
  want: (r) => num(r[col]),
  write: (v) => ({ [prop]: { number: v } }),
});
const select = (prop: string, col: string): Field => ({
  props: [prop],
  read: (pg) => pg.properties[prop]?.select?.name ?? null,
  want: (r) => option(r[col]),
  write: (v) => ({ [prop]: { select: v ? { name: v } : null } }),
});
const check = (prop: string, col: string): Field => ({
  props: [prop],
  read: (pg) => !!pg.properties[prop]?.checkbox,
  want: (r) => !!r[col],
  write: (v) => ({ [prop]: { checkbox: !!v } }),
});
const date = (prop: string, col: string): Field => ({
  props: [prop],
  read: (pg) => pg.properties[prop]?.date?.start?.slice(0, 10) ?? null,
  want: (r) => day(r[col]),
  write: (v) => ({ [prop]: { date: v ? { start: v } : null } }),
});
/** Relation to one page; `col` holds the target's notion_id (joined in the select). */
const relation = (prop: string, col: string): Field => ({
  props: [prop],
  read: (pg) => pg.properties[prop]?.relation?.[0]?.id?.replace(/-/g, "") ?? null,
  want: (r) => (r[col] ? String(r[col]).replace(/-/g, "") : null),
  write: (v) => ({ [prop]: { relation: v ? [{ id: v }] : [] } }),
});

const same = (a: Val, b: Val) => {
  if (typeof a === "number" || typeof b === "number") {
    if (a === null || b === null) return a === b;
    return Math.abs(Number(a) - Number(b)) < 0.00005;
  }
  return (a ?? "") === (b ?? "");
};

// ---------- Tables ----------

const pageKind = (pg: any) => pg.properties["Kind"]?.select?.name ?? (pg.properties["Is Internal Transfer"]?.checkbox ? "Move" : null);
const pageShare = (pg: any) => (typeof pg.properties["Share"]?.number === "number" ? pg.properties["Share"].number : 1);

/**
 * `changedData`: where a row's Notion page id is kept, in its fact's or thing's data (a mirror detail, not a
 * judgment). The changed data is kept here since the core was read, so the next id saved on the same fact or thing
 * keeps this one. The loaded core itself is never changed: it can be shared with other requests (sqlite/store.ts).
 */
function tables(env: MirrorEnv, changedData: Map<string, Record<string, any>>): Table[] {
  const txnFields: Field[] = [
    title("Name", (r) => str(r.name)),
    text("Bank text", "bank_text"),
    date("Date", "date"),
    select("Account", "account"),
    {
      props: ["Amount (EUR)", "Price"],
      read: (pg) => numOf(pg.properties["Amount (EUR)"]),
      want: (r) => num(r.amount_eur),
      write: (v) => ({ "Amount (EUR)": { number: v }, Price: { number: v === null ? null : Math.abs(Number(v)) } }),
    },
    number("Original Amount", "orig_amount"),
    select("Original Currency", "orig_currency"),
    number("Fee (EUR)", "fee_eur", 0),
    select("Type", "bank_type"),
    {
      props: ["Kind", "Is Internal Transfer"],
      read: pageKind,
      want: (r) => r.kind ?? null,
      write: (v) => ({ Kind: { select: v ? { name: v } : null }, "Is Internal Transfer": { checkbox: v === "Move" } }),
    },
    {
      props: ["Category"],
      read: (pg) => pg.properties["Category"]?.multi_select?.[0]?.name ?? null,
      want: (r) => option(r.category),
      write: (v) => ({ Category: { multi_select: v ? [{ name: v }] : [] } }),
    },
    {
      props: ["Share"],
      read: (pg) => Math.min(1, Math.max(0, pageShare(pg))),
      want: (r) => num(r.share),
      write: (v) => ({ Share: { number: v } }),
    },
    check("Needs review", "needs_review"),
    text("Notes", "notes"),
    text("Import ID", "import_id"),
    relation("Group", "group_notion"),
    relation("Matched transfer", "matched_notion"),
  ];

  const itemFields: Field[] = [
    title("Item", (r) => str(r.item) || "(item)"),
    date("Date", "date"),
    number("Price (EUR)", "price_eur", 0),
    check("Discount", "discount"),
    select("Sub-category", "sub_category"),
    text("Receipt ID", "receipt_id"),
    text("Store", "store"),
    number("Receipt total", "receipt_total"),
    number("Shared by", "shared_by"),
    text("Currency", "currency"),
    text("Note", "note"),
    check("Date guessed", "date_guessed"),
    relation("Ledger row", "txn_notion"),
  ];

  const snapFields: Field[] = [
    title("Name", (r) => `${r.account} ${day(r.date)}`),
    select("Account", "account"),
    date("Date", "date"),
    number("Balance", "balance"),
    select("Currency", "currency"),
    select("Source", "source"),
    number("Expected", "expected"),
    number("Gap", "gap"),
    text("Note", "note"),
  ];

  const dataOf = (id: string, data: Record<string, any>) => changedData.get(id) ?? structuredClone(data);
  const onFact = (l: Loaded, id: string, put: (data: Record<string, any>) => void): Change => {
    const data = dataOf(id, l.core.facts.find((f) => f.id === id)!.data);
    put(data);
    changedData.set(id, data);
    return { op: "setFact", id, set: { data } };
  };
  const factId = (l: Loaded, id: string, notionId: string) => onFact(l, id, (d) => (d.notionId = notionId));

  return [
    {
      key: "groups",
      databaseId: env.groups,
      rows: (l) =>
        l.things.filter((t) => t.type === "event").map((t) => ({ id: t.id, notion_id: t.data.notionId ?? null, name: t.name, date: t.data.start ?? null, notes: t.data.notes ?? "" })),
      saveId: (l, row, id) => {
        const data = dataOf(row.id, l.things.find((x) => x.id === row.id)!.data);
        data.notionId = id;
        changedData.set(row.id, data);
        return { op: "setThing", id: row.id, set: { data } };
      },
      // Type and My part were never kept in tally's events: Notion keeps what it has.
      fields: [title("Name", (r) => str(r.name)), date("Date", "date"), text("Notes", "notes")],
    },
    {
      key: "transactions",
      databaseId: env.ledger,
      rows: (l) => {
        const facts = new Map(l.core.facts.map((x) => [x.id, x]));
        const groupNotion = new Map(l.things.map((t) => [t.id, t.data.notionId ?? null]));
        return [...l.rows].reverse().map((t) => {
          const x = facts.get(t.id)!;
          const matched = l.current("fact", t.id, "transfer")?.value ?? null;
          return {
            id: t.id, notion_id: x.data.notionId ?? null, import_id: x.externalId, account: t.account, date: t.date, name: t.name, bank_text: t.bankName ?? null,
            amount_eur: t.amountHome, orig_amount: t.origAmount, orig_currency: t.origCurrency, fee_eur: num(x.data.fee) ?? 0, bank_type: x.data.bankType ?? null,
            kind: t.kind, category: t.category, share: t.share, needs_review: t.needsReview, notes: t.notes,
            group_notion: t.trip ? groupNotion.get(t.trip) ?? null : null, matched_id: matched, matched_notion: matched ? facts.get(matched)?.data.notionId ?? null : null, group_id: t.trip,
          };
        });
      },
      saveId: (l, row, id) => factId(l, row.id, id),
      fields: txnFields,
      adoptKey: { row: (r) => r.import_id || null, page: (pg) => plain(pg.properties["Import ID"]?.rich_text) || null },
    },
    {
      key: "receiptItems",
      databaseId: env.receipts,
      rows: (l) => {
        const rowNotion = new Map(l.core.facts.map((x) => [x.id, x.data.notionId ?? null]));
        return l.documents.flatMap((d) =>
          d.items.map((i, line) => ({
            id: i.id, doc: d.id, line, notion_id: (l.core.facts.find((x) => x.id === d.id)?.data.items?.[line]?.notionId as string | undefined) ?? null,
            receipt_id: d.receiptId, date: d.date, item: i.item, price_eur: i.price, discount: i.discount, sub_category: i.subCategory, store: d.store,
            receipt_total: d.total, shared_by: d.sharedBy, currency: d.currency, note: d.note, date_guessed: d.dateGuessed, removed_at: d.removed || i.removed ? true : null,
            txn_notion: d.txnId ? rowNotion.get(d.txnId) ?? null : null, txn_id: d.txnId,
          })),
        );
      },
      saveId: (l, row, id) => onFact(l, row.doc, (d) => (d.items.find((i: { id: string }) => i.id === row.id).notionId = id)),
      fields: itemFields,
      gone: (r) => !!r.removed_at,
    },
    {
      key: "balances",
      databaseId: env.balances,
      rows: (l) =>
        l.core.facts
          .filter((x) => x.type === "balance")
          .map((x) => ({ id: x.id, notion_id: x.data.notionId ?? null, account: x.account, date: x.date, balance: x.amount, currency: x.currency, source: x.source, expected: num(x.data.expected), gap: num(x.data.gap), note: x.data.note ?? "", archived: !!l.current("fact", x.id, "ignore")?.value })),
      saveId: (l, row, id) => factId(l, row.id, id),
      fields: snapFields,
      gone: (r) => !!r.archived,
    },
    {
      key: "rules",
      databaseId: env.rules,
      // A rule is a judgment, which never changes: its page is found again by the merchant each run.
      rows: (l) => {
        const merchants = new Set(l.core.judgments.filter((j) => j.subjectType === "merchant" && j.field === "rule").map((j) => j.subjectId));
        return [...merchants].map((m) => l.current("merchant", m, "rule")).filter((j) => j?.value).map((j) => ({ id: j!.id, notion_id: null, merchant: j!.subjectId, kind: j!.value.kind, category: j!.value.category ?? null, share: j!.value.share ?? null }));
      },
      fields: [title("Merchant", (r) => str(r.merchant)), select("Kind", "kind"), text("Category", "category"), number("Share", "share")],
      adoptKey: { row: (r) => r.merchant, page: (pg) => plain(pg.properties["Merchant"]?.title) || null },
    },
  ];
}

// ---------- Run ----------

export interface TableResult {
  pages: number;
  rows: number;
  created: number;
  updated: number;
  archived: number;
  unchanged: number;
  /** Changes left for the next run (write limit reached). */
  left: number;
  /** A few examples of what changed, for checking a dry run. */
  examples: string[];
  errors: string[];
}

export async function mirrorToNotion(env: MirrorEnv, store: Store, opts: MirrorOptions = {}) {
  const dryRun = !!opts.dryRun;
  const maxWrites = opts.maxWrites ?? 700;
  const delay = opts.delayMs ?? 340;
  const f = env.fetch ?? fetch;
  let writes = 0;

  const call = async (path: string, method: string, body?: unknown, attempt = 0): Promise<any> => {
    const res = await f(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.token}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(Number(res.headers.get("Retry-After") ?? 1 + attempt) * 1000);
      return call(path, method, body, attempt + 1);
    }
    if (!res.ok) throw new Error(`Notion ${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
  const write = async (path: string, method: string, body: unknown) => {
    writes++;
    if (dryRun) return { id: `dry-${writes}` };
    const out = await call(path, method, body);
    await sleep(delay);
    return out;
  };
  const allPages = async (databaseId: string) => {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(`/databases/${databaseId}/query`, "POST", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      out.push(...page.results);
      cursor = page.has_more ? page.next_cursor : undefined;
    } while (cursor);
    return out;
  };

  const result: Partial<Record<Table["key"], TableResult>> = {};
  const changedData = new Map<string, Record<string, any>>();
  for (const t of tables(env, changedData)) {
    if (!t.databaseId) continue;
    const r: TableResult = { pages: 0, rows: 0, created: 0, updated: 0, archived: 0, unchanged: 0, left: 0, examples: [], errors: [] };
    result[t.key] = r;
    const note = (s: string) => r.examples.length < 15 && r.examples.push(s);
    try {
      const [schema, pages] = await Promise.all([call(`/databases/${t.databaseId}`, "GET"), allPages(t.databaseId)]);
      // What was loaded, not the view's core: that is another one once two people were merged, and the store doesn't know it.
      let seen: Core | Version = await store.load();
      let l = viewOf(seen);
      changedData.clear();
      const rows = t.rows(l);
      r.pages = pages.length;
      r.rows = rows.length;
      const known = new Set(Object.keys(schema.properties ?? {}));
      // Bank text is made on the first rename; add it if a row needs it.
      if (t.key === "transactions" && !known.has("Bank text") && rows.some((x) => x.bank_text)) {
        if (!dryRun) await call(`/databases/${t.databaseId}`, "PATCH", { properties: { "Bank text": { rich_text: {} } } });
        known.add("Bank text");
      }
      const fields = t.fields.filter((fl) => fl.props.every((p) => known.has(p)));
      const live = (pg: any) => !pg.archived && !pg.in_trash;
      const byId = new Map<string, any>(pages.filter(live).map((pg) => [pg.id.replace(/-/g, ""), pg]));
      const claimed = new Set<string>(rows.filter((x) => x.notion_id).map((x) => String(x.notion_id).replace(/-/g, "")));
      const adoptable = new Map<string, any>();
      if (t.adoptKey) for (const pg of byId.values()) {
        const k = t.adoptKey.page(pg);
        if (k && !claimed.has(pg.id.replace(/-/g, "")) && !adoptable.has(k)) adoptable.set(k, pg);
      }
      const budget = (n = 1) => writes + n <= maxWrites;
      const props = (row: any, only?: Field[]) => Object.assign({}, ...(only ?? fields).map((fl) => fl.write(fl.want(row), row)));
      const saveId = async (row: any, id: string) => {
        row.notion_id = id;
        // Counts against the limit too.
        if (dryRun || !t.saveId) return;
        writes++;
        // Someone can change the ledger while pages are made: then the id goes into the data as it is now.
        for (let tries = 0; ; tries++)
          try {
            seen = (await store.apply([t.saveId(l, row, id)], seen)) as Version;
            return;
          } catch (e) {
            if (!(e instanceof Changed) || tries === 3) throw e;
            seen = await store.load();
            l = viewOf(seen);
            changedData.clear();
          }
      };
      // Rows pointing at a page that is gone (deleted in Notion) are made again.
      for (const row of rows) if (row.notion_id && !byId.has(String(row.notion_id).replace(/-/g, "")) && !t.gone?.(row)) {
        claimed.delete(String(row.notion_id).replace(/-/g, ""));
        row.notion_id = null;
      }

      // 1. New rows: reuse a page with the same key, else make one (relations come in step 2).
      for (const row of rows) {
        if (row.notion_id || t.gone?.(row)) continue;
        const k = t.adoptKey?.row(row);
        const pg = k ? adoptable.get(k) : undefined;
        if (pg) {
          adoptable.delete(k!);
          claimed.add(pg.id.replace(/-/g, ""));
          await saveId(row, pg.id);
          continue;
        }
        if (!budget(dryRun ? 1 : 2)) {
          r.left++;
          continue;
        }
        const noRelations = fields.filter((fl) => !fl.props.some((p) => schema.properties[p]?.type === "relation"));
        try {
          const made = await write("/pages", "POST", { parent: { database_id: t.databaseId }, properties: props(row, noRelations) });
          r.created++;
          note(`new: ${row.date ?? ""} ${row.name ?? row.item ?? row.account ?? row.merchant ?? ""}`.trim());
          if (!dryRun) await saveId(row, made.id);
        } catch (e) {
          r.errors.push((e as Error).message);
        }
      }
      // A transfer's other side may have got its page just now.
      if (t.key === "transactions") {
        const idOf = new Map(rows.map((x) => [x.id, x.notion_id]));
        for (const row of rows) if (row.matched_id) row.matched_notion = idOf.get(row.matched_id) ?? null;
      }
      // Pages of rows made in this run (empty, so step 2 fills their relations).
      if (!dryRun) for (const row of rows) if (row.notion_id && !byId.has(String(row.notion_id).replace(/-/g, ""))) byId.set(String(row.notion_id).replace(/-/g, ""), { id: row.notion_id, properties: {}, fresh: true });

      // 2. Existing pages: write only the fields that differ.
      for (const row of rows) {
        if (!row.notion_id || t.gone?.(row)) continue;
        const pg = byId.get(String(row.notion_id).replace(/-/g, ""));
        if (!pg) continue;
        const differ = pg.fresh
          ? fields.filter((fl) => fl.props.some((p) => schema.properties[p]?.type === "relation") && fl.want(row) !== null)
          : fields.filter((fl) => !same(fl.read(pg), fl.want(row)));
        if (!differ.length) {
          if (!pg.fresh) r.unchanged++;
          continue;
        }
        if (!budget()) {
          r.left++;
          continue;
        }
        try {
          await write(`/pages/${pg.id}`, "PATCH", { properties: props(row, differ) });
          if (!pg.fresh) {
            r.updated++;
            note(`changed: ${row.date ?? ""} ${row.name ?? row.item ?? row.account ?? row.merchant ?? ""}: ${differ.map((fl) => `${fl.props[0]} ${JSON.stringify(fl.read(pg))} → ${JSON.stringify(fl.want(row))}`).join(", ")}`);
          }
        } catch (e) {
          r.errors.push((e as Error).message);
        }
      }

      // 3. Trash: removed rows, and pages no tally row points at. Not when tally looks empty (safety).
      const wanted = new Set(rows.filter((x) => x.notion_id && !t.gone?.(x)).map((x) => String(x.notion_id).replace(/-/g, "")));
      const extra = [...byId.values()].filter((pg) => !pg.fresh && !wanted.has(pg.id.replace(/-/g, "")));
      if (extra.length && (rows.length === 0 || extra.length > Math.max(20, pages.length / 2))) {
        r.errors.push(`not trashing ${extra.length} of ${pages.length} pages: too many for a mirror, check by hand`);
      } else {
        for (const pg of extra) {
          if (!budget()) {
            r.left++;
            continue;
          }
          try {
            await write(`/pages/${pg.id}`, "PATCH", { archived: true });
            r.archived++;
            note(`trash: ${plain((Object.values(pg.properties ?? {}).find((p: any) => p?.type === "title" || p?.title) as any)?.title) || pg.id}`);
          } catch (e) {
            r.errors.push((e as Error).message);
          }
        }
      }
    } catch (e) {
      r.errors.push((e as Error).message);
    }
  }

  const left = Object.values(result).reduce((s, x) => s + (x?.left ?? 0), 0);
  return { dryRun, writes, done: left === 0, tables: result };
}

