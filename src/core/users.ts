/**
 * The people who use this tally. Every data row has an owner_id (migrations/0000_schema.sql), and Postgres
 * row-level security keeps each user to their own rows. The owner is the first user: everything from
 * before there were users is theirs, and so are the API token and any sign-in that isn't another user's.
 */
import { asUser, DEMO_ID, OWNER_ID, type Db } from "./db/client";
import { seedDemo } from "./demo-seed";

export { DEMO_ID, OWNER_ID };

export interface User {
  id: string;
  email: string | null;
  name: string;
  kind: "owner" | "person" | "demo";
}

/**
 * The user id for a signed-in email: the user with that email, else the owner. So everyone in
 * ALLOWED_EMAILS sees the owner's data, as before there were users, until they are added as a
 * user of their own (addUser, POST /admin/users).
 */
export async function userIdForEmail(root: Db, email: string): Promise<string> {
  const [row] = await root.query<{ id: string }>("select id::text from users where email = $1 and kind = 'person'", [email.toLowerCase()]);
  return row?.id ?? OWNER_ID;
}

/** A new person with an empty tally of their own. They also need to be in ALLOWED_EMAILS to sign in. */
export async function addUser(root: Db, email: string, name = ""): Promise<User> {
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(e)) throw new Error("That isn't an email address.");
  const [row] = await root.query<User>(
    `insert into users (email, name, kind) values ($1, $2, 'person')
     on conflict (email) do update set name = coalesce(nullif(excluded.name, ''), users.name) returning id::text, email, name, kind`,
    [e, name || e.split("@")[0]],
  );
  return row!;
}

/** Users whose data the scheduled jobs (bank sync, engine, checks, reports) look after: everyone but the demo. */
export async function activeUsers(root: Db): Promise<User[]> {
  return root.query<User>("select id::text, email, name, kind from users where kind <> 'demo' order by created_at, id");
}

/**
 * The demo account, ready to use: seeded if it has no rows. `reset` throws its rows away first
 * (deleting the user cascades through every table) and seeds it again: the nightly cron does this,
 * so whatever visitors change in the demo lasts a day at most.
 */
export async function prepareDemo(root: Db, reset = false) {
  if (reset) await root.transaction([{ text: "delete from users where id = $1", params: [DEMO_ID] }]);
  await root.query("insert into users (id, kind, name) values ($1, 'demo', 'Demo') on conflict (id) do nothing", [DEMO_ID]);
  const db = asUser(root, DEMO_ID);
  const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from facts where type = 'bank'");
  return n ? { seeded: null } : { seeded: await seedDemo(db) };
}

/** Whose receipt an email is: an account's own sign-in address (the owner is matched by RECEIPT_SENDERS before this). */
export async function userIdForSender(root: Db, address: string): Promise<string | null> {
  const [row] = await root.query<{ id: string }>("select id::text from users where kind = 'person' and email = $1", [address]);
  return row?.id ?? null;
}
