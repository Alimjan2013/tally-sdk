/**
 * @is-ali/tally-sdk/server: the JSON API, sign-in, bank sync, jobs, shared events and the MCP server, on any platform.
 * It speaks the web's own Request and Response and gets everything else through `Platform` (platform.ts). An adapter
 * (../cloudflare, ../node, or yours) runs it:
 *
 *   createFront(options)                 the public address: who is calling, and which ledger or event that opens
 *   createLedger(id, platform, options)  one person's ledger
 *   createEvent(id, platform, options)   one shared event
 */
export { createFront, type Front, type FrontOptions, type Mailed } from "./front";
export { createLedger } from "./ledger";
export { createEvent } from "./event";
export { DEMO, type FileInfo, type Files, type Host, type Mirror, type Platform, type Remote, type Settings, type Unit, type UnitOptions } from "./platform";
/** Who receives what the AI model reads, for your privacy page. */
export { aiProvider } from "../core/ai";
/** The model step's asker, also for createTally({ ask }). */
export { aiAsker } from "../core/engine/engine";
