import { readFileSync } from "node:fs";
import { dbStore } from "../src/core/db/core";
import { describe, expect, it } from "vitest";
// Only public entries: what someone using the package can import.
import { createTally, memoryStore } from "../src/index";
import { postgresStore } from "../src/core/db/postgres-store";
import { openPostgres, pgliteDb } from "../src/postgres";
import { PGlite } from "@electric-sql/pglite";
import type { RawRow } from "../src/core/types";
import { csv, parseRevolut, parseSPankki, parseWise } from "../src/sources/public";
import { loadCore } from "../src/core/db/core-store";
import { neonStore } from "../src/core/db/neon-store";
import { runPipeline } from "../src/core/pipeline";
import type { Core } from "../src/core/project";
import { testDb } from "./helpers/pglite";

const fixture = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");

// A bank that writes 03.11.2026 and 2.400,00 (made-up lines; two identical ones are two purchases).
const BANK_CSV = `Booking date,Text,Amount
03.11.2026,CORNER GROCER 12,"-12,50"
04.11.2026,Example Employer Oy salary,"2.400,00"
05.11.2026,Pizza Place,"-18,00"
05.11.2026,Pizza Place,"-18,00"
07.11.2026,Transfer to savings,"-300,00"
`;

describe("headless: a bank CSV to a monthly report, no database, no UI", () => {
  const tellAndImport = async (tally: ReturnType<typeof createTally>) => {
    await tally.tell({
      accounts: [{ name: "Main card" }, { name: "Savings", kind: "savings", ledger: false }],
      categories: ["Groceries", "Dining", "Salary"],
      rules: [
        { id: "salary", when: { name: "employer", direction: "in" }, then: { kind: "Earn", category: "Salary" } },
        { id: "saving", when: { name: "savings" }, then: { kind: "Move", to: "Savings" } },
        { id: "spend", when: {}, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
      ],
      categoryRules: [{ pattern: "grocer", category: "Groceries" }, { pattern: "pizza", category: "Dining" }],
    });
    const rows = csv(BANK_CSV, { account: "Main card", date: "Booking date", amount: "Amount", text: "Text", dateOrder: "dmy", decimal: "," });
    return { rows, imported: await tally.import(rows) };
  };

  it("reads the file with your column map, decides with your rules, and reports the month", async () => {
    const tally = createTally({ store: memoryStore() });
    const { rows, imported } = await tellAndImport(tally);
    expect(rows.map((r) => [r.date, r.amount])).toEqual([["2026-11-03", -12.5], ["2026-11-04", 2400], ["2026-11-05", -18], ["2026-11-05", -18], ["2026-11-07", -300]]);
    expect(imported).toMatchObject({ created: 5, skipped: 0, errors: [], unread: [] });
    expect(await tally.import(rows)).toMatchObject({ created: 0, skipped: 5, errors: [], unread: [] });

    expect((await tally.run()).rules).toMatchObject({ decided: 5, needsReview: 0 });
    const decided = (await tally.rows.list()).sort((a, b) => a.date.localeCompare(b.date));
    expect(decided.map((r) => [r.kind, r.category ?? r.to])).toEqual([["Spend", "Groceries"], ["Earn", "Salary"], ["Spend", "Dining"], ["Spend", "Dining"], ["Move", "Savings"]]);

    const nov = await tally.report("2026-11");
    expect(nov).toMatchObject({ month: "2026-11", income: 2400, spending: 48.5 });
    // Running again decides nothing new.
    expect((await tally.run()).rules).toMatchObject({ decided: 0 });
  });

  it("undo takes a decision back, and the next run decides the row again", async () => {
    const tally = createTally({ store: memoryStore() });
    await tellAndImport(tally);
    await tally.run();
    const batch = (await tally.store.load()).judgments.find((j) => j.field === "category" && j.value === "Groceries")!.batch!;
    await tally.undo(batch);
    expect((await tally.rows.list()).find((r) => r.name.startsWith("CORNER"))?.kind ?? null).toBeNull();
    expect((await tally.run()).rules).toMatchObject({ decided: 1 });
  });

  it("the same script on the Postgres store gives the same report", async () => {
    const mem = createTally({ store: memoryStore() });
    const pg = createTally({ store: postgresStore(await testDb({ empty: true })) });
    for (const t of [mem, pg]) await tellAndImport(t), await t.run();
    expect(await pg.report()).toEqual(await mem.report());
  });

  it("openPostgres makes the schema and opens a store in one call, again on every start", async () => {
    const pg = new PGlite();
    const tally = createTally({ store: await openPostgres(pgliteDb(pg)) });
    await tellAndImport(tally);
    await tally.run();
    const again = createTally({ store: await openPostgres(pgliteDb(pg)) });
    expect(await again.report()).toEqual(await tally.report());
    await pg.close();
  });
});

describe("headless: what a first-time user gets wrong is said, not swallowed", () => {
  const setup = async () => {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({ accounts: [{ name: "Main card" }], rules: [{ id: "rent", when: { name: "rent" }, then: { kind: "Spend", category: "Rent" } }, { id: "spend", when: {}, then: { kind: "Spend", category: "Other" } }] });
    return tally;
  };
  const file = (currency: string) => `Date,Text,Amount,Currency\n2026-11-03,Landlord rent,-900,EUR\n2026-11-04,Hotel abroad,-100,${currency}\n`;
  const cols = { account: "Main card", date: "Date", amount: "Amount", text: "Text", currency: "Currency" };

  it("a line in another currency with no EUR value is marked for review, not left out silently", async () => {
    const tally = await setup();
    await tally.import(csv(file("USD"), cols));
    expect(await tally.run()).toMatchObject({ noHomeValue: 1 });
    const hotel = (await tally.rows.list()).find((r) => r.name === "Hotel abroad")!;
    expect(hotel).toMatchObject({ needsReview: true, amountHome: null });
    expect(hotel.notes).toMatch(/No EUR value/);
    expect(await tally.run()).toMatchObject({ noHomeValue: 1 }); // still waiting
    await tally.rows.update(hotel.id, { amountHome: -92.5 });
    expect(await tally.run()).toMatchObject({ noHomeValue: 0 });
    expect((await tally.rows.list()).find((r) => r.id === hotel.id)).toMatchObject({ needsReview: false, amountHome: -92.5, kind: "Spend", notes: "" });
    const rent = (await tally.rows.list()).find((r) => r.name === "Landlord rent")!;
    await expect(tally.rows.update(rent.id, { amountHome: -1 })).rejects.toThrow("The bank gave");
  });

  it("an account nobody told tally about is refused", async () => {
    const tally = await setup();
    await expect(tally.import(csv(file("EUR"), { ...cols, account: "Mian card" }))).rejects.toThrow(/Unknown account "Mian card"/);
  });

  it("a rule left out of a later tell stops deciding", async () => {
    const tally = await setup();
    await tally.tell({ rules: [{ id: "spend", when: {}, then: { kind: "Spend", category: "Other" } }] });
    await tally.import(csv(file("EUR"), cols));
    await tally.run();
    expect((await tally.rows.list()).find((r) => r.name === "Landlord rent")?.category).toBe("Other");
  });
});

describe("headless steps decide exactly what the Worker's pipeline decides", () => {
  /** Each bank line's decided fields, keyed by import id (fact ids are random per store). */
  const decided = (core: Core, rows: Awaited<ReturnType<ReturnType<typeof createTally>["rows"]["list"]>>) => {
    const ext = new Map(core.facts.map((f) => [f.id, f.externalId]));
    return Object.fromEntries(rows.map((r) => [ext.get(r.id), [r.kind, r.category, r.to ?? null, r.share, r.needsReview, r.amountHome, r.notes]]).sort());
  };

  /** The same lines through both, on the test household's rules: every decided field must agree. */
  const agree = async (lines: RawRow[], accounts: string[] = []) => {
    const TODAY = "2026-11-30";
    // The Worker's way: importRows, then the pipeline, on Postgres.
    const db = await testDb();
    if (accounts.length) await neonStore(db).tell({ accounts: accounts.map((name) => ({ name })) });
    const seed = await loadCore(db);
    await neonStore(db).import(lines);
    // run() matches transfers from the oldest line just imported (older than its usual 60 days here): the same span.
    const from = (await loadCore(db)).facts.map((f) => f.date).sort()[0];
    await runPipeline(dbStore(db), { today: TODAY, from });
    const viaWorker = await loadCore(db);

    // The headless way, from the same told things, in memory.
    const tally = createTally({ store: memoryStore({ things: seed.things }), today: () => TODAY });
    await tally.import(lines);
    await tally.run();
    const viaTally = await tally.store.load();

    const rows = await tally.rows.list();
    const workerRows = await createTally({ store: memoryStore(viaWorker) }).rows.list();
    expect(rows).toHaveLength(lines.length);
    expect(decided(viaTally, rows)).toEqual(decided(viaWorker, workerRows));
    return rows;
  };

  it.each([
    ["Revolut", () => parseRevolut(fixture("revolut-personal.csv"))],
    ["Wise", () => parseWise(fixture("wise-eur.csv"))],
    ["S-Pankki", () => parseSPankki(fixture("spankki.csv"))],
  ])("on a %s statement", async (account, lines) => {
    await agree(lines(), [account]);
  });

  it("on several accounts, with transfers that pair and ones that don't", async () => {
    const raw = (id: string, account: string, date: string, name: string, amount: number, bankType = "Transfer"): RawRow =>
      ({ importId: id, account, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType }) as RawRow;
    const rows = await agree([
      raw("out", "Business", "2026-11-03", "Card top-up", -80),
      raw("in", "Everyday", "2026-11-04", "Apple Pay deposit", 80),
      raw("home", "Our Home", "2026-11-05", "Transfer in", 300),
      raw("broker", "Business", "2026-11-06", "Broker deposit", -150),
      raw("shop", "Everyday", "2026-11-07", "Greengrocer", -20, "CARD"),
      raw("shared", "Our Home", "2026-11-08", "Unknown Shop", -30, "CARD"),
      raw("term", "Everyday", "2026-11-09", "Fixed term deposit", -90),
    ]);
    const by = (name: string) => rows.find((r) => r.name === name)!;
    expect([by("Card top-up").matched, by("Apple Pay deposit").matched]).toEqual([true, true]);
    expect(by("Broker deposit")).toMatchObject({ kind: "Move", to: "Index Funds" });
    expect(by("Fixed term deposit")).toMatchObject({ kind: "Move", to: "Fixed Term" });
    expect(by("Unknown Shop")).toMatchObject({ share: 0.5, needsReview: true });
  });
});

describe("headless: recurring payments in an old statement", () => {
  it("judges them as of the statement's last line, not today's date", async () => {
    const lines = ["09", "10", "11"].flatMap((m) => [`2026-${m}-02,LANDLORD OY,-950`, `2026-${m}-05,STREAMFLIX,-15.99`, `2026-${m}-26,CORNER GROCER,-${(Number(m) - 8) * 25}`]);
    const tally = createTally({ store: memoryStore(), today: () => "2027-01-20" });
    await tally.tell({ accounts: [{ name: "Main card" }], rules: [{ id: "spend", when: {}, then: { kind: "Spend", category: "Other" } }] });
    await tally.import(csv(`Date,Text,Amount\n${lines.join("\n")}\n`, { account: "Main card", date: "Date", amount: "Amount", text: "Text" }));
    await tally.run();
    // Imported in January, the statement ends 26 Nov: rent last paid 2 Nov has not stopped.
    expect((await tally.recurring.list()).map((r) => [r.amount, r.nextDate]).sort()).toEqual([[15.99, "2026-12-05"], [950, "2026-12-02"]]);
  });
});

describe("debts.balances: who owes you what, without summing entries by hand", () => {
  it("splits a dinner three ways and gives each person's balance", async () => {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({
      accounts: [{ name: "Main card" }],
      people: [{ name: "Matti", relation: "friend", aliases: [] }, { name: "Liisa", relation: "friend", aliases: [] }],
      rules: [{ id: "spend", when: {}, then: { kind: "Spend", category: "Dining" } }],
    });
    await tally.import(csv("Date,Text,Amount\n2026-11-05,Pizza Place,-30.00\n", { account: "Main card", date: "Date", amount: "Amount", text: "Text" }));
    await tally.run();
    const [row] = await tally.rows.list();
    const people = await tally.people.list();
    await tally.debts.split(row!.id, { people: people.map((p) => ({ personId: p.id, weight: 1 })), myWeight: 1 });
    const b = await tally.debts.balances();
    expect(b.map((x) => [x.name, x.owes]).sort()).toEqual([["Liisa", 10], ["Matti", 10]]);
    expect((await tally.report("2026-11"))?.spending).toBe(10);
  });
});

describe("home currency: a tally that counts in SEK", () => {
  it("counts SEK lines as they are, asks about a line in euros, and says SEK everywhere", async () => {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({ currency: "SEK", accounts: [{ name: "Kort" }], rules: [{ id: "spend", when: {}, then: { kind: "Spend", category: "Mat" } }] });
    expect((await tally.know()).currency).toBe("SEK");
    expect((await tally.accounts.list())[0]).toMatchObject({ name: "Kort", currency: "SEK" });
    const file = "Datum,Text,Belopp,Valuta\n2026-11-03,ICA Maxi,-245.50,SEK\n2026-11-04,Cafe Paris,-12.00,EUR\n";
    await tally.import(csv(file, { account: "Kort", date: "Datum", amount: "Belopp", text: "Text", currency: "Valuta" }));
    expect(await tally.run()).toMatchObject({ noHomeValue: 1 });
    const rows = await tally.rows.list();
    expect(rows.find((r) => r.name === "ICA Maxi")).toMatchObject({ amountHome: -245.5 });
    expect(rows.find((r) => r.name === "Cafe Paris")).toMatchObject({ amountHome: null, needsReview: true });
    expect(rows.find((r) => r.name === "Cafe Paris")!.notes).toContain("No SEK value");
    expect((await tally.report("2026-11"))?.spending).toBe(245.5);
  });

  it("refuses a currency that isn't a three-letter code", async () => {
    await expect(createTally({ store: memoryStore() }).tell({ currency: "kr" })).rejects.toThrow(/three-letter/);
  });
});

describe("home currency: a file with no currency column is in your home currency", () => {
  it("counts its lines in SEK", async () => {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({ currency: "SEK", accounts: [{ name: "Kort" }], rules: [{ id: "spend", when: {}, then: { kind: "Spend", category: "Mat" } }] });
    await tally.import(csv("Datum,Text,Belopp\n2026-11-03,ICA Maxi,-245.50\n", { account: "Kort", date: "Datum", amount: "Belopp", text: "Text" }));
    await tally.run();
    expect((await tally.report("2026-11"))?.spending).toBe(245.5);
  });
});

describe("home currency is kept in Postgres too", () => {
  it("a setting thing passes the schema", async () => {
    const pg = new PGlite();
    const tally = createTally({ store: await openPostgres(pgliteDb(pg)) });
    await tally.tell({ currency: "CNY" });
    expect((await tally.know()).currency).toBe("CNY");
    await pg.close();
  });
});
