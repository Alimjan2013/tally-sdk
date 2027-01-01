/** A sync that changes a month by a lot says so, and by which payments; an ordinary sync says nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { describe as describeAlert } from "../src/core/alerts";
import { findJumps, jumpAlerts, jumpSettled } from "../src/core/jumps";
import { PIPELINE } from "../src/core/pipeline";
import type { Core } from "../src/core/project";
import type { ImportRow } from "../src/core/steps/import";
import { judge } from "../src/core/view";
import { listAlerts, setAlertStatus } from "../src/sqlite/alerts";
import { OWNER, testApp } from "./helpers/app";

const US = "Matti Meikalainen & Liisa Laine";
type Line = [id: string, account: string, date: string, name: string, amount: number];
const lines = (list: Line[]): ImportRow[] => list.map(([importId, account, date, name, amount]) => ({ importId, account, date, name, amount, currency: "EUR", fee: 0, bankType: "", notes: "" }));

/** A month of 1,000 spent and 2,000 earned, and what comes after it. */
async function books(...more: Line[]) {
  const store = memoryStore();
  const tally = createTally({ store, today: () => "2026-12-01" });
  await tally.tell({
    accounts: [{ name: "Main" }, { name: "Joint", joint: true, share: 0.5 }, { name: "Nest Egg", source: "deposits" }],
    rules: [
      { id: "joint-in", when: { joint: true, direction: "in" }, then: { kind: "Move" } },
      { id: "to-from-joint", when: { joint: false, mentionsAll: ["me", "partner"] }, then: { kind: "Move" } },
      { id: "saved", when: { name: "nest egg" }, then: { kind: "Move", to: "Nest Egg" } },
      { id: "pay", when: { name: "employer" }, then: { kind: "Earn", category: "Salary" } },
      { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Things" } },
      { id: "refund", when: { name: "refund" }, then: { kind: "Spend", category: "Things" } },
      { id: "in", when: { direction: "in" }, then: { kind: "Spend", review: true } },
    ],
  });
  await tally.people.create({ name: "Matti", relation: "me", aliases: ["Matti Meikalainen"] });
  await tally.people.create({ name: "Liisa", relation: "partner", aliases: ["Liisa Laine"] });
  await tally.import(lines([["rent", "Main", "2026-11-02", "Landlord", -700], ["food", "Main", "2026-11-10", "Greengrocer", -300], ["pay", "Main", "2026-11-15", "Employer", 2000], ...more]));
  await tally.run();
  const id = async (name: string) => (await tally.rows.list()).find((r) => r.name === name)!.id;
  /** What the books looked like before `change`, and the jumps it made. */
  const jumps = async (change: () => Promise<unknown>) => {
    const before = await store.load();
    await change();
    return findJumps(before, await store.load());
  };
  const arrive = (...list: Line[]) => jumps(() => tally.import(lines(list)).then(() => tally.run()));
  const says = (who: "rule" | "transfer" | "you", of: string, fields: Record<string, unknown>) => store.apply(Object.entries(fields).map(([field, value]) => judge({ id: of, field, value, by: who })));
  return { tally, store, id, jumps, arrive, says };
}

describe("what is worth telling", () => {
  it("money sent to the joint account and straight back, read as a shared purchase paid back", async () => {
    const { jumps, tally, id, says } = await books();
    // However the rules read these lines today: here they are read the wrong way.
    const [jump, ...rest] = await jumps(async () => {
      await tally.import(lines([["a", "Main", "2026-11-30", `To ${US}`, -1200], ["b", "Joint", "2026-11-30", "From Matti Meikalainen", 1200], ["c", "Joint", "2026-11-30", "To Matti Meikalainen", -1200], ["d", "Main", "2026-11-30", `From ${US}`, 1200]]));
      await says("transfer", await id("To Matti Meikalainen"), { kind: "Spend", share: 0.5 });
      await says("transfer", await id(`From ${US}`), { kind: "Spend", share: 1, needs_review: false });
    });
    expect(rest).toEqual([]);
    expect(jump).toMatchObject({ month: "2026-11", jumps: [{ total: "spent", was: 1000, now: 400, more: 0, rows: [{ name: `From ${US}`, was: null, now: -1200 }, { name: "To Matti Meikalainen", was: null, now: 600 }] }] });
  });

  it("a payment tally knew that counts differently now, in every total it touches", async () => {
    const { jumps, id, says } = await books();
    const rent = await id("Landlord");
    const [jump] = await jumps(() => says("transfer", rent, { kind: "Move", to: "Nest Egg" }));
    expect(jump!.jumps).toEqual([
      { total: "spent", was: 1000, now: 300, more: 0, rows: [{ id: rent, date: "2026-11-02", name: "Landlord", was: 700, now: 0 }] },
      { total: "saved", was: 0, now: 700, more: 0, rows: [{ id: rent, date: "2026-11-02", name: "Landlord", was: 0, now: 700 }] },
    ]);
    const [alert] = jumpAlerts([jump!], "2026-12-01T04:00:00Z");
    expect(describeAlert(alert!)).toEqual({
      title: "Nov 2026's spending went from €1,000.00 to €300.00",
      text: "A sync changed how these count: Landlord, 2 Nov (€700.00 → €0.00). Nov 2026's savings (€0.00 to €700.00): Landlord, 2 Nov (€0.00 → €700.00). If that is right, press Seen it.",
    });
  });

  it("also when new payments of the same size hide it in the total", async () => {
    const { jumps, tally, id, says } = await books();
    const found = await jumps(async () => {
      await says("transfer", await id("Landlord"), { kind: "Move", to: null });
      await tally.import(lines([["sofa", "Main", "2026-11-29", "Sofa shop", -700]]));
      await tally.run();
    });
    expect(found[0]!.jumps).toMatchObject([{ total: "spent", was: 1000, now: 1000, rows: [{ name: "Landlord", was: 700, now: 0 }, { name: "Sofa shop", was: null, now: 700 }] }]);
  });

  it("many small ones that add up: the largest are named, the rest counted", async () => {
    const small = Array.from({ length: 8 }, (_, i): Line => [`s${i}`, "Main", "2026-11-20", `Kiosk ${"abcdefgh"[i]}`, -50]);
    const { jumps, tally, says } = await books(...small);
    const [jump] = await jumps(async () => {
      for (const r of await tally.rows.list()) if (r.name.startsWith("Kiosk")) await says("rule", r.id, { kind: "Move", to: null });
    });
    expect(jump!.jumps[0]).toMatchObject({ was: 1400, now: 1000, more: 3 });
    expect(jump!.jumps[0]!.rows).toHaveLength(5);
  });
});

describe("what is not", () => {
  it("new payments, however large or late: what a sync is for", async () => {
    const { arrive } = await books();
    expect(await arrive(["sofa", "Main", "2026-11-12", "Sofa shop", -900], ["bonus", "Main", "2026-11-30", "Employer", 3000], ["egg", "Main", "2026-11-30", "To Nest Egg", -800])).toEqual([]);
  });

  it("a small refund, or the same one against a large month", async () => {
    const lamp: Line = ["lamp", "Main", "2026-10-10", "Refund Lamp shop", -300];
    expect(await (await books(lamp)).arrive(["r", "Main", "2026-11-20", "Refund Lamp shop", 190])).toEqual([]);
    const large = await books(lamp, ["car", "Main", "2026-11-05", "Car repair", -3000]);
    expect(await large.arrive(["r", "Main", "2026-11-20", "Refund Lamp shop", 300])).toEqual([]);
    expect(await (await books(lamp)).arrive(["r", "Main", "2026-11-20", "Refund Lamp shop", 300])).toHaveLength(1);
  });

  it("the joint account paying you back for a shared purchase: half of it is the change, not all", async () => {
    const pays = async (amount: number) => {
      const { jumps, tally, id, says } = await books();
      return jumps(async () => {
        await tally.import(lines([["c", "Joint", "2026-11-20", "To Matti Meikalainen", -amount], ["d", "Main", "2026-11-21", `From ${US}`, amount]]));
        await says("rule", await id("To Matti Meikalainen"), { kind: "Spend", share: 0.5 });
        await says("rule", await id(`From ${US}`), { kind: "Spend", share: 1, needs_review: false });
      });
    };
    expect(await pays(300)).toEqual([]);
    expect(await pays(500)).toHaveLength(1);
  });

  it("money in that waited for an answer, filed for the first time", async () => {
    const { jumps, id, says } = await books(["x", "Main", "2026-11-20", "Somebody", 900]);
    const row = await id("Somebody");
    expect(await jumps(() => says("rule", row, { kind: "Earn", needs_review: false }))).toEqual([]);
  });

  it("what you changed yourself meanwhile, and a sync that changed nothing", async () => {
    const { jumps, id, says, arrive } = await books();
    const rent = await id("Landlord");
    expect(await jumps(() => says("you", rent, { kind: "Move", to: null }))).toEqual([]);
    expect(await arrive()).toEqual([]);
  });
});

it("a month's totals here are the report's", async () => {
  const { tally, store } = await books(["egg", "Main", "2026-11-28", "To Nest Egg", -250], ["j", "Joint", "2026-11-29", "Chair shop", -99.99], ["r", "Main", "2026-11-29", "Refund", 10.05]);
  const empty: Core = { ...(await store.load()), facts: [], judgments: [] };
  // From all of it to nothing: everything is a surprise, so each total shows.
  const [all] = findJumps(await store.load(), empty);
  const m = (await tally.report("2026-11"))!;
  expect(Object.fromEntries(all!.jumps.map((j) => [j.total, j.was]))).toEqual({ spent: m.spending, income: m.income, saved: m.saved });
});

it("is over when the payments count differently again, or you said what they are", async () => {
  const { jumps, store, id, says } = await books();
  const rent = await id("Landlord");
  const [d] = await jumps(() => says("transfer", rent, { kind: "Move", to: null }));
  const alert = { detail: { ...d! }, firstSeen: new Date().toISOString() };
  expect(jumpSettled(await store.load(), alert)).toBe(false);
  await new Promise((r) => setTimeout(r, 5));
  await says("you", rent, { kind: "Move" });
  expect(jumpSettled(await store.load(), alert)).toBe(true);
  const again = await books();
  const r = await again.id("Landlord");
  const [e] = await again.jumps(() => again.says("transfer", r, { kind: "Move", to: null }));
  await again.says("transfer", r, { kind: "Spend" });
  expect(jumpSettled(await again.store.load(), { detail: { ...e! }, firstSeen: new Date().toISOString() })).toBe(true);
});

describe("in a running ledger", () => {
  beforeEach(() => void (vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})));
  afterEach(() => void vi.restoreAllMocks());
  const post = { method: "POST", headers: { authorization: "Bearer t" } };

  it("the set-time job and a sync by hand both tell, once; Seen it stays; putting it right ends it", async () => {
    let clock = new Date("2026-12-01T12:00:00Z");
    const app = await testApp({ now: () => clock, fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch });
    await app.request("/api/me", { headers: post.headers });
    const store = app.store();
    const db = app.db("ledger", OWNER);
    const jumped = async () => (await listAlerts(db)).filter((a) => a.kind === "total_jumped");
    await store.rules.save({ merchant: "our other bank", kind: "Spend", category: "Shopping", share: null });
    await store.import(lines([["o", "Everyday", "2026-11-20", "Our Other Bank", -900]]));
    await store.step("rules");
    const [row] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(row).toMatchObject({ kind: "Spend", amountHome: -900 });
    const wake = async () => {
      clock = new Date(app.alarms.get(`ledger ${OWNER}`)!);
      await app.unit("ledger", OWNER).wake();
    };
    await wake();
    expect(await jumped()).toEqual([]);

    // A step that gets it wrong: it takes the payment for a move.
    const real = PIPELINE.transfers;
    const wrong = (to: object) => vi.spyOn(PIPELINE, "transfers").mockImplementation((l, ctx) => {
      const out = real(l, ctx);
      return { ...out, changes: [...out.changes, Object.entries(to).map(([field, value]) => judge({ id: row!.id, field, value, by: "transfer" }))] };
    });
    wrong({ kind: "Move", to: null });
    for (let i = 0; i < 4 && !(await jumped()).length; i++) await wake();
    vi.mocked(PIPELINE.transfers).mockRestore();
    const [alert, ...more] = await jumped();
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ subject: "2026-11", times: 1, title: "Nov 2026's spending went from €900.00 to €0.00" });
    for (let i = 0; i < 3; i++) await wake();
    expect(await jumped()).toMatchObject([{ id: alert!.id, times: 1 }]);

    // Seen, and then another sync by hand changes the month again: that is a new notice.
    await setAlertStatus(db, alert!.id, "dismissed");
    await app.request("/api/engine/run", post);
    expect(await jumped()).toEqual([]);
    wrong({ kind: "Spend" });
    expect((await app.request("/api/engine/run", post)).status).toBe(200);
    vi.mocked(PIPELINE.transfers).mockRestore();
    expect(await jumped()).toMatchObject([{ title: "Nov 2026's spending went from €0.00 to €900.00" }]);

    await app.request(`/api/transactions/${row!.id}`, { method: "PATCH", headers: { ...post.headers, "content-type": "application/json" }, body: JSON.stringify({ category: "Groceries" }) });
    await app.request("/api/checks/run", post);
    expect(await jumped()).toEqual([]);
  });
});
