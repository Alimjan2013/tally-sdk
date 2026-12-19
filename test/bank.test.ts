import { describe, expect, it } from "vitest";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { ebJwt, pickBalance, toRawRow, type EbClient, type EbTransaction } from "../src/core/bank/enable-banking";
import { DEMO_ACCOUNTS as DEFAULT_ACCOUNTS } from "../src/core/demo";
import { defaultsFor, listConnections, readState, saveSession, setAccountTargets, signState, syncBanks } from "../src/core/bank/sync";
import { withoutCsvDuplicates } from "../src/core/dedupe";
import { classify } from "./helpers/classify";
import { load, write } from "../src/core/db/core";
import { neonStore } from "../src/core/db/neon-store";
import type { LedgerRow } from "../src/core/types";
import { knowFor } from "./helpers/know";
import { testDb } from "./helpers/pglite";

/** A row a CSV import already brought in. */
const csv = (importId: string, account: string, date: string, name: string, amount: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: account as LedgerRow["account"], date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", kind: "Spend", category: "Groceries & Food", share: 1, needsReview: false, ...extra,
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
  creditor: { name: "K-Market  Kamppi" },
  ...over,
});

describe("bank rows", () => {
  it("signs amounts, names the other side, skips pending", async () => {
    expect(await toRawRow(tx({}), "S-Pankki")).toMatchObject({ importId: "eb|S-Pankki|r1", date: "2026-11-20", amount: -12.5, name: "K-Market Kamppi", bankType: "OUT" });
    expect(await toRawRow(tx({ credit_debit_indicator: "CRDT", debtor: { name: "Employer Oy" }, creditor: null }), "S-Pankki")).toMatchObject({ amount: 12.5, name: "Employer Oy" });
    expect(await toRawRow(tx({ status: "PDNG" }), "S-Pankki")).toBeNull();
    // The bank's own fee line (Wise names itself as the creditor) keeps its type from the reference.
    expect(await toRawRow(tx({ creditor: { name: "Wise" }, remittance_information: ["FEE-TRANSFER-2541384759 Wise Charges for: TRANSFER-2541384759"] }), "Wise")).toMatchObject({ name: "Wise", bankType: "FEE" });
    expect(await toRawRow(tx({ transaction_amount: { amount: "0.00", currency: "EUR" } }), "Revolut")).toBeNull();
    const a = await toRawRow(tx({ entry_reference: null, creditor: null, remittance_information: ["Rent December"] }), "S-Pankki");
    expect(a!.name).toBe("Rent December");
    expect(a!.importId).toMatch(/^eb\|S-Pankki\|.{16}$/);
  });

  it("prefers the booked balance", () => {
    expect(pickBalance([{ balance_type: "CLAV", balance_amount: { amount: "900", currency: "EUR" } }, { balance_type: "CLBD", balance_amount: { amount: "400", currency: "EUR" } }])).toMatchObject({ amount: 400 });
    expect(pickBalance([])).toBeNull();
  });

  it("drops rows a statement import already has", () => {
    const r = (date: string, amount: number) => ({ date, amount }) as any;
    expect(withoutCsvDuplicates([r("2026-11-20", -5), r("2026-11-20", -5), r("2026-11-21", 9)], [r("2026-11-20", -5)])).toEqual([r("2026-11-20", -5), r("2026-11-21", 9)]);
    // The statement shows the purchase day, the bank the booking day.
    expect(withoutCsvDuplicates([r("2026-11-20", -22)], [r("2026-11-19", -22)])).toEqual([]);
    expect(withoutCsvDuplicates([r("2026-11-25", -22)], [r("2026-11-19", -22)])).toEqual([r("2026-11-25", -22)]);
  });

  it("drops Wise rows the Wise statement already has, by Wise's reference", () => {
    const eb = (importId: string, amount: number) => ({ importId, date: "2026-11-22", amount }) as any;
    const csv = [
      { importId: "wise|EUR|BALANCE-6534897086|DEBIT", date: "2026-11-22", amount: -500 },
      { importId: "wise|CNY|TRANSFER-2510528534|DEBIT", date: "2026-11-22", amount: -3641.72 },
    ];
    // The API shows the conversion net of its fee, and the CNY credit side, and splits the payout from its fee.
    const fresh = withoutCsvDuplicates(
      [eb("eb|Wise|85578770.BALANCE-6534897086", -497.66), eb("eb|Wise|127459812.BALANCE-6534897086", 3641.72), eb("eb|Wise|127459812.TRANSFER-2510528534", -3620.95), eb("eb|Wise|127459812.FEE-TRANSFER-2510528534", -20.77), eb("eb|Wise|85578770.CARD-1", -9)],
      csv,
    );
    expect(fresh.map((r) => r.importId)).toEqual(["eb|Wise|85578770.CARD-1"]);
  });

  it("a statement uploaded after the bank sync leaves out what the sync brought (by reference, else amount and day)", async () => {
    const db = await testDb();
    const store = neonStore(db);
    const eb = (id: string, amount: number, currency = "CNY") => ({ importId: `eb|Wise|127459812.${id}`, account: "Wise", date: "2026-12-06", name: "x", amount, currency, amountHome: null, fee: 0, bankType: "OUT" }) as any;
    await store.import([eb("TRANSFER-2541384759", -2132.92), eb("FEE-TRANSFER-2541384759", -20.77)]);
    const csvRow = (importId: string, amount: number, date = "2026-12-06") => ({ importId, account: "Wise", date, name: "Sent money to Robin", amount, currency: "CNY", amountHome: null, fee: 20.77, bankType: "TRANSFER" }) as any;
    const rows = [csvRow("wise|CNY|TRANSFER-2541384759|DEBIT", -2153.69), csvRow("wise|CNY|TRANSFER-9|DEBIT", -10, "2026-12-20")];
    expect([...(await store.rows.alreadyHave(rows))]).toEqual(["wise|CNY|TRANSFER-2541384759|DEBIT"]);
    expect(await store.import(rows)).toMatchObject({ created: 1, skipped: 1 });
  });

  it("a Revolut line exported again with its text changed is the same line", async () => {
    const db = await testDb();
    const store = neonStore(db);
    const row = (desc: string, started = "2026-08-15 15:51:02") => ({ importId: `revolut|Revolut Joint|Current|${started}|-18.58|${desc}`, account: "Revolut Joint", date: "2026-08-16", name: desc, amount: -18.58, currency: "EUR", amountHome: -18.58, fee: 0, bankType: "Card Payment" }) as any;
    await store.import([row("Vfi Lida Oy Sun Market La")]);
    const again = [row("Lida Oy Sun Market La"), row("Lida Oy Sun Market La", "2026-08-15 18:00:00")];
    expect([...(await store.rows.alreadyHave(again))]).toEqual([again[0].importId]);
    expect(await store.import(again)).toMatchObject({ created: 1, skipped: 1 });
  });

  it("knows where accounts go by default", () => {
    expect(defaultsFor("S-Pankki", "EUR", DEFAULT_ACCOUNTS)).toEqual({ ledger: null, balance: "S-Pankki" });
    expect(defaultsFor("Danske Bank", "EUR", DEFAULT_ACCOUNTS)).toEqual({ ledger: null, balance: "Danske" });
    expect(defaultsFor("Wise", "EUR", DEFAULT_ACCOUNTS)).toEqual({ ledger: null, balance: "Wise" });
    expect(defaultsFor("Wise", "GBP", DEFAULT_ACCOUNTS)).toEqual({ ledger: null, balance: null });
    expect(defaultsFor("Wise", "EUR", [])).toEqual({ ledger: null, balance: null });
  });
});

