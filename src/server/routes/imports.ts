import { Hono } from "hono";
import { detectSource, getSource } from "../../sources";
import type { AccountDef } from "../../core/accounts";
import type { Core } from "../../core/project";
import { previewLines } from "../../core/importer";
import { knowFrom } from "../../core/know";
import { seemsForeignCard } from "../../core/parsers/wallets";
import { viaWallet } from "../../core/parsers/cmb";
import { accountFor, missingMonths, openAccount, refreshRules } from "../../core/start-account";
import { memoryStore } from "../../core/store";
import { r2 } from "../../core/util";
import { ingestRows, linkImported } from "../../core/ingest";
import { billsNow, ingestDeps } from "../ingest";
import { st, type AppType } from "../context";
import { route } from "../route";
import type { NeonStore } from "../../core/db/neon-store";
import type { Env } from "../context";

export const importsRoutes = new Hono<AppType>();

// ---------- string statement import (the Import page) ----------

const MAX_CSV = 2_000_000;
const MAX_FILES = 20;
/** `elsewhere`: for each card a wallet's bill names, whether that card's own lines are already in tally (then they are left out). */
export type ImportFile = { name: string; text: string; bank?: string; elsewhere?: Record<string, boolean>; days?: Days };
interface Days {
  from: string;
  to: string;
}

export function readFiles(body: any): ImportFile[] | string {
  const files = body?.files;
  if (!Array.isArray(files) || !files.length) return "send { files: [{ name, text }] }";
  if (files.length > MAX_FILES) return `at most ${MAX_FILES} files at once`;
  const out: ImportFile[] = [];
  for (const f of files) {
    if (typeof f?.text !== "string" || typeof f?.name !== "string") return "each file needs a name and text";
    if (f.text.length > MAX_CSV) return `${f.name} is too big`;
    if (f.bank !== undefined && !getSource(f.bank)) return `unknown bank ${f.bank}`;
    const e = f.elsewhere;
    if (e !== undefined && (e === null || typeof e !== "object" || Array.isArray(e) || Object.values(e).some((v) => typeof v !== "boolean"))) return "elsewhere must say true or false for each card";
    const d = f.days;
    if (d !== undefined && ![d?.from, d?.to].every((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x))) return "days needs from and to (YYYY-MM-DD)";
    out.push({ name: f.name.slice(0, 200), text: f.text, bank: f.bank, elsewhere: e, days: d && { from: d.from, to: d.to } });
  }
  return out;
}

export const fromDay = (b: any): { from: string } | string => (typeof b?.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.from) ? { from: b.from } : "from (YYYY-MM-DD) is required");

/** Where a source's lines go here: its own account (accountFor), or the one of its name. */
const accountOfSource = (core: Core, bank: string | null) => {
  const s = bank ? getSource(bank) : undefined;
  return s?.currency ? accountFor(core, s.account, s.currency) : s?.account;
};

/** A file's lines, less the ones a card already in tally paid, and the cards it names with what was decided about each. */
function linesOf(f: ImportFile & { bank: string }, accounts: AccountDef[], account: string | undefined) {
  const { account: named, currency } = getSource(f.bank)!;
  const all = getSource(f.bank)!.doParse(f.text).map((r) => (currency && account && r.account === named ? { ...r, account } : r));
  const saved = accounts.find((a) => a.name === account)?.elsewhere ?? {};
  const cards = new Map<string, { name: string; lines: number; amount: number; elsewhere: boolean }>();
  for (const r of all) {
    if (!r.paidWith) continue;
    const c = cards.get(r.paidWith) ?? { name: r.paidWith, lines: 0, amount: 0, elsewhere: f.elsewhere?.[r.paidWith] ?? saved[r.paidWith] ?? (viaWallet(r.paidWith) || seemsForeignCard(r.paidWith)) };
    c.lines++;
    c.amount += r.amount;
    cards.set(r.paidWith, c);
  }
  return {
    rows: all.filter((r) => !cards.get(r.paidWith ?? "")?.elsewhere),
    cards: [...cards.values()].map((c) => ({ ...c, amount: r2(c.amount) })).sort((a, b) => b.lines - a.lines),
  };
}

