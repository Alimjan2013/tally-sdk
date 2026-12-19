/**
 * Ask tally: questions about your money in Chinese or English.
 *
 * The model only gets read-only tools over the rows already loaded (find, totals, groups, a month).
 * Every number it may show comes from a tool result: the final answer points at a result by ref,
 * and the chart and the rows are built from that result here, not typed by the model.
 * A change it suggests ("put these three in Lisbon") is only a proposal; the app applies it on a tap.
 */
import { formatMoney } from "../../core/currency";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateText, isStepCount, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { r2 } from "../../core/util";
import type { GroupSummary } from "../../core/groups";
import { KINDS } from "../../core/ledger";
import { bankText, buildReport, categoryParts, isSaving, merchantKey, myAmount, type ReportKnow, type Txn } from "../../core/report";
import type { Kind } from "../../core/types";
import type { AskAnswer, AskRow, AskTurn, By, Change, Filters, Measure, Patch, Proposal } from "./ask-types";

/** A group as Ask sees it. Trips (Neon) also carry the agreed share and who still owes. */
export type AskGroup = GroupSummary & { /** A trip tag: its rows carry Txn.trip, not Txn.group. */ isTrip?: boolean; myShare?: number; members?: { name: string; share: number; repaid: number; owes: number }[] };

export interface AskData {
  rows: Txn[];
  groups: AskGroup[];
  categories: string[];
  /** Category tags and accounts (what the person told tally). */
  know?: ReportKnow;
  /** YYYY-MM-DD */
  today: string;
}

const MAX_ROWS_OUT = 200;
const MAX_ROWS_MODEL = 30;

// ---------- The tools (pure, over AskData) ----------

const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();

export function findGroup(groups: GroupSummary[], q: string): GroupSummary | null {
  const s = lower(q).trim();
  if (!s) return null;
  return groups.find((g) => g.id === q) ?? groups.find((g) => lower(g.name) === s) ?? groups.find((g) => lower(g.name).includes(s) || s.includes(lower(g.name))) ?? null;
}

/** Trips are tags (Txn.trip); other groups are related rows (Txn.group). */
export const inGroup = (t: Txn, g: Pick<AskGroup, "id" | "isTrip">) => (g.isTrip ? t.trip === g.id : t.group === g.id);

function rowMatches(t: Txn, f: Filters, groups: GroupSummary[]): boolean {
  if (f.from && t.date < f.from) return false;
  if (f.to && t.date > f.to) return false;
  if (f.text) {
    const s = lower(f.text);
    const hay = `${lower(t.name)} ${lower(t.bankName)} ${lower(t.notes)}`;
    if (!hay.includes(s) && !merchantKey(bankText(t)).includes(merchantKey(f.text) || s)) return false;
  }
  if (f.kind && t.kind !== f.kind) return false;
  if (f.account && lower(t.account) !== lower(f.account)) return false;
  if (f.group) {
    const g = findGroup(groups, f.group);
    if (!g || !inGroup(t, g)) return false;
  }
  if (f.min != null && Math.abs(t.amountHome ?? 0) < f.min) return false;
  if (f.max != null && Math.abs(t.amountHome ?? 0) > f.max) return false;
  return true;
}

const sameCat = (a: string | null | undefined, b: string) => lower(a) === lower(b);

