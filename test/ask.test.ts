import { responsesReply } from "./helpers/openai";
import { describe, expect, it } from "vitest";
import { ask, askOffline, findRows, propose, totals, type AskData } from "../src/plugins/ask/ask";
import { summarizeGroup, type Group } from "../src/core/groups";
import type { Txn } from "../src/core/report";
const SENT_HOME_CATEGORY = "Family support";

const txn = (id: string, date: string, amountHome: number, name: string, extra: Partial<Txn> = {}): Txn => ({
  id,
  date,
  name,
  account: "Revolut",
  amountHome,
  kind: "Spend",
  category: "Groceries & Food",
  share: 1,
  needsReview: false,
  notes: "",
  matched: false,
  ...extra,
});

const trip: Group = { id: "g1", name: "Lisbon", date: "2026-12-15", notes: "" };
const rows: Txn[] = [
  txn("a", "2026-10-03", -40, "Alepa"),
  txn("b", "2026-10-05", -100, "Joint groceries", { account: "Revolut Joint", share: 0.5 }),
  txn("c", "2026-10-10", -300, "Wise to mom", { category: SENT_HOME_CATEGORY }),
  txn("d", "2026-11-02", -400, "Norwegian", { category: "Transport & Travel", trip: "g1" }),
  txn("e", "2026-11-20", 300, "MobilePay friend", { kind: "Spend", category: null, trip: "g1" }),
  txn("f", "2026-11-25", 2500, "Palkka", { kind: "Earn", category: "Salary", account: "S-Pankki" }),
  txn("g", "2026-11-26", -500, "To Danske", { kind: "Move", category: null }),
];
const data: AskData = {
  rows,
  groups: [{ ...summarizeGroup(trip, rows.filter((r) => r.trip === "g1")), isTrip: true }],
  categories: ["Groceries & Food", SENT_HOME_CATEGORY, "Transport & Travel", "Salary"],
  today: "2026-11-30",
};

describe("ask tools", () => {
  it("spending is net cost: joint at 50%, paybacks off the trip, transfers never", () => {
    const t = totals(data, { from: "2026-10-01", to: "2026-10-31" }, "spending", "category");
    expect(t.total).toBe(390);
    expect(t.buckets).toEqual([
      { label: "Family support", value: 300 },
      { label: "Groceries & Food", value: 90 },
    ]);
    expect(totals(data, { group: "lisbon" }).total).toBe(100);
    expect(totals(data, { from: "2026-11-01", to: "2026-11-30" }).rows.map((r) => r.id)).toEqual(["e", "d"]);
  });

  it("filters by the Family support name", () => {
    expect(totals(data, { category: "Family support" }).total).toBe(300);
    expect(findRows(data, { category: "family support" }).map((r) => r.id)).toEqual(["c"]);
  });

  it("other measures", () => {
    expect(totals(data, {}, "income").total).toBe(2500);
    // Rows carry their effect on your money: costs negative, income positive.
    expect(totals(data, {}, "income").rows[0].mine).toBe(2500);
    expect(totals(data, { text: "joint" }).rows[0].mine).toBe(-50);
    expect(findRows(data, { text: "mobilepay" })[0].mine).toBe(300);
    expect(totals(data, { text: "danske" }, "money_out").total).toBe(500);
    const pocket: AskData = { ...data, rows: [...rows, txn("p", "2026-11-09", -17.14, "Some API", { share: 0, category: SENT_HOME_CATEGORY })] };
    expect(totals(pocket, { category: "Family support", from: "2026-11-01" }, "money_out").total).toBe(0);
    expect(totals(pocket, { category: "Family support", from: "2026-11-01" }).total).toBe(0);
    expect(totals(data, {}, "spending", "month").buckets.map((b) => b.label)).toEqual(["2026-10", "2026-11"]);
  });

  it("proposals only describe a change, with the old values for undo", () => {
    const p = propose(data, ["a", "b"], { group: "Lisbon", category: "transport & travel" }, "Put them in Lisbon");
    if (typeof p === "string") throw new Error(p);
    expect(p.newGroup).toBeNull();
    expect(p.changes[0]).toMatchObject({ id: "a", patch: { trip: "g1", category: "Transport & Travel" }, before: { trip: null, category: "Groceries & Food" } });
    const n = propose(data, ["a"], { group: "Lapland" }, "");
    expect(typeof n !== "string" && n.newGroup).toBe("Lapland");
    expect(propose(data, ["zzz"], { kind: "Spend" }, "")).toMatch(/no row/);
    expect(propose(data, ["a"], { kind: "Nope" }, "")).toMatch(/kind/);
    expect(rows[0].group).toBeUndefined();
  });

  it("offline demo answer uses a group named in the question", () => {
    const a = askOffline(data, "Lisbon 我最终花了多少?");
    expect(a.total).toBe(100);
  });
});

