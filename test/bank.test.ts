import { describe, expect, it } from "vitest";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { ebClient, ebJwt, pickBalance, toRawRow, type EbClient, type EbTransaction } from "../src/core/bank/enable-banking";
import { acc } from "../src/core/accounts";
import { checkConnections } from "../src/core/alerts";
import { listAlerts, saveFound } from "../src/sqlite/alerts";
import { defaultsFor, listConnections, removeConnection, saveSession as saveSessionIn, setAccountTargets as setTargetsIn } from "../src/sqlite/bank";
import { readState, signState } from "../src/server/bank-state";
import { syncBanks } from "../src/server/bank-sync";
import type { Db } from "../src/sqlite/db";
import { withoutCsvDuplicates } from "../src/core/dedupe";
import { classify } from "./helpers/classify";
import type { LedgerRow } from "../src/core/types";
import { knowFor } from "./helpers/know";
import { storeOf, testDb as newDb } from "./helpers/db";

/** An account for each bank these tests connect. A bank account is matched to yours by the bank's name. */
const ACCOUNTS = ["Northbank", "Harbour", "Wise", "Revolut"].map((name) => acc({ name, ledger: true, balance: true, source: "statement", ledgerTarget: true, balanceTarget: true }));
const testDb = async () => {
  const db = await newDb({ empty: true });
  for (const a of ACCOUNTS) await storeOf(db).accounts.save(a);
  return db;
};

const saveSession = async (db: Db, session: Parameters<typeof saveSessionIn>[1], until: string | null) => saveSessionIn(db, session, until, await storeOf(db).accounts.list());
const setAccountTargets = async (db: Db, uid: string, ledger: string | null, balance: string | null) => setTargetsIn(db, uid, ledger, balance, await storeOf(db).accounts.list());

/** A row a CSV import already brought in. */
const csv = (importId: string, account: string, date: string, name: string, amount: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: account as LedgerRow["account"], date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", kind: "Spend", category: "Groceries", share: 1, needsReview: false, ...extra,
});

const b64urlJson = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

describe("Enable Banking JWT", () => {
  for (const type of ["pkcs8", "pkcs1"] as const) {
    it(`signs RS256 with a ${type} key`, async () => {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type, format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
      const jwt = await ebJwt({ EB_APP_ID: "app-1", EB_PRIVATE_KEY: privateKey }, 1_700_000_000_000);
      const [h, b, sig] = jwt.split(".");
      expect(b64urlJson(h)).toEqual({ typ: "JWT", alg: "RS256", kid: "app-1" });
      expect(b64urlJson(b)).toEqual({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: 1_700_000_000, exp: 1_700_003_600 });
      expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    });
  }
});

const tx = (over: Partial<EbTransaction>): EbTransaction => ({
  entry_reference: "r1",
  transaction_amount: { amount: "12.50", currency: "EUR" },
  credit_debit_indicator: "DBIT",
  status: "BOOK",
  booking_date: "2026-11-20",
  creditor: { name: "Corner Foods  Central" },
  ...over,
});

