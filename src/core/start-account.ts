/**
 * Bringing in an account whose money was already counted from the other side. Before tally knew your account
 * abroad, money you sent there was spent the moment it left. With its own lines in, that money only moved, and
 * what you bought with it counts instead.
 *
 * So a new account of that sort waits: its lines are kept, decided and valued, but in no number (countsFrom null).
 * `previewStart` says what each month would become. `startChanges` does it: the lines count from that day, the
 * transfers to yourself from then on become moves, and the rules that called them spending call them moves too.
 * `stopChanges` puts all of it back.
 */
import { countedRows } from "./places/counted";
import { sameOrig } from "./match";
import { paidTo } from "./names";
import { accountOf, isJoint, type AccountDef } from "./accounts";
import { accountsFrom, knowFrom } from "./know";
import { currentOf, REMOVED, type Core, type Thing } from "./project";
import { bankText, buildReport, categoryTags, isExpense, type MonthReport, type Txn } from "./report";
import { decideRow, rawOf } from "./rules";
import { setRow } from "./row-change";
import { cameBack } from "./steps/came-back";
import type { Change } from "./store";
import { memoryStore } from "./store";
import { daysBefore } from "./util";
import { thingInsert, thingUpdate, undoBatch, viewOf, type Loaded } from "./view";
import { REFUND, REPAYMENT } from "./parsers/wallets";
import { CARD_BACK, CARD_FEES, CARD_OTHER } from "./parsers/cmb-card";

/** What a start changed besides rows, kept as a setting so stopping can put it back. */
const startedKey = (name: string) => `started:${name}`;
interface Started {
  batch: string;
  rules: { id: string; then: unknown }[];
}

const thingOf = (things: Thing[], name: string) => things.find((t) => t.type === "account" && t.name === name);

/** WeChat's types for a red packet sent or got. */
const RED_PACKETS = ["微信红包", "微信红包（单发）", "微信红包（群红包）", "微信红包(单发)", "微信红包(群红包)"];

/**
 * What only you can say about a bill's lines: which of your categories its own types of purchase are, and what a red
 * packet is to you. Each is asked once, before the account counts (`billQuestions`). `like`: words in a category's
 * name that make it the likely answer, best first; it is only ever shown to you first, never used without you.
 */
interface Choice {
  id: string;
  /** The bill's types it covers. */
  types: string[];
  /** A red packet's way; purchases have none (what comes back goes the same way). */
  direction?: "in" | "out";
  like: RegExp[];
}
const SHOP = /shop|购物/i;
const CHOICES: Choice[] = [
  ...(
    [
      ["餐饮美食", /eat|dining|restaurant|餐|吃|外食/i],
      ["交通出行", /transport|commut|交通|出行/i, /travel/i],
      ["酒店旅游", /hotel|travel|trip|holiday|旅|酒店/i],
      ["爱车养车", /\bcar\b|vehicle|车/i, /transport|交通/i],
      ["医疗健康", /health|medic|医|健康/i],
      ["运动户外", /sport|fitness|gym|运动|健身/i],
      ["充值缴费", /bill|phone|utilit|话费|缴费|账单/i],
      ["生活服务", /service|服务/i],
      ["住房物业", /hous|\brent|home|住房|房租/i],
      ["服饰装扮", /cloth|fashion|服|衣/i, SHOP],
      ["数码电器", /electronic|gadget|数码|电器/i, SHOP],
      ["日用百货", /household|日用/i, SHOP],
      ["美容美发", /beauty|hair|美容|美发/i],
      ["母婴亲子", /child|kid|baby|亲子|母婴|孩/i],
      ["家居家装", /furnitur|household|家居/i, SHOP],
      ["宠物", /\bpets?\b|宠物/i],
      ["图书教育", /book|educat|书|教育/i],
      ["教育培训", /educat|course|教育|学/i],
      ["文教娱乐", /entertain|leisure|culture|book|娱乐|文化/i],
      ["文化休闲", /entertain|leisure|culture|娱乐|文化|休闲/i],
      ["公益捐赠", /donat|charit|公益|捐/i],
    ] as [string, ...RegExp[]][]
  ).map(([type, ...like]) => ({ id: type, types: [type], like })),
  { id: CARD_FEES, types: [CARD_FEES, CARD_BACK], like: [/fee|interest|手续费|利息/i] },
  { id: "red-packet-out", types: RED_PACKETS, direction: "out", like: [/gift|present|礼|红包/i] },
  { id: "red-packet-in", types: RED_PACKETS, direction: "in", like: [/gift|present|礼|红包/i] },
];

