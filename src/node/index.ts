/**
 * @is-ali/tally-sdk/node: tally on your own computer or server, in Node (22.13 or newer) or Bun. No database to install.
 *
 *   const folder = openFolder("./my-money");
 *   const tally = createTally({ store: await folder.store("00000000-0000-4000-8000-000000000001") });
 *
 * With the JSON API, bank sync, shared events, MCP and backups:
 *
 *   const server = openServer("./my-money", { settings: { API_TOKEN }, owner: "00000000-0000-4000-8000-000000000001" });
 *   Bun.serve({ fetch: server.fetch });
 */
export { nodeDb } from "./db";
export { folderFiles } from "./files";
export { openFolder, type Folder, type Kind, type MakeUnit } from "./folder";
export { restoreCopy } from "./restore";
export { openServer, type Server } from "./server";
