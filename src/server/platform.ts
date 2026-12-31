/**
 * What a platform gives tally, and all it gives. The SDK's own code knows nothing else of where it runs; an adapter
 * (./cloudflare, ./node, or one of yours) fills these in and passes `@is-ali/tally-sdk/testing`'s contract tests.
 *
 *   browser ── front ──┬── ledger (one per person: its own SQLite database, its own alarm)
 *                      └── event  (one per shared event, the same)
 *
 * The front knows who is calling and holds no money. It passes a request on to one ledger or one event, which is
 * the only thing that can open that database.
 */
import type { Db } from "../sqlite/db";

/** Something that answers requests: a Durable Object's stub, or a function in the same process. */
export interface Remote {
  fetch(req: Request): Promise<Response>;
}

/** Finds a ledger or a shared event by its id. The same id is always the same one, and only one of it runs at a time. */
export interface Host {
  ledger(id: string): Remote;
  event(id: string): Remote;
}

export interface FileInfo {
  key: string;
  size: number;
  /** Its content type. */
  type?: string;
  saved: Date;
}

/** Where photos, emails and backups are kept: an R2 bucket, a folder. Keys look like paths. */
export interface Files {
  put(key: string, data: ArrayBuffer | string, type: string): Promise<void>;
  get(key: string): Promise<(FileInfo & { body: ReadableStream | ArrayBuffer }) | null>;
  /** Every file whose key starts with this, by key. All of them: the adapter follows the pages. */
  list(prefix: string): Promise<FileInfo[]>;
  /** Gone, also when it never was there. */
  delete(key: string): Promise<void>;
}

/** What runs one ledger or one event. */
export interface Platform {
  db: Db;
  host: Host;
  /** Leave it out and photos and backups aren't kept. */
  files?: Files;
  /** Finish this after the answer is sent (`waitUntil`). It never rejects. */
  later(work: Promise<unknown>): void;
  /**
   * Call the ledger's `wake()` at this moment, also after a restart. There is one moment: a new one takes the old one's
   * place, and null takes it away. Too late or twice is fine, the ledger keeps what is due in its own database.
   */
  wakeAt(at: Date | null): Promise<void>;
}

/** What `createLedger` and `createEvent` make: the adapter passes requests to `fetch` and calls `wake` at the time asked for. */
export interface Unit extends Remote {
  wake(): Promise<void>;
}

/** Your settings and secrets, the same for every ledger. `docs/server.md` says what each is for. */
export interface Settings {
  /** The key of the AI model that reads receipts and files payments, and which model. Leave the key out and nothing is sent to one. */
  AI_API_KEY?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string;
  DECISIONS_MODEL?: string;
  /** AI calls one ledger may start a day. Default 100. */
  AI_CALLS_PER_DAY?: string;
  /** Receipt photos friends may have read a day, over all of one person's shared events. Default 30. */
  SHARE_SCANS_PER_DAY?: string;
  /** Enable Banking, for bank sync. */
  EB_APP_ID?: string;
  EB_PRIVATE_KEY?: string;
  /** The token for scripts, which opens the owner's ledger. It also signs the way back from the bank. */
  API_TOKEN?: string;
  /** The address people open. Default: the one a request came to. */
  APP_URL?: string;
  /** The address of the MCP server, e.g. https://money.example/mcp. Leave it out and there is none. */
  MCP_URL?: string;
  /** The address of your upload page. Leave it out and no AI can give out upload links. */
  UPLOAD_PAGE?: string;
  /** Origins of the shared-event page, comma-separated, for CORS on /share. */
  SHARE_ORIGINS?: string;
}

/**
 * The whole of what an adapter wires up (`@is-ali/tally-sdk/server`):
 *
 *   createLedger(id, platform, options): Unit   one person's ledger; `fetch` and `wake`
 *   createEvent(id, platform, options): Unit    one shared event; the same
 *   createFront(options): Front                 `fetch` for the public address, `mail` for receipts by email,
 *                                               `watch(ids)` once a day, so a ledger whose alarm got lost starts again
 *
 * Nothing is written for an id that was made up: an event answers 404 until its ledger has made it, and only a
 * signed-in front opens a ledger.
 */
export interface UnitOptions {
  settings: Settings;
  /** For tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}
