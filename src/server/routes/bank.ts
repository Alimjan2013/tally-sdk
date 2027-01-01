import { Hono } from "hono";
import { balanceTargets } from "../../core/accounts";
import { ebClient, ebReady } from "../../core/bank/enable-banking";
import { JOB } from "../../core/alerts";
import { recordJob } from "../../sqlite/alerts";
import { ledgerTargetsFor, listConnections, removeConnection, saveSession, setAccountTargets } from "../../sqlite/bank";
import { readState, signState } from "../bank-state";
import { syncNow, watched } from "../ingest";
import { st, type AppType } from "../context";
import { route } from "../route";

export const bankRoutes = new Hono<AppType>();

const NO_TOKEN = "Connecting a bank needs the API_TOKEN secret: it signs the way back from the bank.";

/** GET /api/bank -> is bank sync set up, connected banks and their accounts. */
bankRoutes.get("/bank", async (c) => {
  const missing = !ebReady(c.env.settings) ? "Enable Banking isn't set up yet (EB_APP_ID and EB_PRIVATE_KEY secrets)." : !c.env.settings.API_TOKEN ? NO_TOKEN : null;
  const [connections, accounts] = await Promise.all([listConnections(st(c).db), st(c).accounts.list()]);
  return c.json({
    ready: !missing,
    reason: missing,
    connections: connections.map(({ sessionId, ...c }) => c),
    ledgerAccounts: ledgerTargetsFor(accounts),
    balanceAccounts: balanceTargets(accounts),
  });
});

/** GET /api/bank/banks?country=FI -> banks you can connect. */
bankRoutes.get("/bank/banks", async (c) => {
  const country = (c.req.query("country") || "FI").toUpperCase().slice(0, 2);
  const list = await ebClient(c.env.settings, c.env.fetch).aspsps(country);
  return c.json({ country, banks: list.map((a) => ({ name: a.name, country: a.country, logo: a.logo ?? null, beta: !!a.beta })) });
});

/** POST /api/bank/connect {bank, country} -> {url}: open it to sign in at your bank. */
bankRoutes.post("/bank/connect", async (c) => {
  if (!c.env.settings.API_TOKEN) return c.json({ error: NO_TOKEN }, 503);
  const body: any = await c.req.json().catch(() => ({}));
  const name = String(body.bank ?? "").trim();
  const country = String(body.country ?? "FI").toUpperCase().slice(0, 2);
  if (!name) return c.json({ error: "Pick a bank." }, 400);
  const eb = ebClient(c.env.settings, c.env.fetch);
  const bank = (await eb.aspsps(country)).find((a) => a.name === name);
  if (!bank) return c.json({ error: `${name} isn't offered in ${country}.` }, 400);
  // As long as the bank allows (often 180 days), at most 180.
  const days = Math.min(180, Math.floor((bank.maximum_consent_validity ?? 90 * 86400) / 86400));
  const validUntil = new Date(Date.now() + days * 86400_000).toISOString();
  const origin = (c.env.settings.APP_URL || new URL(c.req.url).origin).replace(/\/$/, "");
  const r = await eb.startAuth({
    aspsp: { name: bank.name, country: bank.country },
    redirectUrl: `${origin}/bank/callback`,
    state: await signState(c.env.settings.API_TOKEN, { aspsp: bank.name, country: bank.country, ledger: c.env.id }),
    validUntil,
  });
  return c.json({ url: r.url, validUntil });
});

/** POST /api/bank/sync -> fetch new rows and balances now (also runs at set times, see jobs.ts). */
route(bankRoutes, "post", "/bank/sync", { ids: [] }, (c) => recordJob(st(c).db, JOB.sync, () => watched(c.env, () => syncNow(c.env))));

/** PATCH /api/bank/accounts/:uid {ledgerAccount, balanceAccount} -> where this bank account's rows and balance go. */
route(bankRoutes, "patch", "/bank/accounts/:uid", { ids: [], body: (b) => b ?? {} }, async (c, body) => {
  await setAccountTargets(st(c).db, c.req.param("uid") ?? "", body.ledgerAccount ?? null, body.balanceAccount ?? null, await st(c).accounts.list());
  return { ok: true };
});

/** DELETE /api/bank/connections/:id -> stop reading this bank (also ends the consent at the bank). */
route(bankRoutes, "delete", "/bank/connections/:id", { ids: [] }, async (c) => {
  await removeConnection(st(c).db, ebReady(c.env.settings) ? ebClient(c.env.settings, c.env.fetch) : null, c.req.param("id") ?? "");
  return { ok: true };
});

/**
 * GET /bank/finish  saves the bank, for the signed-in account whose ledger asked for it and nobody else: a link someone sent
 * you can't join your bank to their tally. The front has checked who this is (front.ts), and answers the ones who are nobody.
 */
export const bankFinish = new Hono<AppType>();
bankFinish.get("/bank/finish", async (c) => {
  const { code, state, error, error_description } = c.req.query();
  if (error) return backFromBank(`Not connected: ${error_description || error}`);
  const secret = c.env.settings.API_TOKEN;
  const from = state && secret ? await readState(secret, state) : null;
  if (!code || !from) return backFromBank("Not connected: the link was too old or not from tally. Try again.");
  if (from.ledger !== c.env.id) return backFromBank("Not connected: this link was made by another account. Connect the bank from your own.");
  try {
    const session = await ebClient(c.env.settings, c.env.fetch).createSession(code);
    await saveSession(st(c).db, session, null, await st(c).accounts.list());
    c.env.later(watched(c.env, () => syncNow(c.env)).then((r) => console.log("bank sync after connect", JSON.stringify(r)), (e) => console.error("bank sync failed", e)));
    return backFromBank(`connected:${session.aspsp.name}`);
  } catch (e) {
    console.error("bank connect failed", e);
    return backFromBank(`Not connected: ${(e as Error).message}`);
  }
});

/** Back to the app's page of accounts, which says this. */
export const backFromBank = (msg: string) => new Response(null, { status: 302, headers: { Location: `/accounts?bank=${encodeURIComponent(msg)}` } });