describe("state", () => {
  it("round-trips, refuses tampering and old links", async () => {
    const s = await signState("secret", { aspsp: "S-Pankki", country: "FI" }, 1000);
    expect(await readState("secret", s, 2000)).toEqual({ aspsp: "S-Pankki", country: "FI", user: null });
    expect(await readState("other", s, 2000)).toBeNull();
    expect(await readState("secret", s, 1000 + 3600_001)).toBeNull();
    expect(await readState("secret", "x.y", 2000)).toBeNull();
  });
});

describe("syncBanks", () => {
  it("imports new S-Pankki rows once, skips ones a CSV already had, sums Danske balances", async () => {
    const db = await testDb();
    await neonStore(db).import([csv("spankki|2026-11-20|-12.50|K-Market", "S-Pankki", "2026-11-20", "K-Market", -12.5)]);
    await saveSession(db, { session_id: "s1", aspsp: { name: "S-Pankki", country: "FI" }, accounts: [{ uid: "u1", account_id: { iban: "FI001" }, name: "Käyttötili", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "S-Pankki", "S-Pankki"); // rows are imported once you switch them on
    await saveSession(db, { session_id: "s2", aspsp: { name: "Danske Bank", country: "FI" }, accounts: [{ uid: "d1", currency: "EUR" }, { uid: "d2", currency: "EUR" }] }, null);
    const calls: string[] = [];
    const eb = {
      balances: async (uid: string) => [{ balance_type: "CLBD", balance_amount: { amount: uid === "u1" ? "100" : uid === "d1" ? "1000.10" : "200.20", currency: "EUR" } }],
      transactions: async (uid: string, from: string) => {
        calls.push(`${uid}:${from}`);
        return [tx({}), tx({ entry_reference: "r2", booking_date: "2026-11-25", creditor: { name: "Alko" } })];
      },
    } as unknown as EbClient;
    const imported: any[] = [];
    const balances: any[] = [];
    const deps = { db, eb, importRows: async (r: any[]) => (imported.push(...r), { created: r.length }), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" };
    const r = await syncBanks(deps);
    expect(calls).toEqual(["u1:2026-11-20"]); // starts where the CSV rows end; Danske rows aren't imported
    expect(imported.map((x) => x.name)).toEqual(["Alko"]);
    expect(r.connections[0].accounts[0]).toMatchObject({ fetched: 2, new: 1, alreadyFromCsv: 1, balance: 100 });
    expect(balances).toEqual([
      { account: "S-Pankki", date: "2026-11-29", balance: 100, currency: "EUR" },
      { account: "Danske", date: "2026-11-29", balance: 1200.3, currency: "EUR" },
    ]);
    const [c] = await listConnections(db);
    expect(c.accounts[0]).toMatchObject({ syncedFrom: "2026-11-20", syncedUntil: "2026-11-30", ledgerAccount: "S-Pankki" });
    // Next sync goes back five days from the last one.
    await syncBanks(deps);
    expect(calls.at(-1)).toBe("u1:2026-11-25");
  });

  it("saves a balance from today as yesterday's end, less the rows booked today", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "S-Pankki", country: "FI" }, accounts: [{ uid: "u1", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "S-Pankki", "S-Pankki"); // rows are imported once you switch them on
    const eb = {
      balances: async () => [{ balance_type: "ITBD", balance_amount: { amount: "80", currency: "EUR" } }],
      transactions: async () => [tx({ entry_reference: "t1", booking_date: "2026-11-30", transaction_amount: { amount: "20", currency: "EUR" } })],
    } as unknown as EbClient;
    const balances: any[] = [];
    await syncBanks({ db, eb, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "S-Pankki", date: "2026-11-29", balance: 100, currency: "EUR" }]);
    // A closing balance with its own date is kept as it is.
    const eb2 = { ...eb, balances: async () => [{ balance_type: "CLBD", reference_date: "2026-11-28", balance_amount: { amount: "90", currency: "EUR" } }] } as unknown as EbClient;
    balances.length = 0;
    await syncBanks({ db, eb: eb2, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "S-Pankki", date: "2026-11-28", balance: 90, currency: "EUR" }]);
  });

  it("leaves pending payments out of the balance, since their rows only come once booked", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "Revolut", country: "FI" }, accounts: [{ uid: "u1", currency: "EUR" }] }, null);
    await setAccountTargets(db, "u1", "S-Pankki", "S-Pankki");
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
    await syncBanks({ db, eb, importRows: async () => ({}), saveBalances: async (b: any[]) => (balances.push(...b), b), today: "2026-11-30" });
    expect(balances).toEqual([{ account: "S-Pankki", date: "2026-11-29", balance: 100, currency: "EUR" }]);
  });

  it("brings a pocket in as that pocket: top-ups are your spending, its card spending isn't", async () => {
    const db = await testDb();
    // The CSV already had the pocket's 22 Nov payment, and a same-amount Main payment a day later.
    await neonStore(db).import([
      csv("revolut|Savings|claude", "Revolut", "2026-11-22", "Claude", -22.59, { share: 0, notes: "Revolut Savings · Paid from a family member's pocket" }),
      csv("revolut|Current|claude", "Revolut", "2026-11-23", "Claude", -22.59),
    ]);
    // The pocket is part of what you told tally about your Revolut account.
    const revolut = (await load(db)).things.find((t) => t.type === "account" && t.name === "Revolut")!;
    await write(db, [{ op: "setThing", id: revolut.id, set: { data: { ...revolut.data, pockets: ["Savings"] } } }]);
    await saveSession(db, { session_id: "s1", aspsp: { name: "Revolut", country: "FI" }, accounts: [{ uid: "p1", currency: "EUR" }] }, null);
    await expect(setAccountTargets(db, "p1", "Family pocket", null)).rejects.toThrow(/Revolut · Savings/);
    await setAccountTargets(db, "p1", "Revolut · Savings", null);
    const calls: string[] = [];
    const eb = {
      balances: async () => [],
      transactions: async (uid: string, from: string) => {
        calls.push(`${uid}:${from}`);
        return [
          tx({ entry_reference: "a", booking_date: "2026-11-22", creditor: { name: "Anthropic* Claude Sub" }, transaction_amount: { amount: "22.59", currency: "EUR" } }),
          tx({ entry_reference: "b", booking_date: "2026-11-23", creditor: { name: "Google Cloud" }, transaction_amount: { amount: "10.71", currency: "EUR" } }),
          tx({ entry_reference: "c", booking_date: "2026-11-24", credit_debit_indicator: "CRDT", creditor: null, debtor: null, remittance_information: ["From Flexible Cash Funds"], transaction_amount: { amount: "132.56", currency: "EUR" } }),
        ];
      },
    } as unknown as EbClient;
    const imported: any[] = [];
    await syncBanks({ db, eb, importRows: async (r: any[]) => (imported.push(...r), {}), saveBalances: async () => [], today: "2026-11-30" });
    expect(calls).toEqual(["p1:2026-11-22"]); // from the last pocket row, not the last Main row
    expect(imported.map((r) => [r.account, r.name, r.notes])).toEqual([
      ["Revolut", "Google Cloud", "Revolut Savings"],
      ["Revolut", "From Flexible Cash Funds", "Revolut Savings"],
    ]);
    const profile = knowFor({ familyPocket: "Savings" });
    expect(classify(imported[0], profile)).toMatchObject({ kind: "Spend", share: 0 });
    expect(classify(imported[1], profile)).toMatchObject({ kind: "Spend", category: "Family abroad", amount: -132.56 });
  });

  it("marks a connection expired when the bank says no", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s1", aspsp: { name: "S-Pankki", country: "FI" }, accounts: [{ uid: "u1" }] }, null);
    const { EbError } = await import("../src/core/bank/enable-banking");
    const eb = { balances: async () => { throw new EbError("expired", 401); }, transactions: async () => [] } as unknown as EbClient;
    const r = await syncBanks({ db, eb, importRows: async () => ({}), saveBalances: async () => [] });
    expect(r.connections[0]).toMatchObject({ ok: false });
    expect((await listConnections(db))[0].status).toBe("expired");
  });
});