/** What you told tally, as it will be once these files' own accounts are there: the preview decides like the import. */
async function knowFor(core: Core, banks: string[]) {
  let now = core;
  for (const bank of banks) {
    const { currency } = getSource(bank)!;
    const changes = currency ? [...openAccount(now, accountOfSource(now, bank)!, currency), ...refreshRules(now.things)] : [];
    if (!changes.length) continue;
    const trial = memoryStore({ ...now, facts: [], judgments: [] });
    await trial.apply(changes);
    now = { ...now, things: (await trial.load()).things };
  }
  return knowFrom(now.things);
}

/**
 * POST /api/import/preview  body: { files: [{ name, text, bank? }] }
 * Works out the bank of each CSV (unless `bank` is given) and what importing it
 * would do: new rows, rows already in the ledger, rows that will need review,
 * closing balances. A wallet's bill also lists the cards it names (`cards`), and says `waits` when its lines won't
 * count until you start the account. A file that can't be read has only `error`. `missing` lists the months without a
 * bill, for a source that gives one a month. `leftOut` says which of a card bill's lines are no new spending. Writes nothing.
 */
route(importsRoutes, "post", "/import/preview", { ids: [], body: readFiles }, (c, files) => previewFiles(st(c), files));

export async function previewFiles(store: NeonStore, files: ImportFile[]) {
  const told = await store.know();
  const banks = files.map((f) => f.bank ?? detectSource(f.name, f.text, told)?.id ?? null);
  const core = await store.store.load();
  const know = await knowFor(core, banks.filter((b) => b !== null));
  const rules = await store.rules.list();
  const today = await store.today();
  const missing = [...new Set(banks)].flatMap((id) => {
    const source = id && getSource(id);
    if (!source || !source.monthly) return [];
    const periods = files.flatMap((f, i) => {
      if (banks[i] !== id) return [];
      try {
        // A bill that can't be read is still missing.
        source.doParse(f.text);
        return source.doPeriod?.(f.text) ?? [];
      } catch {
        return [];
      }
    });
    const months = missingMonths(know.accounts.find((a) => a.name === accountOfSource(core, id)), id, periods, today);
    return months.length ? [{ label: source.label, months }] : [];
  });
  return {
    missing,
    files: await Promise.all(files.map(async (f, i) => {
      const bank = banks[i];
      if (!bank) return { name: f.name, bank: null, error: "Not a Revolut, Wise, S-Pankki, Alipay, WeChat Pay or 招商银行 (交易流水, 信用卡对账单) file tally can read." };
      try {
        const { rows, cards } = linesOf({ ...f, bank }, know.accounts, accountOfSource(core, bank));
        // Already there: the same import id, or the same line from the bank sync.
        const existing = await store.rows.alreadyHave(rows);
        const p = previewLines(bank, rows, f.text, know, existing, f.name, rules);
        const source = getSource(bank);
        const more = { ...(cards.length ? { cards } : {}), ...(source?.doPeriod?.(f.text) ?? {}), ...(source?.doLeftOut ? { leftOut: source.doLeftOut(f.text) } : {}), waits: know.accounts.find((a) => a.name === accountOfSource(core, bank))?.countsFrom === null };
        if (!p.total && !cards.length) return { name: f.name, ...p, empty: true };
        return { name: f.name, detected: !f.bank, ...p, ...more };
      } catch (e) {
        return { name: f.name, bank, error: (e as Error).message };
      }
    })),
  };
}

/**
 * POST /api/import/statement  body: { name, text, bank, elsewhere?, days?: { from, to } }
 * Imports one statement: new rows only (Import ID skips the ones already there),
 * and saves the closing balance as a snapshot. One file per call keeps each
 * request small; call /api/import/finish after the last one. `days` imports only those days of the file: a year of
 * a wallet's lines is more writing than one request may do, so send it a month at a time.
 */