describe("ask loop", () => {
  const reply = (message: { content?: unknown; tool_calls: any[] }) => responsesReply(message.tool_calls);
  const call = (id: string, name: string, args: unknown) => ({ type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args), status: "completed" });

  it("runs tools, then builds chart and rows from the refs it names", async () => {
    const sent: any[] = [];
    const script = [
      reply({ content: null, tool_calls: [call("1", "totals", { from: "2026-10-01", to: "2026-10-31", by: "category" })] }),
      reply({ content: null, tool_calls: [call("2", "answer", { text: "上个月你花了 €390。", chart: "r1", rows: "r1", proposal: null })] }),
    ];
    const fetchFake = (async (_u: string, init: any) => {
      sent.push(JSON.parse(init.body));
      return script.shift()!;
    }) as unknown as typeof fetch;
    const a = await ask({ apiKey: "k", model: "m", fetch: fetchFake }, data, "上个月花了多少?");
    expect(a.text).toBe("上个月你花了 €390。");
    expect(a.total).toBe(390);
    expect(a.chart?.points).toHaveLength(2);
    expect(a.rows.map((r) => r.id)).toEqual(["c", "b", "a"]);
    expect(sent[0].model).toBe("m");
    // The tool result went back to the model with short row ids, not uuids.
    const toolOut = sent[1].input.find((m: any) => m.type === "function_call_output");
    expect(JSON.parse(toolOut.output).rows[0].id).toMatch(/^t\d+$/);
    // The reasoning item that came with the tool call goes back too (the Responses API insists).
    expect(JSON.stringify(sent[1].input)).toContain("rs_1");
  });

  it("a change request comes back as a proposal, nothing written", async () => {
    const script = [
      reply({ content: null, tool_calls: [call("1", "find_transactions", { text: "alepa" })] }),
      reply({ content: null, tool_calls: [call("2", "propose_change", { ids: ["t1"], group: "Lisbon", summary: "Alepa into Lisbon" })] }),
      reply({ content: null, tool_calls: [call("3", "answer", { text: "Tap Apply.", chart: null, rows: null, proposal: "p2" })] }),
    ];
    const a = await ask({ apiKey: "k", fetch: (async () => script.shift()!) as unknown as typeof fetch }, data, "put Alepa in Lisbon");
    expect(a.proposal?.changes.map((c) => c.id)).toEqual(["a"]);
    expect(a.rows).toEqual([]);
    expect(rows[0].group).toBeUndefined();
  });
});

describe("ask loop limit", () => {
  it("forces the answer on the last round instead of failing", async () => {
    const bodies: any[] = [];
    const fetchFake = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body);
      bodies.push(b);
      const forced = typeof b.tool_choice === "object";
      const item = forced
        ? { type: "function_call", id: "fc_z", status: "completed", call_id: "z", name: "answer", arguments: JSON.stringify({ text: "No Lisbon rows yet.", chart: null, rows: null, proposal: null }) }
        : { type: "function_call", id: `fc_${bodies.length}`, status: "completed", call_id: `c${bodies.length}`, name: "list_groups", arguments: "{}" };
      return responsesReply([item]);
    }) as unknown as typeof fetch;
    const a = await ask({ apiKey: "k", fetch: fetchFake }, data, "Lisbon?");
    expect(a.text).toBe("No Lisbon rows yet.");
    expect(bodies).toHaveLength(8);
    expect(bodies[7].tool_choice).toEqual({ type: "function", name: "answer" });
  });
});

describe("trips in Ask", () => {
  it("a trip's answer is the agreed share, like the Trips page, with its rows behind it", async () => {
    const withTrip: AskData = { ...data, groups: [{ ...data.groups[0], myShare: 98.5, members: [{ name: "Friend B", share: 301.5, repaid: 300, owes: 1.5 }] }] };
    const script = [
      { type: "function_call", id: "fc_1", call_id: "1", name: "list_groups", arguments: "{}", status: "completed" },
      { type: "function_call", id: "fc_2", call_id: "2", name: "answer", arguments: JSON.stringify({ text: "€98.50", chart: "g1", rows: "g1", proposal: null }), status: "completed" },
    ];
    let seen: any = null;
    const fetchFake = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body);
      const out = b.input.find((m: any) => m.type === "function_call_output");
      if (out) seen = JSON.parse(out.output);
      return responsesReply([script.shift()]);
    }) as unknown as typeof fetch;
    const a = await ask({ apiKey: "k", fetch: fetchFake }, withTrip, "Lisbon 我最终花了多少?");
    expect(seen.groups[0]).toMatchObject({ yourFinalCost: 98.5, netSoFar: 100, kind: "trip", ref: "g1" });
    expect(a.total).toBe(98.5);
    expect(a.rows.map((r) => r.id)).toEqual(["e", "d"]);
  });

  it("kind Expense still nets the paybacks for spending", () => {
    expect(totals(data, { group: "Lisbon", kind: "Spend" }).total).toBe(100);
  });
});