/** An answer of yours is a rule of the account like any other, so Settings shows it. (`type-3`, `gift`: from before it was asked.) */
const isChoice = (key: string) => /:(type[-:].+|gift|gift-in|red-packet-(in|out))$/.test(key);
const withRefunds = (types: string[]) => types.flatMap((t) => [t, `${REFUND}·${t}`]);

function choiceRule(name: string, c: Choice, category: string) {
  const id = c.direction ? c.id : `type:${c.id}`;
  const when = { account: name, ...(c.direction ? { direction: c.direction, bankType: c.types } : { bankType: withRefunds(c.types) }) };
  return asThing(name, id, c.direction ? -90 : -93, when, { kind: c.direction === "in" ? "Earn" : "Spend", category });
}

const asThing = (name: string, id: string, order: number, when: object, then: object) => ({ type: "rule" as const, key: `${name}:${id}`, name: `${name}:${id}`, data: { list: "row", order, when, then } });

/** Lines that were taken back again don't make it an account in use. */
function hasLines(core: Core, name: string) {
  const lines = core.facts.filter((f) => f.type === "bank" && f.account === name);
  if (!lines.length) return false;
  const current = currentOf(core.judgments.filter((j) => j.field === "ignore"));
  return lines.some((f) => current("fact", f.id, "ignore")?.value !== REMOVED);
}

/**
 * What the account a source brings is called here: the source's name for it, unless an account of yours had that name
 * and lines of its own first. Those already count, so a bill's lines among them would count before you said so.
 */
export function accountFor(core: Core, name: string, currency: string): string {
  const free = (n: string) => thingOf(core.things, n)?.data.counts_from !== undefined || !hasLines(core, n);
  for (let i = 1; ; i++) {
    const n = i === 1 ? name : i === 2 ? `${name} ${currency}` : `${name} ${currency} ${i - 1}`;
    if (free(n)) return n;
  }
}

/**
 * The account a source brings, and what its lines are whoever you are: money to or from yourself moves, paying off a
 * card moves, money from others asks. What depends on you (which category, what a red packet is) is asked: `billQuestions`.
 */
export function openAccount(core: Core, name: string, currency: string): Change[] {
  const cur = thingOf(core.things, name);
  if (cur?.data.counts_from !== undefined || hasLines(core, name)) return [];
  const sort = cur?.data.sort ?? Math.max(0, ...core.things.filter((t) => t.type === "account").map((t) => Number(t.data.sort ?? 0))) + 1;
  return [
    thingInsert({ type: "account", key: cur?.key ?? name, name, data: { share: 1, joint: false, kind: "cash", balance: false, source: null, cash: false, ledger_target: false, balance_target: false, note: "", hint: "", ...cur?.data, ledger: true, currency, sort, counts_from: null } }),
    ...accountRules(name).map((r) => thingInsert(r)),
  ];
}

