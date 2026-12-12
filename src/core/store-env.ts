/** The data store from the Worker's settings: Neon Postgres at DATABASE_URL (secret), seen as one user. */
import { asUser, neonDb } from "./db/client";
import { neonStore } from "./db/neon-store";

export interface StoreEnv {
  /** Neon connection string (secret). */
  DATABASE_URL?: string;
  /** Whose data this request or job works on (set by the Worker per request and per cron run, never a secret). */
  TALLY_USER_ID?: string;
}

/** True when there is a database to use. */
export const usesStore = (env: StoreEnv) => !!env.DATABASE_URL;

/** The settings for work done as one user (a copy: the Worker's env is shared between requests). */
export const forUser = <E extends StoreEnv>(env: E, userId: string): E => ({ ...env, TALLY_USER_ID: userId });

/** The database as this env's user sees it: only their rows (row-level security). Throws without a user. */
export const dbFor = (env: StoreEnv) => {
  if (!env.TALLY_USER_ID) throw new Error("No user for this database call.");
  return asUser(neonDb(env.DATABASE_URL!), env.TALLY_USER_ID);
};

/** The whole database, every user: only for migrations, the users table, backups and the demo reset. */
export const rootDb = (env: StoreEnv) => neonDb(env.DATABASE_URL!);

export const storeFor = (env: StoreEnv) => neonStore(dbFor(env));