/** Each matching row's contributions to the measure, by category (paybacks spread like Overview does). */
function contributions(data: AskData, f: Filters, measure: Measure): { t: Txn; category: string; value: number }[] {
  // Net cost always includes what was paid back (Spend rows with money in): a kind filter adds nothing.
  if (measure === "spending" && f.kind === "Spend") f = { ...f, kind: undefined };
  const parts = measure === "spending" ? categoryParts(data.rows) : null;
  const out: { t: Txn; category: string; value: number }[] = [];
  for (const t of data.rows) {
    if (!rowMatches(t, f, data.groups)) continue;
    let pieces: { category: string; value: number }[] = [];
    const mine = myAmount(t);
    switch (measure) {
      case "spending":
        if (t.kind !== "Spend") break;
        pieces = (parts!.get(t.id) ?? [{ category: t.category ?? "Uncategorised", amount: mine }]).map((p) => ({ category: p.category, value: -p.amount }));
        break;
      case "income":
        if (t.kind === "Earn") pieces = [{ category: t.category ?? "Income", value: mine }];
        break;
      case "saved":
        if (isSaving(t)) pieces = [{ category: t.category ?? "Saving", value: -mine }];
        break;
      // Raw bank amounts, but never rows that aren't yours at all (share 0).
      case "money_out":
        if ((t.amountHome ?? 0) < 0 && t.share > 0) pieces = [{ category: t.category ?? "Uncategorised", value: -(t.amountHome ?? 0) }];
        break;
      case "money_in":
        if ((t.amountHome ?? 0) > 0 && t.share > 0) pieces = [{ category: t.category ?? "Uncategorised", value: t.amountHome ?? 0 }];
        break;
    }
    if (f.category) pieces = pieces.filter((p) => sameCat(p.category, f.category!));
    for (const p of pieces) if (p.value) out.push({ t, ...p });
  }
  return out;
}

function bucketOf(by: By, t: Txn, category: string, groups: GroupSummary[]): string {
  switch (by) {
    case "category":
      return category;
    case "month":
      return t.date.slice(0, 7);
    case "day":
      return t.date;
    case "merchant":
      return t.name || bankText(t);
    case "account":
      return t.account ?? "No account";
    case "group":
      return groups.find((g) => inGroup(t, g))?.name ?? "No group";
    case "kind":
      return t.kind ?? "No kind";
    default:
      return "Total";
  }
}

export interface TotalsResult {
  measure: Measure;
  by: By;
  total: number;
  buckets: { label: string; value: number }[];
  rows: AskRow[];
}

export function totals(data: AskData, f: Filters, measure: Measure = "spending", by: By = "none"): TotalsResult {
  const contrib = contributions(data, f, measure);
  const buckets = new Map<string, number>();
  const perRow = new Map<string, { t: Txn; value: number }>();
  let total = 0;
  for (const c of contrib) {
    const key = bucketOf(by, c.t, c.category, data.groups);
    buckets.set(key, (buckets.get(key) ?? 0) + c.value);
    const pr = perRow.get(c.t.id) ?? { t: c.t, value: 0 };
    pr.value += c.value;
    perRow.set(c.t.id, pr);
    total += c.value;
  }
  let list = [...buckets].map(([label, value]) => ({ label, value: r2(value) }));
  if (by === "month" || by === "day") list.sort((a, b) => a.label.localeCompare(b.label));
  else list.sort((a, b) => b.value - a.value);
  if (by === "category") list = list.filter((b) => Math.abs(b.value) >= 0.005);
  const sign = measure === "income" || measure === "money_in" ? 1 : -1;
  return { measure, by, total: r2(total), buckets: list, rows: [...perRow.values()].sort((a, b) => b.t.date.localeCompare(a.t.date)).map(({ t, value }) => askRow(t, sign * value)) };
}

const askRow = (t: Txn, mine: number): AskRow => ({
  id: t.id,
  date: t.date,
  name: t.name,
  account: t.account,
  amountHome: t.amountHome,
  mine: r2(mine),
  kind: t.kind,
  ...(t.to ? { to: t.to } : {}),
  category: t.category,
  group: t.group ?? null,
});

export function findRows(data: AskData, f: Filters): AskRow[] {
  return data.rows
    .filter((t) => rowMatches(t, f, data.groups) && (!f.category || sameCat(t.category, f.category)))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((t) => askRow(t, myAmount(t)));
}

/** What a group finally costs you: a trip's net cost, else what you've paid minus what came back. */
export const finalCost = (g: AskGroup) => r2(g.myShare ?? g.netCost);

