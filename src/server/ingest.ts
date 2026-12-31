/** Getting bank rows into tally: one path for CSV statements and for bank sync. */
import { checkBalances, checkBankAccounts, checkBills, checkConnections, checkConversions } from "../core/alerts";
import { aiKey } from "../core/ai";
import type { StatementBalance } from "../core/balances";
import { ebClient } from "../core/bank/enable-banking";
import { homeCurrency } from "../core/currency";
import { aiAsker } from "../core/engine/engine";
import { runPipeline, type StepName } from "../core/pipeline";
import type { RawRow } from "../core/types";
import { dayOf } from "../core/util";
import { getSource } from "../sources";
import { useAiCall, type AiUse } from "../sqlite/ai-calls";
import { listAlerts, recordSteps, saveFound } from "../sqlite/alerts";
import { listConnections } from "../sqlite/bank";
import { ingest } from "./bank-rows";
import { syncBanks } from "./bank-sync";
import type { LedgerCtx } from "./context";

const limit = (v: string | undefined, otherwise: number) => (v?.trim() && Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : otherwise);

/** fetch for calls to the AI model: each one is counted first, and past the allowance it is answered here with a 429. */
const countedFetch = ({ id, store, settings, options, fetch }: LedgerCtx, what: AiUse): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const perDay = limit(settings.AI_CALLS_PER_DAY, 100);
    const may = (await useAiCall(store.db, what, perDay, what === "scan" ? limit(settings.SHARE_SCANS_PER_DAY, 30) : perDay)) && (await (options.mayCallAi?.(id) ?? true));
    if (may) return fetch(input, init);
    return Response.json({ error: { message: "Today's AI reading is used up. It works again tomorrow; everything else does now.", type: "tally_limit", param: null, code: null } }, { status: 429 });
  }) as typeof fetch;

/** How to call the AI model for this ledger: the key, and a fetch that counts against its daily allowance. */
export const aiFor = (ctx: LedgerCtx, what: AiUse = "own") => ({ apiKey: aiKey(ctx.settings) ?? "", model: ctx.settings.AI_MODEL, baseUrl: ctx.settings.AI_BASE_URL, fetch: countedFetch(ctx, what) });

const aiOf = (ctx: LedgerCtx) => aiAsker({ ...aiFor(ctx), decisionsModel: ctx.settings.DECISIONS_MODEL });

/** The whole pipeline now (rules, transfers of the last 60 days, receipts, settle-up, model, recurring): see core/pipeline.ts. */
export async function pipelineNow(ctx: LedgerCtx, steps?: readonly StepName[]) {
  return recordSteps(ctx.store.db, await runPipeline(ctx.store.store, { ask: aiOf(ctx), fetch: ctx.fetch, steps }));
}

/**
 * A receipt was just put on a payment: file the payment by what was bought now, instead of asking until the next sync.
 * Returns the payment as it stands then. You are waiting for the answer, so a slow model isn't waited for: the next sync asks again.
 */
export async function fileByReceipt(ctx: LedgerCtx, rowId: string, wait = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((done) => (timer = setTimeout(done, wait)));
  await Promise.race([pipelineNow(ctx, ["model"]).catch((e) => console.error("file by receipt", e)), late]);
  clearTimeout(timer);
  return ctx.store.rows.get(rowId);
}

/** Imports parsed bank rows the same way for every source (CSV statement or bank sync): see bank-rows.ts. */
export const ingestDeps = (ctx: LedgerCtx) => ({ store: ctx.store, ask: aiOf(ctx) });

export const importRaw = (ctx: LedgerCtx, raw: RawRow[], closing: StatementBalance[] = [], dryRun = false) => ingest(ingestDeps(ctx), raw, { closing, dryRun });

/** Bank sync (Enable Banking): new rows and balances from every connected bank. */
export async function syncNow(ctx: LedgerCtx) {
  return syncBanks({
    store: ctx.store,
    eb: ebClient(ctx.settings, ctx.fetch),
    importRows: (rows) => importRaw(ctx, rows),
    saveBalances: (b) => ctx.store.balances.fromStatement(b),
    today: await ctx.store.today(),
  });
}

/** Looks again at which of last month's bills are missing: once a day, and right after an import, so the notice goes when they are in. */
export async function billsNow(ctx: LedgerCtx, now = new Date()) {
  const store = ctx.store;
  const found = checkBills(await store.accounts.list(), getSource, dayOf(now, (await store.know()).timeZone));
  await saveFound(store.db, ["bills_missing"], found);
  return found.length;
}

/**
 * The daily check (after the morning bank sync): balances against the bank and the rows since,
 * accounts with no balance for weeks, bank connections that failed or are about to end.
 * What it finds shows at the top of the Inbox until it is fixed or you've seen it.
 */
export async function checksNow(ctx: LedgerCtx, now = new Date()) {
  const { store } = ctx;
  const { db } = store;
  const today = dayOf(now, (await store.know()).timeZone);
  const [{ snaps, rows, summary }, conns] = await Promise.all([store.balances.summary(today), listConnections(db)]);
  const balances = checkBalances(snaps, rows, today, await store.accounts.list(), summary.rates);
  const banks = checkConnections(conns, now);
  // Lines tally isn't given: bank accounts left out, money converted into a currency it has no lines in.
  const core = await store.store.load();
  const missing = [...checkBankAccounts(conns), ...checkConversions(core.facts, today, homeCurrency(core.things))];
  await saveFound(
    db,
    ["balance_gap", "balance_negative", "balance_stale", "bank_expiring", "bank_rows_off", "money_unseen"],
    [...balances, ...banks.filter((f) => f.kind === "bank_expiring"), ...missing],
  );
  // Bank sync problems are per connection; other failed jobs (subject without "Bank sync ·") stay as they are.
  const bankSubjects = [...new Set([...conns.map((c) => `Bank sync · ${c.bank}`)])];
  await saveFound(db, ["job_failed"], banks.filter((f) => f.kind === "job_failed"), bankSubjects);
  const bills = await billsNow(ctx, now);
  return { balances: balances.length, banks: banks.length, missing: missing.length, bills, open: (await listAlerts(db)).length };
}
