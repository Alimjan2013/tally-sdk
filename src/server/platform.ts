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
import type { Store } from "../core/store";
import type { Db } from "../sqlite/db";

/** Something that answers requests: a Durable Object's stub, or a function in the same process. */
export interface Remote {
  fetch(req: Request): Promise<Response>;
}

/**
 * Finds a ledger or a shared event by its id (a lower-case UUID: links and file keys carry it).
 * The same id is always the same one, and only one of it runs at a time.
 */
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
   * place, and null takes it away. Too late or twice is fine, the ledger keeps what is due in its own database. It has to
   * outlast a restart: an adapter without alarms writes it down outside this database.
   */
  wakeAt(at: Date | null): Promise<void>;
}

/**
 * What `createLedger` and `createEvent` make: the adapter passes requests to `fetch` and calls `wake` at the time asked for.
 * Both plan the next `wakeAt` again from what is due. `wake` throws only when the database does: call it again a little later.
 */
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
  /** Your own address, when the server sees another one in a request (behind a proxy): writes from any other origin are refused. */
  PUBLIC_ORIGIN?: string;
  /** The address of the MCP server, e.g. https://money.example/mcp. Leave it out and there is none. */
  MCP_URL?: string;
  /** The address of your upload page. Leave it out and no AI can give out upload links. */
  UPLOAD_PAGE?: string;
  /** Your pages of one person and one payment, up to the code or id: "https://money.example/people/", "https://money.example/payments?id=". An AI links to them. */
  PERSON_PAGE?: string;
  PAYMENT_PAGE?: string;
  /** Origins of the shared-event page, comma-separated, for CORS on /share. */
  SHARE_ORIGINS?: string;
}

/** The made-up household of `?demo=1`: a ledger like any other, with none of the settings, filled again every day. */
export const DEMO = "00000000-0000-4000-8000-00000000de00";

/** An optional copy of one ledger somewhere else, once a week (`mirrorToNotion` of the notion-mirror plugin). */
export interface Mirror {
  /** The ledger it copies. The others have none. */
  ledger: string;
  run(store: Store, opts: { dryRun?: boolean; maxWrites?: number }): Promise<{ writes: number; done: boolean; tables: Record<string, any> }>;
}

/**
 * For `createLedger(id, platform, options)` and `createEvent(id, platform, options)`. An adapter passes them on as they are.
 * Nothing is written for an id that was made up: an event answers 404 until its ledger has made it, and only the front,
 * which knows who is calling, opens a ledger.
 */
export interface UnitOptions {
  settings: Settings;
  mirror?: Mirror;
  /** The card an AI's chat shows for a change (MCP Apps): one HTML file with everything in it. Without it a chat shows text only. */
  mcpChangeView?: string;
  /** Asked before each AI call, after the ledger's own allowance: an allowance for all ledgers together is yours to keep. */
  mayCallAi?(ledger: string): Promise<boolean>;
  /** For tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}
