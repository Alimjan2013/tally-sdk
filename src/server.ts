/**
 * @is-ali/tally-sdk/server: the Worker. `createWorker()` returns the fetch, email and scheduled
 * handlers: the JSON API at /api, sign-in, the self-migrating schema, imports, bank sync, cron jobs
 * and the receipt email address. Not for the browser.
 */
export { createWorker, type Mirror, type WorkerEnv, type WorkerOptions } from "./worker/entry";