/** The rules a waiting account comes with. Before your other rules (order): those were written for other banks' words. Your answers stand between the first group and the second. */
function accountRules(name: string) {
  const at = { account: name };
  const inOrder = (first: number, rules: { id: string; when: object; then: object }[]) => rules.map((r, i) => asThing(name, r.id, first + i, r.when, r.then));
  return [
    ...inOrder(-100, [
      { id: "yourself", when: { ...at, mentionsAny: ["me"] }, then: { kind: "Move", to: "@account", note: "Between your own accounts" } },
      // Money sent home through a transfer service: the line is in the service's name, and who sent it stands beside it.
      { id: "from-abroad", when: { ...at, direction: "in", name: "跨境|汇款", notesMention: ["me"] }, then: { kind: "Move", to: "@account", note: "From your own account" } },
      // What the card bought is spent where it was bought, not when the card is paid off.
      { id: "card-repayment", when: { ...at, bankType: [REPAYMENT] }, then: { kind: "Move", to: "@account", note: "Paying off a card" } },
      { id: "repayment", when: { ...at, direction: "out", name: "(信用卡|银行|花呗|借呗|分付|微粒贷).*还款" }, then: { kind: "Move", to: "@account", note: "Paying off a card or a loan" } },
      { id: "loan", when: { ...at, direction: "in", bankType: ["信用卡E招贷", "E招贷"] }, then: { kind: "Move", to: "@account", note: "Borrowed" } },
      { id: "fund", when: { ...at, name: "基金管理.*公司" }, then: { kind: "Move", to: "@account", note: "To or from a fund" } },
      { id: "interest", when: { ...at, direction: "in", bankType: ["账户结息"] }, then: { kind: "Earn", note: "Interest" } },
    ]),
    ...inOrder(-80, [
      { id: "refund", when: { ...at, direction: "in", bankType: [REFUND, ...["商户消费", "扫二维码付款", "转账", "微信红包"].map((t) => `${REFUND}·${t}`)] }, then: { kind: "Spend", category: "@merchant" } },
      // What a card gives back for using it lowers what was spent; it is nobody's money to you.
      { id: "card-back", when: { ...at, bankType: [CARD_BACK] }, then: { kind: "Spend", note: "Money back from the card" } },
      { id: "card-other", when: { ...at, bankType: [CARD_OTHER] }, then: { kind: "Spend", review: true } },
    ]),
    ...inOrder(-70, [
      // Money to a person is yours to say: a shared cost, a gift, a loan?
      { id: "person", when: { ...at, direction: "out", bankType: [...RED_PACKETS, "转账", "转账红包", "亲友代付"] }, then: { kind: "Spend", review: true, about: "person-out" } },
      { id: "in", when: { ...at, direction: "in" }, then: { kind: "Spend", review: true, about: "person-in" } },
      { id: "out", when: at, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
    ]),
  ];
}

/** Rules that belong to an account `openAccount` made: those it came with, and your answers about its lines. */
export function openedRules(things: Thing[]): Set<string> {
  const names = things.filter((t) => t.type === "account" && t.data.counts_from !== undefined).map((t) => t.name);
  const own = new Set(names.flatMap((name) => accountRules(name).map((r) => r.key)));
  return new Set(things.flatMap(({ type, key }) => (type === "rule" && key && (own.has(key) || (isChoice(key) && names.some((n) => key.startsWith(`${n}:`)))) ? [key] : [])));
}

/** One thing to say about a waiting account's lines before it counts. */
export interface BillQuestion {
  /** The bill's own word for the type, or "red-packet-out" / "red-packet-in". */
  id: string;
  /** The lines it decides: how many, and what they come to in the account's currency (money out minus what came back). */
  lines: number;
  amount: number;
  /** Your category that is most likely meant, to show first. Null: none of yours looks like it. */
  suggestion: string | null;
}

/** What to ask about a waiting account: each kind of line it has that you haven't answered yet, most lines first. */
export function billQuestions(core: Core, name: string): BillQuestion[] {
  const account = thingOf(core.things, name);
  if (account?.data.counts_from !== null) return [];
  const asked = new Set((account.data.asked as string[] | undefined) ?? []);
  const mine = core.things.filter((t) => t.type === "rule" && t.key?.startsWith(`${name}:`) && isChoice(t.key));
  const answered = (c: Choice) => asked.has(c.id) || mine.some((t) => (t.data.when.direction ?? null) === (c.direction ?? null) && (t.data.when.bankType as string[]).includes(c.types[0]!));
  const { gift, "gift-in": giftIn } = categoryTags(core.things).answers ?? {};
  const categories = core.things.filter((t) => t.type === "category" && !t.archived && !t.data.apart).map((t) => t.name);
  const current = currentOf(core.judgments);
  // What a later step or you already decided about a line isn't asked again.
  const lines = core.facts.filter((f) => f.type === "bank" && f.account === name && !current("fact", f.id, "ignore") && (current("fact", f.id, "kind")?.by ?? "rule") === "rule");
  return CHOICES.flatMap((c) => {
    if (answered(c)) return [];
    const of = lines.filter((f) => linesOf(c, f));
    if (!of.length) return [];
    const said = c.id === "red-packet-out" ? gift : c.id === "red-packet-in" ? giftIn : undefined;
    const suggestion = said ?? c.like.map((like) => categories.find((x) => like.test(x))).find(Boolean) ?? null;
    return [{ id: c.id, lines: of.length, amount: Math.abs(of.reduce((s, f) => s + Math.round(Number(f.data.origAmount ?? f.amount ?? 0) * 100), 0)) / 100, suggestion }];
  }).sort((a, b) => b.lines - a.lines);
}

/** Is this line one the choice decides? */
function linesOf(c: Choice, f: Core["facts"][number]): boolean {
  const type = String(f.data.bankType ?? "");
  if (!c.direction) return withRefunds(c.types).includes(type);
  return c.types.includes(type) && (Number(f.data.origAmount ?? f.amount ?? 0) > 0 ? "in" : "out") === c.direction;
}

/**
 * Your answers: for each question's id one of your categories, or null to be asked about each line. A category
 * becomes a rule for the lines there now and every later bill; the rules step decides them.
 */
export function answerChanges(core: Core, name: string, answers: Record<string, string | null>): Change[] {
  const account = thingOf(core.things, name);
  if (!account || account.data.counts_from === undefined) throw new Error(`${name} isn't an account that came with bills.`);
  const current = currentOf(core.judgments);
  const again = new Set<string>();
  const rules = Object.entries(answers).flatMap(([id, category]): Change[] => {
    const c = CHOICES.find((x) => x.id === id);
    if (!c) throw new Error(`"${id}" is not a question about ${name}.`);
    if (!category) return [];
    // A line a rule already filed without this answer is looked at again.
    for (const f of core.facts) {
      const kind = f.account === name && linesOf(c, f) ? current("fact", f.id, "kind") : null;
      if (kind?.by === "rule" && kind.batch) again.add(kind.batch);
    }
    return [thingInsert(choiceRule(name, c, category))];
  });
  const asked = [...new Set([...((account.data.asked as string[] | undefined) ?? []), ...Object.keys(answers)])];
  return [...rules, ...[...again].map((b) => undoBatch(b)), thingUpdate(account.id, { data: { ...account.data, asked } })];
}

const waitingAccounts = (things: Thing[]) => things.filter((t) => t.type === "account" && t.data.counts_from === null);

/**
 * While an account waits, its rules follow tally's: a rule that got better reaches the lines already there. Once it
 * counts they are left alone, as your own are, and only a rule it doesn't have yet is added. Your answers are yours:
 * never made here, and never changed.
 */
export function refreshRules(things: Thing[]): Change[] {
  const waiting = new Set(waitingAccounts(things));
  return things.filter((t) => t.type === "account" && t.data.counts_from !== undefined).flatMap((account) => {
    const { name } = account;
    const mine = things.filter((t) => t.type === "rule" && t.key?.startsWith(`${name}:`) && !isChoice(t.key));
    if (!mine.length) return [];
    const now = accountRules(name);
    const say = (d: Record<string, unknown>) => JSON.stringify([d.order, sorted(d.when), sorted(d.then)]);
    const old = new Map(mine.map((t) => [t.key, say(t.data)]));
    if (!waiting.has(account)) return now.filter((r) => !old.has(r.key)).map((r) => thingInsert(r));
    const keep = new Set(now.map((r) => r.key));
    return [...now.filter((r) => old.get(r.key) !== say(r.data)).map((r) => thingInsert(r)), ...mine.filter((t) => !keep.has(t.key!)).map((t): Change => ({ op: "removeThing", id: t.id }))];
  });
}
/** The database gives an object's fields back in its own order. */
const sorted = (o: unknown) => Object.entries(o as object).sort(([a], [b]) => a.localeCompare(b));

/** The ledger with the lines of waiting accounts in it, to decide them before they count. `answered`: only of accounts you have nothing left to say about. */
export function withWaiting(l: Loaded, answered = false): Loaded {
  const waiting = new Set(waitingAccounts(l.core.things).filter((t) => !answered || !billQuestions(l.core, t.name).length));
  if (!waiting.size) return l;
  return viewOf({ ...l.core, things: l.core.things.map((t) => (waiting.has(t) ? { ...t, data: { ...t.data, counts_from: "0000-01-01" } } : t)) });
}

/** What came in with a file: the days it covers, and which cards on it already have their own lines here. */
export function coveredChanges(core: Core, name: string, file: { source: string; from: string; to: string } | null, elsewhere: Record<string, boolean>): Change[] {
  const cur = thingOf(core.things, name);
  if (!cur) return [];
  const covered = joined([...((cur.data.covered as AccountDef["covered"]) ?? []), ...(file ? [file] : [])]);
  return [thingUpdate(cur.id, { data: { ...cur.data, covered, elsewhere: { ...cur.data.elsewhere, ...elsewhere } } })];
}

/** Periods of one source that touch or overlap, as one. */
function joined(list: NonNullable<AccountDef["covered"]>) {
  const out: NonNullable<AccountDef["covered"]> = [];
  for (const p of [...list].sort((a, b) => a.source.localeCompare(b.source) || a.from.localeCompare(b.from))) {
    const last = out.at(-1);
    if (last?.source === p.source && daysBefore(p.from, 1) <= last.to) last.to = p.to > last.to ? p.to : last.to;
    else out.push({ ...p });
  }
  return out;
}

/**
 * The bills missing from a source that gives one a month, as "2026-03": from the first day the account's other files
 * cover to the last bill made by `today`. `files`: the days each bill covers, those picked now included.
 */
export function missingMonths(a: AccountDef | undefined, source: string, files: { from: string; to: string }[], today: string): string[] {
  const covered = [...(a?.covered ?? []).filter((p) => p.source === source), ...files];
  if (!covered.length) return [];
  // Bills are made on the same day each month, or the last day of a shorter one.
  const on = Math.max(...covered.map((p) => Number(p.to.slice(8))));
  const days = [...covered.map((p) => p.to), ...(a?.covered ?? []).filter((p) => p.source !== source).map((p) => p.from)].sort();
  const out: string[] = [];
  for (let [y, m] = days[0]!.split("-").map(Number) as [number, number]; ; m === 12 ? (y++, (m = 1)) : m++) {
    const made = `${y}-${String(m).padStart(2, "0")}-${String(Math.min(on, new Date(Date.UTC(y, m, 0)).getUTCDate())).padStart(2, "0")}`;
    if (made > today) return out;
    if (made >= days[0]! && !covered.some((p) => p.from <= made && made <= p.to)) out.push(made.slice(0, 7));
  }
}

/**
 * The first day every source it has covers: before it, some of the spending would be missing. A credit card's bills
 * don't move it: most of what a card paid is on the wallets' bills, and a late first bill would take those months away. Alone, they do say it.
 */
function firstWhole(a: AccountDef): string | null {
  const first = new Map<string, string>();
  const covered = a.covered ?? [];
  const others = covered.filter((p) => p.source !== "cmb-card");
  for (const p of others.length ? others : covered) if (!first.has(p.source) || p.from < first.get(p.source)!) first.set(p.source, p.from);
  return [...first.values()].sort().at(-1) ?? null;
}

/** Money you sent yourself that counted as spent: from an account of your own, to your name. */
function sentToSelf(l: Loaded, name: string, from: string): Txn[] {
  const know = knowFrom(l.things);
  return l.rows.filter((t) => {
    // Some banks name who pays in every line: only the other side says where it went.
    const to = paidTo(bankText(t));
    return t.date >= from && t.account && t.account !== name && !isJoint(t.account, know.accounts) && isExpense(t) && !!t.amountHome && t.about !== "settlement" && know.me.test(to) && !know.partner.test(to);
  });
}

/** Everything starting the account changes, as one decision (`batch`) and the account's and rules' data. */
export function startChanges(core: Core, name: string, from: string, batch: string): Change[] {
  const l = viewOf(core);
  const know = knowFrom(l.things);
  const cur = thingOf(l.things, name);
  if (!cur || cur.data.counts_from !== null) return [];
  const rows = sentToSelf(l, name, from);
  const facts = new Map(core.facts.map((f) => [f.id, f]));
  // The same money arriving, where the account's own lines have it: nothing to ask about.
  const inside = viewOf({ ...core, things: core.things.map((t) => (t === cur ? { ...t, data: { ...t.data, counts_from: from } } : t)) });
  const arrived = new Set<Txn>();
  const orig = (t: Txn) => ({ amount: t.origAmount ?? 0, currency: t.origCurrency ?? "", fee: Number(facts.get(t.id)!.data.fee ?? 0) });
  for (const t of rows) {
    if (t.origCurrency !== cur.data.currency) continue;
    const other = inside.rows.find((r) => r.account === name && !arrived.has(r) && (r.origAmount ?? 0) > 0 && r.date >= daysBefore(t.date, 1) && daysBefore(r.date, 4) <= t.date && sameOrig(orig(t), orig(r)));
    if (other) arrived.add(other);
  }
  const to = { kind: "Move" as const, category: null, review: null };
  const rules = new Map<string, Thing>();
  for (const t of rows) {
    const { ruleId } = decideRow(rawOf(facts.get(t.id)!, t.amountHome), know);
    const rule = l.things.find((x) => x.type === "rule" && x.key === ruleId);
    if (!rule || !isExpense({ kind: rule.data.then.kind, amountHome: t.amountHome })) continue;
    // Only a rule about you: one that also takes payments to others would turn those into moves.
    const { mentionsAny = [], mentionsAll = [] } = rule.data.when as { mentionsAny?: string[]; mentionsAll?: string[] };
    if (mentionsAll.includes("me") || (mentionsAny.length && mentionsAny.every((w) => w === "me"))) rules.set(rule.id, rule);
  }
  return [
    ...rows.flatMap((t) => setRow(l, t, { ...to, to: t.account }, "you", { batch, confidence: 1, reason: `Moved to your ${name} account` })),
    ...[...arrived].flatMap((t) => setRow(inside, t, { ...to, to: name }, "you", { batch, confidence: 1, reason: "From your own account" })),
    ...[...rules.values()].map((r) => thingUpdate(r.id, { data: { ...r.data, then: { kind: "Move", to: "@account", note: `To your ${name} account` } } })),
    thingUpdate(cur.id, { data: { ...cur.data, counts_from: from } }),
    thingInsert({ type: "setting", key: startedKey(name), name: startedKey(name), data: { batch, rules: [...rules.values()].map((r) => ({ id: r.id, then: r.data.then })) } }),
  ];
}

/** Takes a start back: the account waits again, and the transfers and rules are as they were. */
export function stopChanges(core: Core, name: string): Change[] {
  const cur = thingOf(core.things, name);
  const setting = core.things.find((t) => t.type === "setting" && t.key === startedKey(name));
  if (!cur || !setting) return [];
  const { batch, rules } = setting.data as unknown as Started;
  const old = rules.flatMap(({ id, then }) => {
    const r = core.things.find((t) => t.id === id);
    return r ? [thingUpdate(id, { data: { ...r.data, then } })] : [];
  });
  return [undoBatch(batch), ...old, thingUpdate(cur.id, { data: { ...cur.data, counts_from: null } }), { op: "removeThing", id: setting.id }];
}

type Numbers = Pick<MonthReport, "spending" | "kept">;
export interface StartPreview {
  account: string;
  /** The first day that would count, and the days each source's files cover. */
  from: string;
  covered: { source: string; from: string; to: string }[];
  months: { month: string; before: Numbers; after: Numbers }[];
  /** The transfers that would become moves. */
  transfers: { id: string; date: string; name: string; account: string; amountHome: number }[];
  /** Its lines that would count, how many of them would ask you something, and how many have no exchange rate yet. */
  lines: number;
  questions: number;
  noValue: number;
}

/** What starting the account would do to each month. Nothing is written. Null: it isn't waiting, or has no lines yet. */
export async function previewStart(core: Core, name: string): Promise<StartPreview | null> {
  const a = accountOf(name, accountsFrom(core.things));
  const from = a?.countsFrom === null ? firstWhole(a) : null;
  if (!from) return null;
  const now = viewOf(core);
  const store = memoryStore(core);
  await store.apply(startChanges(core, name, from, "preview"));
  // What the next run finds out by itself once the lines count.
  await store.apply(cameBack(viewOf(await store.load()), { id: () => crypto.randomUUID() }).flat());
  const then = viewOf(await store.load());
  const months = (l: Loaded) => new Map(buildReport(countedRows(l), knowFrom(l.things)).months.map((m) => [m.month, m]));
  const [before, after] = [months(now), months(then)];
  const nothing = { spending: 0, kept: 0 };
  const numbers = (m?: MonthReport): Numbers => (m ? { spending: m.spending, kept: m.kept } : nothing);
  const mine = then.rows.filter((t) => t.account === name);
  return {
    account: name,
    from,
    covered: a!.covered ?? [],
    months: [...new Set([...before.keys(), ...after.keys()])].filter((m) => m >= from.slice(0, 7)).sort().map((month) => ({ month, before: numbers(before.get(month)), after: numbers(after.get(month)) })),
    transfers: sentToSelf(now, name, from).map((t) => ({ id: t.id, date: t.date, name: t.name, account: t.account!, amountHome: t.amountHome! })),
    lines: mine.length,
    questions: mine.filter((t) => t.needsReview).length,
    noValue: mine.filter((t) => t.amountHome == null).length,
  };
}