export function groupList(data: AskData) {
  return data.groups.map((g) => ({
    group: g.name,
    kind: g.isTrip ? "trip" : "related rows",
    date: g.date,
    yourFinalCost: finalCost(g),
    paidByYou: g.paid,
    paidBackSoFar: g.paidBack,
    netSoFar: g.netCost,
    members: g.members?.map((m) => ({ name: m.name, share: m.share, repaid: m.repaid, owes: m.owes })) ?? [],
    rows: g.rows.length,
  }));
}

/** A group's answer: final cost as the total, its rows and categories (net of paybacks) behind it. */
export function groupTotals(data: AskData, g: AskGroup): TotalsResult {
  const t = totals(data, { group: g.id }, "spending", "category");
  return { ...t, total: finalCost(g) };
}

export function monthSummary(data: AskData, month: string) {
  const m = buildReport(data.rows, data.know).months.find((x) => x.month === month);
  return m ?? { month, note: "No rows in this month." };
}

export function propose(data: AskData, ids: string[], set: Record<string, unknown>, summary: string): Proposal | string {
  const patch: Patch = {};
  if ("kind" in set && set.kind != null) {
    if (!KINDS.includes(set.kind as Kind)) return `kind must be one of ${KINDS.join(", ")}`;
    patch.kind = set.kind as Kind;
  }
  if ("category" in set && set.category !== undefined) {
    const c = set.category == null ? null : String(set.category).trim();
    if (c && (c.length > 100 || c.includes(","))) return "category must be short and without commas";
    patch.category = c ? (data.categories.find((x) => lower(x) === lower(c)) ?? c) : null;
  }
  if (typeof set.share === "number") {
    if (set.share < 0 || set.share > 1) return "share must be between 0 and 1";
    patch.share = set.share;
  }
  if (typeof set.needsReview === "boolean") patch.needsReview = set.needsReview;
  let newGroup: string | null = null;
  if ("group" in set && set.group !== undefined) {
    if (set.group == null || set.group === "") patch.group = null;
    else {
      const g = findGroup(data.groups, String(set.group));
      if (g && (g as AskGroup).isTrip) patch.trip = g.id;
      else if (g) patch.group = g.id;
      else newGroup = String(set.group).trim().slice(0, 80);
    }
  }
  if (!Object.keys(patch).length && !newGroup) return "nothing to change";
  const changes: Change[] = [];
  for (const id of ids) {
    const t = data.rows.find((r) => r.id === id);
    if (!t) return `no row ${id}`;
    const p: Patch = { ...patch, ...(newGroup ? { group: null } : {}) };
    const before: Patch = {};
    for (const k of Object.keys(p) as (keyof Patch)[]) (before as any)[k] = k === "group" ? (t.group ?? null) : k === "trip" ? (t.trip ?? null) : (t[k] ?? null);
    changes.push({ id, name: t.name, date: t.date, amountHome: t.amountHome, patch: p, before });
  }
  if (!changes.length) return "no rows given";
  return { summary: summary.slice(0, 300), newGroup, changes };
}

// ---------- The model loop ----------

export interface AiOptions {
  apiKey?: string;
  model?: string;
  fetch?: typeof fetch;
}

const filterShape = {
  from: z.string().optional().describe("First day, YYYY-MM-DD"),
  to: z.string().optional().describe("Last day, YYYY-MM-DD"),
  text: z.string().optional().describe("Words in the row name, bank text or notes (a shop, a person)"),
  category: z.string().optional().describe("A category from the list"),
  kind: z.enum(KINDS as [string, ...string[]]).optional(),
  account: z.string().optional(),
  group: z.string().optional().describe("Trip or group name"),
  min: z.number().optional().describe("Smallest bank amount in EUR (absolute)"),
  max: z.number().optional().describe("Largest bank amount in EUR (absolute)"),
};

