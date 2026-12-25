import { Hono } from "hono";
import { balanceTargets } from "../../core/accounts";
import { ebClient, ebReady } from "../../core/bank/enable-banking";
import { accountsOf, ledgerTargetsFor, listConnections, removeConnection, setAccountTargets, signState } from "../../core/bank/sync";
import { JOB, recordJob } from "../../core/alerts";
import { syncNow } from "../ingest";
import { st, type AppType } from "../context";
import { route } from "../route";

export const bankRoutes = new Hono<AppType>();

const NO_TOKEN = "Connecting a bank needs the API_TOKEN secret: it signs the way back from the bank.";

/** GET /api/bank -> is bank sync set up, connected banks and their accounts. */
bankRoutes.get("/bank", async (c) => {
  const missing = !ebReady(c.env) ? "Enable Banking isn't set up yet (EB_APP_ID and EB_PRIVATE_KEY secrets)." : !c.env.API_TOKEN ? NO_TOKEN : null;
  const db = st(c).db;
  const [connections, accounts] = await Promise.all([listConnections(db), accountsOf(db)]);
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
  const list = await ebClient(c.env).aspsps(country);
  return c.json({ country, banks: list.map((a) => ({ name: a.name, country: a.country, logo: a.logo ?? null, beta: !!a.beta })) });
});

/** POST /api/bank/connect {bank, country} -> {url}: open it to sign in at your bank. */
bankRoutes.post("/bank/connect", async (c) => {
  if (!c.env.API_TOKEN) return c.json({ error: NO_TOKEN }, 503);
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
route(bankRoutes, "post", "/bank/sync", { ids: [] }, (c) => recordJob(st(c).db, JOB.sync, () => syncNow(c.env)));

/** PATCH /api/bank/accounts/:uid {ledgerAccount, balanceAccount} -> where this bank account's rows and balance go. */
route(bankRoutes, "patch", "/bank/accounts/:uid", { ids: [], body: (b) => b ?? {} }, async (c, body) => {
  await setAccountTargets(st(c).db, c.req.param("uid") ?? "", body.ledgerAccount ?? null, body.balanceAccount ?? null);
  return { ok: true };
});

/** DELETE /api/bank/connections/:id -> stop reading this bank (also ends the consent at the bank). */
route(bankRoutes, "delete", "/bank/connections/:id", { ids: [] }, async (c) => {
  await removeConnection(st(c).db, ebReady(c.env) ? ebClient(c.env) : null, c.req.param("id") ?? "");
  return { ok: true };
});
