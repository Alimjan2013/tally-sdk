/** The trial's way back: older code that knows nothing of ledgers, but still names their classes so Cloudflare keeps them. */
import { DurableObject } from "cloudflare:workers";
export class Ledger extends DurableObject {}
export class Event extends DurableObject {}
export default { fetch: () => Response.json({ older: true }) };