/** The tools the model may call. `answer` has no `execute`: calling it ends the loop. */
const makeTools = (run: (name: string, args: any) => unknown) => {
  const go = (name: string) => (args: unknown) => run(name, args);
  return {
    totals: tool({
      description: "Sum a measure over rows, optionally split by category, month, day, merchant, account, group or kind. spending = the person's final net cost (their share, after money paid back). Returns a ref you can show as the chart and rows.",
      inputSchema: z.object({
        ...filterShape,
        measure: z.enum(["spending", "income", "saved", "money_out", "money_in"]).optional(),
        by: z.enum(["none", "category", "month", "day", "merchant", "account", "group", "kind"]).optional(),
      }),
      execute: go("totals"),
    }),
    find_transactions: tool({
      description: "List bank rows matching filters (newest first). Gives row ids (t1, t2…) to use in propose_change. Returns a ref.",
      inputSchema: z.object(filterShape),
      execute: go("find_transactions"),
    }),
    list_groups: tool({
      description: "Trips, gifts and shared bills. yourFinalCost is what the group finally costs the person (their agreed share once everyone has paid); netSoFar is paid minus paid back so far; members shows who still owes. Each group has a ref to use as chart and rows.",
      inputSchema: z.object({}),
      execute: go("list_groups"),
    }),
    month_summary: tool({
      description: "One month's income, net spending, savings, money sent to family, joint account and spending by category.",
      inputSchema: z.object({ month: z.string().describe("YYYY-MM") }),
      execute: go("month_summary"),
    }),
    propose_change: tool({
      description: "Prepare a change to rows (category, kind, group, share, needsReview). Nothing is saved: the person sees the result and taps to apply. Use only when they ask for a change.",
      inputSchema: z.object({
        ids: z.array(z.string()).describe("Row ids like t12 from find_transactions or totals"),
        category: z.string().nullable().optional(),
        kind: z.enum(KINDS as [string, ...string[]]).optional(),
        group: z.string().nullable().optional().describe("Group name; a new name creates the group when applied; null takes rows out of their group"),
        share: z.number().optional().describe("0 to 1: the person's part of the payment"),
        needsReview: z.boolean().optional(),
        summary: z.string().describe("What the change does, in the person's language"),
      }),
      execute: go("propose_change"),
    }),
    answer: tool({
      description: "Give the final answer. Call this exactly once, last.",
      inputSchema: z.object({
        text: z.string().describe("The answer in the person's language: short, the number first, then one or two sentences. No tables."),
        chart: z.string().nullable().describe("Ref of a totals result to draw (split by something), or null"),
        rows: z.string().nullable().describe("Ref of the totals or find_transactions result whose rows make up the answer, or null"),
        proposal: z.string().nullable().describe("Ref of a propose_change result, or null"),
      }),
    }),
  };
};

export function systemPrompt(data: AskData): string {
  const months = [...new Set(data.rows.map((r) => r.date.slice(0, 7)))].sort();
  const accounts = [...new Set(data.rows.map((r) => r.account).filter(Boolean))];
  const apart = data.know?.tags?.apart ?? [];
  return `You answer questions about one person's money from their ledger in tally. Today is ${data.today}.
Answer in the language of the question (Chinese question -> Chinese answer). Amounts are ${data.know?.currency ?? "EUR"}; write them like ${formatMoney(1234.56, data.know?.currency)}.
Rules of this ledger:
- Bank rows are the only thing that counts. Receipts only add detail.
- "Spending" is always the person's final net cost: their share of each payment (a shared account counts only their part) minus money paid back to them. Use measure "spending" for any "how much did I spend/pay/send" question; use money_out/money_in only when they ask for raw bank amounts. Rows with share 0 are someone else's spending and never count.
${apart.length ? `- These categories are kept apart in reports (their own line, never subscriptions): ${apart.join(", ")}.\n` : ""}- Each row's kind is Spend (buying something; a Spend row with money in is a refund or someone paying back), Earn (income) or Move (money between own accounts, a currency exchange, money into savings, or money with a person; "to" says which). Moves never count as spending or income; a Move to a savings or investment account counts as saved.
- Trips and shared costs are groups. For what a trip or group cost them ("Lisbon 我最终花了多少"), call list_groups and answer with its yourFinalCost (not the total paid), naming anyone who still owes; use that group's ref as chart and rows.
Use the tools; never guess a number. Resolve "last month", "this year" etc. into from/to dates yourself.
When the answer is a single number for a period with several categories or months, split the totals by something useful so it can be shown as a small chart.
For a change request, find the rows, then call propose_change; say in the answer what will change and that it applies when they tap Apply.
If the data doesn't cover the question (e.g. a trip that isn't in the Groups list and has no matching rows), say so plainly after one or two searches; don't keep searching.
Data covers ${months[0] ?? "-"} to ${months.at(-1) ?? "-"}. Accounts: ${accounts.join(", ")}.
Categories: ${data.categories.join(", ")}.
Groups: ${data.groups.map((g) => g.name).join(", ") || "none"}.`;
}

