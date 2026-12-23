import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFor, usesStore } from "../../core/store-env";
import { ebClient, ebReady } from "../../core/bank/enable-banking";
import { accountsOf, balanceTargetsFor, ledgerTargetsFor, listConnections, removeConnection, setAccountTargets, signState } from "../../core/bank/sync";
import { JOB, recordJob } from "../../core/alerts";
import { syncNow } from "../ingest";
import type { AppType, Env } from "../context";
import { route } from "../route";

export const bankRoutes = new Hono<AppType>();

const bankDb = (env: Env) => {
  if (!usesStore(env)) throw new HTTPException(409, { message: "Bank sync needs the database (DATABASE_URL)." });
  return dbFor(env);
};

/** GET /api/bank -> is bank sync set up, connected banks and their accounts. */
bankRoutes.get("/bank", async (c) => {
  const ready = ebReady(c.env);
  const db = bankDb(c.env);
  const [connections, accounts] = await Promise.all([listConnections(db), accountsOf(db)]);
  return c.json({
    ready,
    reason: ready ? null : "Enable Banking isn't set up yet (EB_APP_ID and EB_PRIVATE_KEY secrets).",
    connections: connections.map(({ sessionId, ...c }) => c),
    ledgerAccounts: ledgerTargetsFor(accounts),
    balanceAccounts: balanceTargetsFor(accounts),
  });
});

/** GET /api/bank/banks?country=FI -> banks you can connect. */
bankRoutes.get("/bank/banks", async (c) => {
  const country = (c.req.query("country") || "FI").toUpperCase().slice(0, 2);
  const list = await ebClient(c.env).aspsps(country);
  return c.json({ country, banks: list.map((a) => ({ name: a.name, country: a.country, logo: a.logo ?? null, beta: !!a.beta })) });
});

/** POST /api/bank/connect {bank, country} -> {url}: open it to sign in at your bank. */
bankRoutes.post("/bank/connect", async (c) => {
  bankDb(c.env);
  const body: any = await c.req.json().catch(() => ({}));
  const name = String(body.bank ?? "").trim();
  const country = String(body.country ?? "FI").toUpperCase().slice(0, 2);
  if (!name) return c.json({ error: "Pick a bank." }, 400);
  const eb = ebClient(c.env);
  const bank = (await eb.aspsps(country)).find((a) => a.name === name);
  if (!bank) return c.json({ error: `${name} isn't offered in ${country}.` }, 400);
  // As long as the bank allows (often 180 days), at most 180.
  const days = Math.min(180, Math.floor((bank.maximum_consent_validity ?? 90 * 86400) / 86400));
  const validUntil = new Date(Date.now() + days * 86400_000).toISOString();
  const origin = (c.env.APP_URL || new URL(c.req.url).origin).replace(/\/$/, "");
  const r = await eb.startAuth({
    aspsp: { name: bank.name, country: bank.country },
    redirectUrl: `${origin}/bank/callback`,
    state: await signState(c.env.API_TOKEN, { aspsp: bank.name, country: bank.country, user: c.env.TALLY_USER_ID }),
    validUntil,
  });
  return c.json({ url: r.url, validUntil });
});

/** POST /api/bank/sync -> fetch new rows and balances now (also runs at set times, see the Worker's crons). */
route(bankRoutes, "post", "/bank/sync", { ids: [] }, (c) => recordJob(bankDb(c.env), JOB.sync, () => syncNow(c.env)));

/** PATCH /api/bank/accounts/:uid {ledgerAccount, balanceAccount} -> where this bank account's rows and balance go. */
route(bankRoutes, "patch", "/bank/accounts/:uid", { ids: [], body: (b) => b ?? {} }, async (c, body) => {
  await setAccountTargets(bankDb(c.env), c.req.param("uid") ?? "", body.ledgerAccount ?? null, body.balanceAccount ?? null);
  return { ok: true };
});

/** GET /api/bank/accounts/:uid/transactions?from=YYYY-MM-DD -> what the bank has for this account, nothing imported (to check before choosing where it goes). */
route(bankRoutes, "get", "/bank/accounts/:uid/transactions", { ids: [] }, async (c) => {
  const db = bankDb(c.env);
  const uid = c.req.param("uid") ?? "";
  const [known] = await db.query("select uid from bank_accounts where uid = $1", [uid]);
  if (!known) throw new HTTPException(404, { message: "No such bank account." });
  const from = c.req.query("from") ?? new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error("from must be YYYY-MM-DD");
  const txns = await ebClient(c.env).transactions(uid, from);
  return {
    transactions: txns.map((t) => ({
      date: t.booking_date ?? t.value_date ?? t.transaction_date ?? null,
      amount: (t.credit_debit_indicator === "DBIT" ? -1 : 1) * Math.abs(Number(t.transaction_amount.amount)),
      currency: t.transaction_amount.currency,
      status: t.status ?? null,
      creditor: t.creditor?.name ?? null,
      debtor: t.debtor?.name ?? null,
      text: (t.remittance_information ?? []).join(" ") || null,
      code: t.bank_transaction_code?.description ?? null,
    })),
  };
});

/** DELETE /api/bank/connections/:id -> stop reading this bank (also ends the consent at the bank). */
route(bankRoutes, "delete", "/bank/connections/:id", { ids: [] }, async (c) => {
  await removeConnection(bankDb(c.env), ebReady(c.env) ? ebClient(c.env) : null, c.req.param("id") ?? "");
  return { ok: true };
});
