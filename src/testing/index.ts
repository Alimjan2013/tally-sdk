/**
 * @is-ali/tally-sdk/testing: what every platform has to do the same. An adapter of your own (a `Db`, `Files`, a `Host`,
 * or a whole `Store`) is right when these pass. They need no test runner: each case has a name and a `run` that throws.
 *
 *   for (const c of dbContract(() => myDb())) it(c.name, c.run);
 */
export { storeContract } from "./store";
export { dbContract } from "./db";
export { filesContract } from "./files";
export { contractUnit, hostContract, type HostUnderTest } from "./host";
export type { Case } from "./check";
