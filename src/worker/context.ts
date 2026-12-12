import { HTTPException } from "hono/http-exception";
import type { AuthEnv, Who } from "./auth";
import { storeFor, usesStore, type StoreEnv } from "../core/store-env";
import type { NeonStore } from "../core/db/neon-store";
import type { EbEnv } from "../core/bank/enable-banking";

export type Env = StoreEnv & AuthEnv & EbEnv & {
  /** R2: backups, and the original receipt photos, PDFs and emails (documents/…). */
  BACKUPS?: R2Bucket;
  APP_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  DECISIONS_MODEL?: string;
  OPENAI_ASK_MODEL?: string;
};

/** The Hono generic shared by the app and every route module. */
export type AppType = { Bindings: Env; Variables: { demo: boolean; store: NeonStore; who: Who } };

/** The data store (Neon). Only outside demo mode. */
export const st = (c: { get: (k: "store") => NeonStore }) => c.get("store");

export const MONTH = /^\d{4}-\d{2}$/;

export const today = () => new Date().toISOString().slice(0, 10);
export const engineStore = (env: Env) => {
  if (!usesStore(env)) throw new HTTPException(409, { message: "The Inbox needs the Neon store." });
  return storeFor(env);
};

export const UUID_RE = /^[0-9a-f-]{36}$/i;

export const fail = (c: any, e: unknown) => {
  if (e instanceof HTTPException) throw e;
  return c.json({ error: (e as Error).message }, 400);
};
