/** Getting bank rows into tally: one path for CSV statements and for bank sync. */
import { homeCurrency } from "../core/currency";
import { ingest } from "../core/ingest";
import type { StatementBalance } from "../core/balances";
import type { RawRow } from "../core/types";
import { dbFor, storeFor, usesStore, type StoreEnv } from "../core/store-env";
import { ebClient, type EbEnv } from "../core/bank/enable-banking";
import { listConnections, syncBanks } from "../core/bank/sync";
import { checkBalances, checkBankAccounts, checkConnections, checkConversions, listAlerts, saveFound } from "../core/alerts";
import { dbStore, load } from "../core/db/core";
import { neonStore } from "../core/db/neon-store";
import { runPipeline } from "../core/pipeline";
import { aiAsker } from "../core/engine/engine";

export type IngestEnv = StoreEnv & EbEnv & {
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  DECISIONS_MODEL?: string;
};

const aiOf = (env: IngestEnv) => aiAsker({ apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL, decisionsModel: env.DECISIONS_MODEL });

/** The whole pipeline now (rules, transfers of the last 60 days, receipts, settle-up, model, recurring): see core/pipeline.ts. */
export function pipelineNow(env: IngestEnv) {
  return runPipeline(dbStore(dbFor(env)), { ask: aiOf(env) });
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


/**
 * The daily check (after the morning bank sync): balances against the bank and the rows since,
 * accounts with no balance for weeks, bank connections that failed or are about to end.
 * What it finds shows at the top of the Inbox until it is fixed or you've seen it.
 */
export async function checksNow(env: IngestEnv, now = new Date()) {
  if (!usesStore(env)) throw new Error("The daily check needs the Neon store.");
  const db = dbFor(env);
  const today = now.toISOString().slice(0, 10);
  const [{ snaps, rows }, conns] = await Promise.all([neonStore(db).balances.summary(today), listConnections(db)]);
  const balances = checkBalances(snaps, rows, today, await neonStore(db).accounts.list());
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
  return { balances: balances.length, banks: banks.length, missing: missing.length, open: (await listAlerts(db)).length };
}