interface Ref {
  kind: "totals" | "rows" | "proposal";
  totals?: TotalsResult;
  rows?: AskRow[];
  proposal?: Proposal;
}

/** Runs one question. Throws when the model can't be reached. */
export async function ask(ai: AiOptions, data: AskData, question: string, history: AskTurn[] = []): Promise<AskAnswer> {
  if (!ai.apiKey) throw new Error("Ask tally needs the OPENAI_API_KEY secret.");
  const short = new Map<string, string>(); // t12 -> row id
  const long = new Map<string, string>();
  data.rows.forEach((r, i) => {
    short.set(`t${i + 1}`, r.id);
    long.set(r.id, `t${i + 1}`);
  });
  const forModel = (rows: AskRow[]) =>
    rows.slice(0, MAX_ROWS_MODEL).map((r) => ({ id: long.get(r.id), date: r.date, name: r.name, account: r.account, bank: r.amountHome, mine: r.mine, kind: r.kind, category: r.category, group: data.groups.find((g) => g.id === r.group)?.name ?? null }));

  const refs = new Map<string, Ref>();
  const steps: string[] = [];
  const messages: ModelMessage[] = [];
  for (const h of history.slice(-4)) messages.push({ role: "user", content: h.q.slice(0, 500) }, { role: "assistant", content: h.a.slice(0, 1000) });
  messages.push({ role: "user", content: question.slice(0, 1000) });

  const run = (name: string, args: any): unknown => {
    const filters: Filters = {};
    for (const k of Object.keys(filterShape) as (keyof Filters)[]) if (args[k] != null && args[k] !== "") (filters as any)[k] = args[k];
    const ref = `r${refs.size + 1}`;
    switch (name) {
      case "totals": {
        const res = totals(data, filters, args.measure ?? "spending", args.by ?? "none");
        refs.set(ref, { kind: "totals", totals: res });
        return { ref, measure: res.measure, total: res.total, by: res.by, buckets: res.buckets.slice(0, 40), rowCount: res.rows.length, rows: forModel(res.rows) };
      }
      case "find_transactions": {
        const rows = findRows(data, filters);
        refs.set(ref, { kind: "rows", rows });
        return { ref, count: rows.length, rows: forModel(rows) };
      }
      case "list_groups":
        return {
          groups: groupList(data).map((g, i) => {
            const gref = `g${refs.size + 1}`;
            refs.set(gref, { kind: "totals", totals: groupTotals(data, data.groups[i]) });
            return { ...g, ref: gref };
          }),
        };
      case "month_summary":
        return monthSummary(data, String(args.month ?? ""));
      case "propose_change": {
        const ids = (Array.isArray(args.ids) ? args.ids : []).map((x: unknown) => short.get(String(x)) ?? String(x));
        const p = propose(data, ids, args, String(args.summary ?? ""));
        if (typeof p === "string") return { error: p };
        const pref = `p${refs.size + 1}`;
        refs.set(pref, { kind: "proposal", proposal: p });
        return { ref: pref, rows: p.changes.length, newGroup: p.newGroup, note: "Not saved. The person applies it with a tap." };
      }
      default:
        return { error: `unknown tool ${name}` };
    }
  };

  const tools = makeTools((name, args) => {
    steps.push(name);
    try {
      return run(name, args);
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
  let res;
  try {
    res = await generateText({
      // The Responses API: reasoning models only take function tools there.
      model: createOpenAI({ apiKey: ai.apiKey, fetch: ai.fetch }).responses(ai.model || "gpt-5-mini"),
      system: systemPrompt(data),
      messages,
      tools,
      toolChoice: "required",
      stopWhen: isStepCount(8),
      // On the last step the model has to answer with what it has.
      prepareStep: ({ stepNumber }) => (stepNumber === 7 ? { toolChoice: { type: "tool", toolName: "answer" } } : undefined),
      providerOptions: { openai: { strictJsonSchema: false } },
      maxRetries: 0,
    });
  } catch (e) {
    if (APICallError.isInstance(e)) throw new Error(`OpenAI ${e.statusCode}: ${e.message.slice(0, 200)}`);
    throw e;
  }
  const answer = res.toolCalls.find((c) => c.toolName === "answer");
  if (answer) {
    const a = answer.input as { text: string; chart: string | null; rows: string | null; proposal: string | null };
    return finish(a.text, a.chart, a.rows, a.proposal);
  }
  if (res.text) return finish(res.text, null, null, null);
  throw new Error("tally couldn't finish this answer. Try asking it more simply.");

  function finish(text: string, chartRef: unknown, rowsRef: unknown, proposalRef: unknown): AskAnswer {
    const c = typeof chartRef === "string" ? refs.get(chartRef) : undefined;
    let r = typeof rowsRef === "string" ? refs.get(rowsRef) : undefined;
    const p = typeof proposalRef === "string" ? refs.get(proposalRef) : undefined;
    // An answer with a totals result but no rows named still shows what makes it up.
    if (!r && c?.totals) r = c;
    if (!r && !p) r = [...refs.values()].reverse().find((x) => x.kind === "totals");
    const rows = r?.totals?.rows ?? r?.rows ?? [];
    const t = c?.totals ?? r?.totals;
    const chart = c?.totals && c.totals.buckets.length > 1 && c.totals.by !== "none" ? { title: "", by: c.totals.by, measure: c.totals.measure, points: c.totals.buckets.slice(0, 24) } : null;
    const proposal = p?.proposal ?? null;
    return {
      text: text.trim() || "I couldn't find an answer to that.",
      total: t ? t.total : null,
      measure: t ? t.measure : null,
      chart,
      rows: proposal ? [] : rows.slice(0, MAX_ROWS_OUT),
      moreRows: proposal ? 0 : Math.max(0, rows.length - MAX_ROWS_OUT),
      proposal,
      steps,
    };
  }
}

/** Demo mode: no model. Answers "how much this month / for <group>" from the same tools. */
export function askOffline(data: AskData, question: string): AskAnswer {
  const g = data.groups.find((x) => lower(question).includes(lower(x.name).split(" ")[0])) ?? (/trip|旅|行程/i.test(question) ? data.groups[0] : null);
  const month = data.today.slice(0, 7);
  const t = g ? groupTotals(data, g) : totals(data, { from: `${month}-01`, to: data.today }, "spending", "category");
  const text = g
    ? `${g.name} cost you ${formatMoney(t.total, data.know?.currency)} in the end, after what was paid back. (Demo: on your own data a model answers any question.)`
    : `This month you've spent ${formatMoney(t.total, data.know?.currency)} so far, your share after paybacks. (Demo: on your own data a model answers any question.)`;
  return { text, total: t.total, measure: "spending", chart: t.buckets.length > 1 ? { title: "", by: "category", measure: "spending", points: t.buckets } : null, rows: t.rows.slice(0, MAX_ROWS_OUT), moreRows: Math.max(0, t.rows.length - MAX_ROWS_OUT), proposal: null, steps: ["totals"] };
}
