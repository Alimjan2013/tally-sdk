import { Hono } from "hono";
import { validateAccount } from "../../core/accounts";
import { SOURCES } from "../../sources";
import { st, type AppType } from "../context";
import { route } from "../route";
import { view } from "../views";

export const sourcesAccountsRoutes = new Hono<AppType>();

// ---------- Sources ----------

/** GET /api/sources -> the bank file formats tally reads. */
sourcesAccountsRoutes.get("/sources", (c) => c.json({ sources: SOURCES.map(({ id, label, account }) => ({ id, label, account })) }));

// ---------- Accounts ----------

/** GET /api/accounts -> the accounts table: name, share, joint, kind, which have a ledger / a balance. */
sourcesAccountsRoutes.get("/accounts", async (c) => {
  return c.json(await view(st(c), "accounts"));
});

/** POST /api/accounts  body: { name, currency?, kind?, share?, joint?, ledger?, source?, note?, pockets?, balanceAs? } -> adds or changes an account. */
route(sourcesAccountsRoutes, "post", "/accounts", { body: validateAccount }, async (c, account) => ({ account: await st(c).accounts.save(account) }));