route(importsRoutes, "post", "/import/statement", { ids: [], body: (b) => readFiles({ files: [b] }) }, (c, files) => importStatement(c.env, files[0]!));

export async function importStatement(env: Env, f: ImportFile) {
  if (!f.bank) throw new Error("bank is required");
  const source = getSource(f.bank)!;
  // One store for all of it: each step reads what the one before wrote.
  const deps = ingestDeps(env);
  const { accounts } = deps.store;
  const account = source.currency ? await accounts.nameFor(source.account, source.currency) : source.account;
  const { rows: all, cards } = linesOf({ ...f, bank: f.bank }, await accounts.list(), account);
  const { from, to } = f.days ?? { from: "0000", to: "9999" };
  const rows = all.filter((r) => r.date >= from && r.date <= to);
  if (source.currency) await accounts.open(account, source.currency);
  const { summary: _s, ...result } = (await ingestRows(deps, rows, { closing: source.doBalances?.(f.text) ?? [] })) as any;
  if (source.currency && !result.errors.length) {
    const days = all.map((r) => r.date).sort();
    const period = source.doPeriod?.(f.text) ?? (days.length ? { from: days[0]!, to: days.at(-1)! } : null);
    const part = period && { source: source.id, from: period.from > from ? period.from : from, to: period.to < to ? period.to : to };
    await accounts.received(account, part && part.from <= part.to ? part : null, Object.fromEntries(cards.map((x) => [x.name, x.elsewhere])));
  }
  return result;
}

/**
 * POST /api/import/finish  body: { from: "YYYY-MM-DD" }
 * After the files are in: links own-account transfers from a few days before
 * the earliest imported date, links receipts that were waiting for a bank row, and closes the notice about
 * last month's bills once they are all in.
 */
route(
  importsRoutes,
  "post",
  "/import/finish",
  { ids: [], body: fromDay },
  (c, { from }) => finishImport(c.env, from),
);

export async function finishImport(env: Env, from: string) {
  const linked = await linkImported(ingestDeps(env), from);
  await billsNow(env).catch((e) => console.error("bills not checked", e));
  return linked;
}

const account = (b: any) => (typeof b?.account === "string" && b.account ? { account: b.account as string } : "account is required");

/**
 * POST /api/accounts/start/preview {account} -> { questions, preview }: what to say about this waiting account's lines first
 * (POST /api/accounts/answers), and once that is said, what each month would become if it counted (null before). Writes nothing.
 */
route(importsRoutes, "post", "/accounts/start/preview", { ids: [], body: account }, async (c, { account }) => {
  const questions = await st(c).accounts.questions(account);
  return { questions, preview: questions.length ? null : await st(c).accounts.previewStart(account) };
});

const answers = (b: any) => {
  const a = account(b);
  if (typeof a === "string") return a;
  const said = b.answers;
  if (!said || typeof said !== "object" || Array.isArray(said) || !Object.values(said).every((v) => v === null || (typeof v === "string" && v.trim() && v.length <= 80))) return "answers must give a category or null for each question";
  return { ...a, answers: said as Record<string, string | null> };
};

/** POST /api/accounts/answers {account, answers: {[question id]: category | null}} -> your categories for the bill's types (null: ask about each line). Call /api/import/finish next: it files the lines. */
route(importsRoutes, "post", "/accounts/answers", { ids: [], body: answers }, async (c, { account, answers }) => (await st(c).accounts.answer(account, answers), { ok: true }));

/** POST /api/accounts/start {account} -> counts it, and money you sent there becomes a move. Call /api/import/finish with the `from` it returns. */
route(importsRoutes, "post", "/accounts/start", { ids: [], body: account }, async (c, { account }) => ({ from: (await st(c).accounts.start(account)).from }));

/** POST /api/accounts/stop {account} -> takes a start back: the account waits again and every number is as before. */
route(importsRoutes, "post", "/accounts/stop", { ids: [], body: account }, async (c, { account }) => (await st(c).accounts.stop(account), { ok: true }));