describe("bank rows", () => {
  it("signs amounts, names the other side, skips pending", async () => {
    expect(await toRawRow(tx({}), "Northbank")).toMatchObject({ importId: "eb|Northbank|r1", date: "2026-11-20", amount: -12.5, name: "Corner Foods Central", bankType: "OUT" });
    expect(await toRawRow(tx({ credit_debit_indicator: "CRDT", debtor: { name: "Employer Oy" }, creditor: null }), "Northbank")).toMatchObject({ amount: 12.5, name: "Employer Oy" });
    expect(await toRawRow(tx({ status: "PDNG" }), "Northbank")).toBeNull();
    // The bank's own fee line (Wise names itself as the creditor) keeps its type from the reference.
    expect(await toRawRow(tx({ creditor: { name: "Wise" }, remittance_information: ["FEE-TRANSFER-1000000004 Wise Charges for: TRANSFER-1000000004"] }), "Wise")).toMatchObject({ name: "Wise", bankType: "FEE" });
    expect(await toRawRow(tx({ transaction_amount: { amount: "0.00", currency: "EUR" } }), "Revolut")).toBeNull();
    const a = await toRawRow(tx({ entry_reference: null, creditor: null, remittance_information: ["Rent December"] }), "Northbank");
    expect(a!.name).toBe("Rent December");
    expect(a!.importId).toMatch(/^eb\|Northbank\|.{16}$/);
  });

  it("prefers the booked balance", () => {
    expect(pickBalance([{ balance_type: "CLAV", balance_amount: { amount: "900", currency: "EUR" } }, { balance_type: "CLBD", balance_amount: { amount: "400", currency: "EUR" } }])).toMatchObject({ amount: 400 });
    expect(pickBalance([])).toBeNull();
  });

  it("drops rows a statement import already has", () => {
    const r = (date: string, amount: number) => ({ date, amount }) as any;
    expect(withoutCsvDuplicates([r("2026-11-20", -5), r("2026-11-20", -5), r("2026-11-21", 9)], [r("2026-11-20", -5)])).toEqual([r("2026-11-20", -5), r("2026-11-21", 9)]);
    // The statement shows the purchase day, the bank the booking day.
    expect(withoutCsvDuplicates([r("2026-11-20", -26)], [r("2026-11-19", -26)])).toEqual([]);
    expect(withoutCsvDuplicates([r("2026-11-25", -26)], [r("2026-11-19", -26)])).toEqual([r("2026-11-25", -26)]);
  });

  it("drops Wise rows the Wise statement already has, by Wise's reference", () => {
    const eb = (importId: string, amount: number) => ({ importId, date: "2026-11-18", amount }) as any;
    const csv = [
      { importId: "wise|EUR|BALANCE-1000000001|DEBIT", date: "2026-11-18", amount: -400 },
      { importId: "wise|DKK|TRANSFER-1000000002|DEBIT", date: "2026-11-18", amount: -3000 },
    ];
    // The API shows the conversion net of its fee, and the DKK credit side, and splits the payout from its fee.
    const fresh = withoutCsvDuplicates(
      [eb("eb|Wise|11111111.BALANCE-1000000001", -398), eb("eb|Wise|22222222.BALANCE-1000000001", 3000), eb("eb|Wise|22222222.TRANSFER-1000000002", -2980), eb("eb|Wise|22222222.FEE-TRANSFER-1000000002", -20), eb("eb|Wise|11111111.CARD-1", -9)],
      csv,
    );
    expect(fresh.map((r) => r.importId)).toEqual(["eb|Wise|11111111.CARD-1"]);
  });

  it("the same number in another currency is another payment", () => {
    const r = (importId: string, currency: string, date: string) => ({ importId, date, amount: -100, currency }) as any;
    const synced = [r("eb|Wise|1.CARD-1", "EUR", "2026-11-10")];
    const dkk = r("wise|DKK|CARD-2|DEBIT", "DKK", "2026-11-12");
    expect(withoutCsvDuplicates([dkk], synced)).toEqual([dkk]);
    expect(withoutCsvDuplicates([{ ...dkk, currency: "EUR" }], synced)).toEqual([]);
  });

  it("a line matched by its reference doesn't also stand in for another of the same amount", () => {
    const r = (importId: string, date: string) => ({ importId, date, amount: -3.2, currency: "EUR" }) as any;
    const older = r("wise|EUR|CARD-10|DEBIT", "2026-11-08");
    expect(withoutCsvDuplicates([older, r("wise|EUR|CARD-11|DEBIT", "2026-11-10")], [r("eb|Wise|1.CARD-11", "2026-11-10")])).toEqual([older]);
  });

  it("a statement in another currency comes in beside what the sync brought", async () => {
    const store = storeOf(await testDb());
    const line = (importId: string, currency: string, date: string) => ({ importId, account: "Wise", date, name: "x", amount: -100, currency, amountHome: currency === "EUR" ? -100 : -13.4, fee: 0, bankType: "CARD" }) as any;
    await store.import([line("eb|Wise|1.CARD-1", "EUR", "2026-11-10")]);
    expect(await store.import([line("wise|DKK|CARD-2|DEBIT", "DKK", "2026-11-12")])).toMatchObject({ created: 1, skipped: 0 });
  });

  it("a statement uploaded after the bank sync leaves out what the sync brought (by reference, else amount and day)", async () => {
    const db = await testDb();
    const store = storeOf(db);
    const eb = (id: string, amount: number, currency = "DKK") => ({ importId: `eb|Wise|22222222.${id}`, account: "Wise", date: "2026-12-06", name: "x", amount, currency, amountHome: null, fee: 0, bankType: "OUT" }) as any;
    await store.import([eb("TRANSFER-1000000004", -1465), eb("FEE-TRANSFER-1000000004", -15)]);
    const csvRow = (importId: string, amount: number, date = "2026-12-06") => ({ importId, account: "Wise", date, name: "Sent money to Robin", amount, currency: "DKK", amountHome: null, fee: 15, bankType: "TRANSFER" }) as any;
    const rows = [csvRow("wise|DKK|TRANSFER-1000000004|DEBIT", -1480), csvRow("wise|DKK|TRANSFER-9|DEBIT", -10, "2026-12-20")];
    expect([...(await store.rows.alreadyHave(rows))]).toEqual(["wise|DKK|TRANSFER-1000000004|DEBIT"]);
    expect(await store.import(rows)).toMatchObject({ created: 1, skipped: 1 });
  });

  it("a Revolut line exported again with its text changed is the same line", async () => {
    const db = await testDb();
    const store = storeOf(db);
    const row = (desc: string, started = "2026-08-12 10:00:00") => ({ importId: `revolut|Revolut Joint|Current|${started}|-14.20|${desc}`, account: "Revolut Joint", date: "2026-08-13", name: desc, amount: -14.20, currency: "EUR", amountHome: -14.20, fee: 0, bankType: "Card Payment" }) as any;
    await store.import([row("Vfi Shop Oy Corner Market Lo")]);
    const again = [row("Shop Oy Corner Market Lo"), row("Shop Oy Corner Market Lo", "2026-08-12 18:00:00")];
    expect([...(await store.rows.alreadyHave(again))]).toEqual([again[0].importId]);
    expect(await store.import(again)).toMatchObject({ created: 1, skipped: 1 });
  });

  it("knows where accounts go by default", () => {
    expect(defaultsFor("Northbank", "EUR", ACCOUNTS)).toEqual({ ledger: null, balance: "Northbank" });
    expect(defaultsFor("Harbour Bank", "EUR", ACCOUNTS)).toEqual({ ledger: null, balance: "Harbour" });
    expect(defaultsFor("Wise", "EUR", ACCOUNTS)).toEqual({ ledger: null, balance: "Wise" });
    expect(defaultsFor("Wise", "GBP", ACCOUNTS)).toEqual({ ledger: null, balance: null });
    expect(defaultsFor("Wise", "EUR", [])).toEqual({ ledger: null, balance: null });
  });
});

