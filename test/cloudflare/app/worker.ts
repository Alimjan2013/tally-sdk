/** The smallest app on Cloudflare: all of tally. In the tests with made-up accounts, in the trial with a secret token only. */
import { onCloudflare, type Bindings } from "../../../src/cloudflare";
import { byCookie, OWNER } from "./accounts";

const tally = onCloudflare<Bindings & { TOKEN?: string }>((env) => ({
  settings: { API_TOKEN: env.TOKEN ?? "t" },
  signIn: env.TOKEN ? undefined : byCookie,
  owner: OWNER,
  ledgers: async () => [OWNER],
  place: "eu",
}));
export class Ledger extends tally.Ledger {}
export class Event extends tally.Event {}
export default tally.worker;
