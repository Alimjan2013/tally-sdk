/** Getting bank rows into tally: one path for CSV statements and for bank sync. */
import { homeCurrency } from "../core/currency";
import { ingest } from "../core/ingest";
import { dayOf } from "../core/util";
import type { StatementBalance } from "../core/balances";
import type { RawRow } from "../core/types";
import { dbFor, storeFor, usesStore, type StoreEnv } from "../core/store-env";
import { ebClient, type EbEnv } from "../core/bank/enable-banking";
import { listConnections, syncBanks } from "../core/bank/sync";
import { checkBalances, checkBankAccounts, checkBills, checkConnections, checkConversions, listAlerts, recordSteps, saveFound } from "../core/alerts";
import { countedFetch, type AiLimits } from "../core/db/ai-calls";
import { dbStore, load } from "../core/db/core";
import { neonStore } from "../core/db/neon-store";
import { runPipeline } from "../core/pipeline";
import { aiAsker } from "../core/engine/engine";
import { getSource } from "../sources";

export type IngestEnv = StoreEnv & EbEnv & AiLimits & {
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  DECISIONS_MODEL?: string;
};

/** How to call the AI model for this env's user: the key, and a fetch that counts against their daily allowance. */
export const aiFor = (env: IngestEnv) => ({ apiKey: env.OPENAI_API_KEY ?? "", model: env.OPENAI_MODEL, fetch: countedFetch(dbFor(env), env) });

const aiOf = (env: IngestEnv) => aiAsker({ ...aiFor(env), decisionsModel: env.DECISIONS_MODEL });

/** The whole pipeline now (rules, transfers of the last 60 days, receipts, settle-up, model, recurring): see core/pipeline.ts. */
export async function pipelineNow(env: IngestEnv) {
  const db = dbFor(env);
  return recordSteps(db, await runPipeline(dbStore(db), { ask: aiOf(env) }));
}

/** Imports parsed bank rows the same way for every source (CSV statement or bank sync): see core/ingest.ts. */
export const ingestDeps = (env: IngestEnv) => ({ store: storeFor(env), ask: aiOf(env) });

export const importRaw = (env: IngestEnv, raw: RawRow[], closing: StatementBalance[] = [], dryRun = false) => ingest(ingestDeps(env), raw, { closing, dryRun });

/** Bank sync (Enable Banking): new rows and balances from every connected bank. Needs the Neon store. */
export async function syncNow(env: IngestEnv) {
  if (!usesStore(env)) throw new Error("Bank sync needs the database (DATABASE_URL).");
  return syncBanks({
    db: dbFor(env),
    eb: ebClient(env),
    importRows: (rows) => importRaw(env, rows),
    saveBalances: (b) => storeFor(env).balances.fromStatement(b),
  });
}

/** Looks again at which of last month's bills are missing: once a day, and right after an import, so the notice goes when they are in. */
export async function billsNow(env: IngestEnv, now = new Date()) {
  const store = storeFor(env);
  const found = checkBills(await store.accounts.list(), getSource, dayOf(now, (await store.know()).timeZone));
  await saveFound(dbFor(env), ["bills_missing"], found);
  return found.length;
}

/**
 * The daily check (after the morning bank sync): balances against the bank and the rows since,
 * accounts with no balance for weeks, bank connections that failed or are about to end.
 * What it finds shows at the top of the Inbox until it is fixed or you've seen it.
 */
export async function checksNow(env: IngestEnv, now = new Date()) {
  if (!usesStore(env)) throw new Error("The daily check needs the Neon store.");
  const db = dbFor(env);
  const store = neonStore(db);
  const today = dayOf(now, (await store.know()).timeZone);
  const [{ snaps, rows }, conns] = await Promise.all([store.balances.summary(today), listConnections(db)]);
  const balances = checkBalances(snaps, rows, today, await store.accounts.list());
  const banks = checkConnections(conns, now);
  // Lines tally isn't given: bank accounts left out, money converted into a currency it has no lines in.
  const missing = [...checkBankAccounts(conns), ...checkConversions((await load(db)).core.facts, today, homeCurrency((await load(db)).core.things))];
  await saveFound(
    db,
    ["balance_gap", "balance_negative", "balance_stale", "bank_expiring", "bank_rows_off", "money_unseen"],
    [...balances, ...banks.filter((f) => f.kind === "bank_expiring"), ...missing],
  );
  // Bank sync problems are per connection; other failed jobs (subject without "Bank sync ·") stay as they are.
  const bankSubjects = [...new Set([...conns.map((c) => `Bank sync · ${c.bank}`)])];
  await saveFound(db, ["job_failed"], banks.filter((f) => f.kind === "job_failed"), bankSubjects);
  const bills = await billsNow(env, now);
  return { balances: balances.length, banks: banks.length, missing: missing.length, bills, open: (await listAlerts(db)).length };
}