describe("state", () => {
  it("round-trips, refuses tampering and old links", async () => {
    const s = await signState("secret", { aspsp: "Northbank", country: "SE", ledger: "l1" }, 1000);
    expect(await readState("secret", s, 2000)).toEqual({ aspsp: "Northbank", country: "SE", ledger: "l1" });
    expect(await readState("other", s, 2000)).toBeNull();
    expect(await readState("secret", s, 1000 + 3600_001)).toBeNull();
    expect(await readState("secret", "x.y", 2000)).toBeNull();
  });
});

describe("syncBanks", () => {
  it("imports new Northbank rows once, skips ones a CSV already had, sums Harbour balances", async () => {
    const db = await testDb();
    await storeOf(db).import([csv("file|2026-11-20|-12.50|Corner Foods", "Northbank", "2026-11-20", "Corner Foods", -12.5)]);
    await saveSession(db, { session_id: "s1", aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: "u1", account_id: { iban: "XX001" }, name: "Current", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "Northbank", "Northbank"); // rows are imported once you switch them on
    await saveSession(db, { session_id: "s2", aspsp: { name: "Harbour Bank", country: "SE" }, accounts: [{ uid: "d1", currency: "EUR" }, { uid: "d2", currency: "EUR" }] }, null);
    const calls: string[] = [];
    const eb = {
      balances: async (uid: string) => [{ balance_type: "CLBD", balance_amount: { amount: uid === "u1" ? "100" : uid === "d1" ? "1000.10" : "200.20", currency: "EUR" } }],
      transactions: async (uid: string, from: string) => {
        calls.push(`${uid}:${from}`);
        return [tx({}), tx({ entry_reference: "r2", booking_date: "2026-11-25", creditor: { name: "Book Corner" } })];
      },
    } as unknown as EbClient;
    const imported: any[] = [];
    const balances: any[] = [];
    const deps = { store: storeOf(db), eb, importRows: async (r: any[]) => (imported.push(...r), { created: r.length }), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" };
    const r = await syncBanks(deps);
    expect(calls).toEqual(["u1:2026-11-20"]); // starts where the CSV rows end; Harbour rows aren't imported
    expect(imported.map((x) => x.name)).toEqual(["Book Corner"]);
    expect(r.connections[0].accounts[0]).toMatchObject({ fetched: 2, new: 1, alreadyFromCsv: 1, balance: 100 });
    expect(balances).toEqual([
      { account: "Northbank", date: "2026-11-29", balance: 100, currency: "EUR" },
      { account: "Harbour", date: "2026-11-29", balance: 1200.3, currency: "EUR" },
    ]);
    const [c] = await listConnections(db);
    expect(c.accounts[0]).toMatchObject({ syncedFrom: "2026-11-20", syncedUntil: "2026-11-30", ledgerAccount: "Northbank" });
    // Next sync goes back five days from the last one.
    await syncBanks(deps);
    expect(calls.at(-1)).toBe("u1:2026-11-25");
  });

  it("says which of your accounts is on the other side, and keeps no number whole nor anyone else's at all", async () => {
    const db = await testDb();
    await storeOf(db).store.apply([{ op: "putThing", thing: { type: "person", key: null, name: "Kim Example", data: { relation: "me", aliases: ["Kim Example"] } } as any }]);
    await saveSession(db, { session_id: "s1", aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: "u1", account_id: { iban: "XX00 1111" }, currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "Northbank", "Northbank");
    await saveSession(db, { session_id: "s2", aspsp: { name: "Revolut", country: "SE" }, accounts: [{ uid: "u2", account_id: { iban: "XX00 2222" }, currency: "EUR" }] }, null);
    await setAccountTargets(db, "u2", "Revolut", null);
    const to = (id: string, name: string, iban: string) => tx({ entry_reference: id, booking_date: "2026-11-25", creditor: { name }, creditor_account: { iban } });
    const eb = { balances: async () => [], transactions: async (uid: string) => (uid === "u1" ? [to("a", "Kim Example", "XX002222"), to("b", "Kim Example", "XX00 9876"), to("c", "Someone Else", "XX005555")] : []) } as unknown as EbClient;
    const rows: any[] = [];
    await syncBanks({ store: storeOf(db), eb, importRows: async (r: any[]) => (rows.push(...r), {}), saveBalances: async () => [], today: "2026-11-30" });
    expect(rows.map((r) => r.otherAccount)).toEqual(["Revolut", "…9876", undefined]);
    expect(JSON.stringify(rows)).not.toMatch(/XX00/);
  });

  it("saves a balance from today as yesterday's end, less the rows booked today", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: "u1", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "Northbank", "Northbank"); // rows are imported once you switch them on
    const eb = {
      balances: async () => [{ balance_type: "ITBD", balance_amount: { amount: "80", currency: "EUR" } }],
      transactions: async () => [tx({ entry_reference: "t1", booking_date: "2026-11-30", transaction_amount: { amount: "20", currency: "EUR" } })],
    } as unknown as EbClient;
    const balances: any[] = [];
    await syncBanks({ store: storeOf(db), eb, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "Northbank", date: "2026-11-29", balance: 100, currency: "EUR" }]);
    // A closing balance with its own date is kept as it is.
    const eb2 = { ...eb, balances: async () => [{ balance_type: "CLBD", reference_date: "2026-11-28", balance_amount: { amount: "90", currency: "EUR" } }] } as unknown as EbClient;
    balances.length = 0;
    await syncBanks({ store: storeOf(db), eb: eb2, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "Northbank", date: "2026-11-28", balance: 90, currency: "EUR" }]);
    // Yesterday's too: today's rows were never in it.
    const eb3 = { ...eb, balances: async () => [{ balance_type: "CLBD", reference_date: "2026-11-29", balance_amount: { amount: "90", currency: "EUR" } }] } as unknown as EbClient;
    balances.length = 0;
    await syncBanks({ store: storeOf(db), eb: eb3, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "Northbank", date: "2026-11-29", balance: 90, currency: "EUR" }]);
  });

  it("leaves pending payments out of the balance, since their rows only come once booked", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "Revolut", country: "SE" }, accounts: [{ uid: "u1", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "Northbank", "Northbank");
    // The bank already took off today's 9.99 card payment that is still pending, and 20 spent today is booked.
    const eb = {
      balances: async () => [{ balance_type: "ITAV", balance_amount: { amount: "70.01", currency: "EUR" } }],
      transactions: async () => [
        tx({ entry_reference: "t1", booking_date: "2026-11-30", transaction_amount: { amount: "20", currency: "EUR" } }),
        tx({ entry_reference: "p1", status: "PDNG", booking_date: "2026-11-30", credit_debit_indicator: "DBIT", transaction_amount: { amount: "9.99", currency: "EUR" } }),
        // Pending since yesterday: its row will be dated yesterday, so it stays in yesterday's balance.
        tx({ entry_reference: "p0", status: "PDNG", booking_date: "2026-11-29", credit_debit_indicator: "DBIT", transaction_amount: { amount: "5", currency: "EUR" } }),
      ],
    } as unknown as EbClient;
    const balances: any[] = [];
    await syncBanks({ store: storeOf(db), eb, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "Northbank", date: "2026-11-29", balance: 100, currency: "EUR" }]);
  });

  it("brings a pocket in as that pocket: top-ups are your spending, its card spending isn't", async () => {
    const db = await testDb();
    // The CSV already had the pocket's 22 Nov payment, and a same-amount Main payment a day later.
    await storeOf(db).import([
      csv("revolut|Kitty|hall", "Revolut", "2026-11-22", "Sports Hall", -20.00, { share: 0, notes: "Revolut Kitty · Paid from the club's kitty" }),
      csv("revolut|Current|hall", "Revolut", "2026-11-23", "Sports Hall", -20.00),
    ]);
    // The pocket is part of what you told tally about your Revolut account.
    const revolut = (await storeOf(db).store.load()).things.find((t) => t.type === "account" && t.name === "Revolut")!;
    await storeOf(db).store.apply([{ op: "setThing", id: revolut.id, set: { data: { ...revolut.data, pockets: ["Kitty"] } } }]);
    await saveSession(db, { session_id: "s1", aspsp: { name: "Revolut", country: "SE" }, accounts: [{ uid: "p1", currency: "EUR" }] }, null);
    await expect(setAccountTargets(db, "p1", "Club kitty", null)).rejects.toThrow(/Revolut · Kitty/);
    await setAccountTargets(db, "p1", "Revolut · Kitty", null);
    const calls: string[] = [];
    const eb = {
      balances: async () => [],
      transactions: async (uid: string, from: string) => {
        calls.push(`${uid}:${from}`);
        return [
          tx({ entry_reference: "a", booking_date: "2026-11-22", creditor: { name: "Sports Hall Booking" }, transaction_amount: { amount: "20.00", currency: "EUR" } }),
          tx({ entry_reference: "b", booking_date: "2026-11-23", creditor: { name: "Trophy Shop" }, transaction_amount: { amount: "12.40", currency: "EUR" } }),
          tx({ entry_reference: "c", booking_date: "2026-11-24", credit_debit_indicator: "CRDT", creditor: null, debtor: null, remittance_information: ["Top-up from Main"], transaction_amount: { amount: "130.00", currency: "EUR" } }),
        ];
      },
    } as unknown as EbClient;
    const imported: any[] = [];
    await syncBanks({ store: storeOf(db), eb, importRows: async (r: any[]) => (imported.push(...r), {}), saveBalances: async () => [], today: "2026-11-30" });
    expect(calls).toEqual(["p1:2026-11-22"]); // from the last pocket row, not the last Main row
    expect(imported.map((r) => [r.account, r.name, r.notes])).toEqual([
      ["Revolut", "Trophy Shop", "Revolut Kitty"],
      ["Revolut", "Top-up from Main", "Revolut Kitty"],
    ]);
    const profile = knowFor({ kitty: { account: "Revolut", pocket: "Kitty" } });
    expect(classify(imported[0], profile)).toMatchObject({ kind: "Spend", share: 0 });
    expect(classify(imported[1], profile)).toMatchObject({ kind: "Spend", category: "Club", amount: -130.00 });
  });

  it("marks a connection expired when the bank says no", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: "u1" }] }, null);
    const { EbError } = await import("../src/core/bank/enable-banking");
    const eb = { balances: async () => { throw new EbError("expired", 401); }, transactions: async () => [] } as unknown as EbClient;
    const r = await syncBanks({ store: storeOf(db), eb, importRows: async () => ({}), saveBalances: async () => [] });
    expect(r.connections[0]).toMatchObject({ ok: false });
    expect((await listConnections(db))[0].status).toBe("expired");
  });

  it("connecting a bank again takes the place of a connection whose consent ended; an unlinked one is gone", async () => {
    const db = await testDb();
    const connect = (n: number) => saveSession(db, { session_id: `s${n}`, aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: `u${n}`, account_id: { iban: "XX001" }, name: "Current", currency: "EUR" }] }, null);
    await connect(1);
    await setAccountTargets(db, "u1", "Northbank", "Northbank");
    const { EbError } = await import("../src/core/bank/enable-banking");
    const eb = { balances: async () => { throw new EbError("expired", 401); }, transactions: async () => [] } as unknown as EbClient;
    await syncBanks({ store: storeOf(db), eb, importRows: async () => ({}), saveBalances: async () => [] });
    const notices = async () => (await listAlerts(db)).map((a) => a.kind);
    await saveFound(db, ["job_failed"], checkConnections(await listConnections(db), new Date("2026-11-30T04:00:00Z")));
    expect(await notices()).toEqual(["job_failed"]);
    await connect(2);
    expect(await notices()).toEqual([]);
    const [now, ...more] = await listConnections(db);
    expect(more).toEqual([]);
    expect(now).toMatchObject({ status: "active", accounts: [{ uid: "u2", ledgerAccount: "Northbank" }] });
    await removeConnection(db, null, now!.id);
    expect(await listConnections(db)).toEqual([]);
  });

  it("saves no balance made of several bank accounts while one of them fails", async () => {
    const db = await testDb();
    const accounts = [{ uid: "d1", currency: "EUR" }, { uid: "d2", currency: "EUR" }];
    await saveSession(db, { session_id: "s", aspsp: { name: "Harbour Bank", country: "SE" }, accounts }, null);
    await saveSession(db, { session_id: "n", aspsp: { name: "Northbank", country: "SE" }, accounts: [{ uid: "u1", currency: "EUR" }] }, null);
    const { EbError } = await import("../src/core/bank/enable-banking");
    const sync = async (down: number | null) => {
      const saved: any[] = [];
      const eb = {
        balances: async (uid: string) => {
          if (down && uid === "d2") throw new EbError("no", down);
          return [{ balance_type: "CLBD", balance_amount: { amount: "100", currency: "EUR" } }];
        },
        transactions: async () => [],
      } as unknown as EbClient;
      await syncBanks({ store: storeOf(db), eb, importRows: async () => ({}), saveBalances: async (b: any[]) => (saved.push(...b), b), today: "2026-11-30" });
      return saved.map((b) => [b.account, b.balance]);
    };
    expect(await sync(null)).toEqual([["Harbour", 200], ["Northbank", 100]]);
    expect(await sync(500)).toEqual([["Northbank", 100]]);
    expect(await sync(401)).toEqual([["Northbank", 100]]);
    expect(await sync(null)).toEqual([["Northbank", 100]]); // its consent ended: still not the whole
  });
});

describe("a bank with many pages of lines", () => {
  const client = (pages: number) => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    let n = 0;
    const f = (async () => Response.json({ transactions: [{ entry_reference: `r${++n}` }], continuation_key: n < pages ? `k${n}` : null })) as unknown as typeof fetch;
    return ebClient({ EB_APP_ID: "a", EB_PRIVATE_KEY: privateKey }, f);
  };
  it("reads all of them, or fails: a line left out would never be asked for again", async () => {
    expect(await client(60).transactions("u", "2026-01-01")).toHaveLength(60);
    await expect(client(Infinity).transactions("u", "2026-01-01")).rejects.toThrow(/more pages/);
  });
});
