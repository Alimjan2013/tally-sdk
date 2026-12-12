/**
 * @is-ali/tally-sdk/server: the Worker side. The JSON API, sign-in, schema, imports, bank sync,
 * cron jobs and receipt email. Not for the browser (database, AI and Node-style imports).
 */
export { default as api, userIdOf, withLink } from "./worker/api";
export { requireAuth, type AuthEnv } from "./worker/auth";
export { checksNow, importRaw, pipelineNow, syncNow } from "./worker/ingest";
export { ensureDemo, ensureSchema } from "./worker/migrate";

export { JOB, recordJob } from "./core/alerts";
export { ebClient, ebReady, type EbEnv } from "./core/bank/enable-banking";
export { readState, saveSession } from "./core/bank/sync";
export { backupNeon } from "./core/db/backup";
export { monthlyReportCron, recordNetWorth } from "./core/db/reports";
export { buildReply, htmlToText, isForwardingConfirmation, parseEmail, plain, replyReferences, replyText, senderAllowed, type EmailEnv } from "./core/email";
export { trySaveFiles } from "./core/files";
export { daysBefore } from "./core/importer";
export { BANKS, parseStatement, type Bank } from "./core/parsers/index";
export { parseSharedBy, readReceipt } from "./core/receipts";
export { dbFor, forUser, rootDb, storeFor, usesStore, type StoreEnv } from "./core/store-env";
export { activeUsers, addUser, OWNER_ID, userIdForSender } from "./core/users";
export { getSource } from "./sources/index";
