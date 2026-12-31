/** Made-up accounts. A file of its own: the entry of a Worker may export nothing but handlers and classes. */
import type { SignIn } from "../../../src/auth";

export const OWNER = "00000000-0000-4000-8000-000000000001";
/** The ledger of a made-up account: always the same for one name of up to six letters. */
export const ledgerOf = (name: string) => `11111111-1111-4111-8111-${[...name].map((c) => c.charCodeAt(0).toString(16)).join("").padStart(12, "0")}`;

/** "session=ann" is ann. */
export const byCookie: SignIn = {
  async session(req) {
    const name = /session=(\w{1,6})/.exec(req.headers.get("cookie") ?? "")?.[1];
    return name ? { user: { id: name, email: `${name}@x.test`, emailVerified: true, name }, ledger: ledgerOf(name) } : null;
  },
};
