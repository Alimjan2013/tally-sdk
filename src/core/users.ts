/**
 * The people who use this tally. Every data row has an owner_id (src/core/db/migrations.ts), and Postgres
 * row-level security keeps each user to their own rows. A sign-in opens exactly one user's data (user_logins); one
 * nobody has seen before gets a new, empty user, never someone else's. The first user (the owner) has everything from
 * before there were users, and the API token.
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

/** The id of the user with this email (one they proved is theirs, or the operator gave), or null. For mail that comes in; a sign-in goes through userForLogin. */
export async function findUser(root: Db, email: string): Promise<string | null> {
  const [row] = await root.query<{ id: string }>("select id::text from users where email = $1 and kind <> 'demo'", [email.trim().toLowerCase()]);
  return row?.id ?? null;
}

/** A new person with an empty tally of their own, before they first sign in: an account with this email, verified, opens it (userForLogin). Someone already added keeps their id. */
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

/** The user this sign-in (the account's id at the auth provider) belongs to, or null. */
export async function userOfLogin(root: Db, loginId: string): Promise<string | null> {
  const [row] = await root.query<{ id: string }>("select user_id::text as id from user_logins where login_id = $1", [loginId]);
  return row?.id ?? null;
}

/** An account as the auth provider gives it (sessionUser in ./auth, or your own). */
export interface Account {
  /** Its id at the provider: this decides whose data it opens. */
  id: string;
  email?: string | null;
  /** Did the provider check that the email is theirs? An unchecked one is ignored: anyone can type it in. */
  emailVerified?: boolean;
  name?: string | null;
}

/**
 * The user a signed-in account works as. One seen before: always the same user. A new one: the person added with this
 * verified email who hasn't signed in yet (addUser), else a new user with an empty tally. Never anyone else's data.
 */
export async function userForLogin(root: Db, account: Account): Promise<string> {
  const login = account.id.trim();
  if (!login) throw new Error("An account needs an id.");
  const email = account.emailVerified && account.email ? account.email.trim().toLowerCase() : null;
  const [known] = await root.query<{ id: string; email: string | null }>("select u.id::text, u.email from user_logins l join users u on u.id = l.user_id where l.login_id = $1", [login]);
  if (known) {
    // Proved since they first came: receipts mailed from it are theirs now.
    if (email && !known.email) await root.query("update users set email = $2 where id = $1 and email is null and not exists (select 1 from users where email = $2)", [known.id, email]);
    return known.id;
  }
  const name = account.name?.trim() || account.email?.split("@")[0] || "";
  const out = await root.batch([
    // The app's first screen asks for many things at once: the first request makes the user, the others wait and find it.
    { text: "select pg_advisory_xact_lock(7461003, hashtext($1))", params: [email ?? login] },
    {
      text: `insert into user_logins (login_id, user_id)
             select $1, u.id from users u where u.email = $2 and u.kind = 'person' and not exists (select 1 from user_logins l where l.user_id = u.id)
             on conflict (login_id) do nothing`,
      params: [login, email],
    },
    {
      text: `with made as (
               insert into users (kind, name, email)
               select 'person', $3, case when exists (select 1 from users where email = $2) then null else $2 end
               where not exists (select 1 from user_logins where login_id = $1) returning id
             ) insert into user_logins (login_id, user_id) select $1, id from made`,
      params: [login, email, name],
    },
    { text: "select user_id::text as id from user_logins where login_id = $1", params: [login] },
  ]);
  return out[3]![0].id;
}

/** The user an app that keeps its own list of accounts says this one works as (SignIn's `ledger`): made empty when it isn't there yet. */
export async function openLedger(root: Db, ledger: string, account?: Pick<Account, "name" | "email">): Promise<string> {
  const [known] = await root.query("select 1 from users where id = $1", [ledger]);
  if (!known) await root.query("insert into users (id, kind, name) values ($1, 'person', $2) on conflict (id) do nothing", [ledger, account?.name?.trim() || account?.email?.split("@")[0] || ""]);
  return ledger;
}

/**
 * Says whose data a sign-in opens: the operator's step, for data that was there before its sign-in. A sign-in that
 * already opens a tally with something in it is refused, so nobody's data ends up out of reach; an empty one is replaced.
 * `email`: an address you know is theirs, so receipts mailed from it reach them although the provider never checked it.
 */
export async function linkLogin(root: Db, loginId: string, userId: string, email?: string): Promise<void> {
  if (!loginId.trim()) throw new Error("Which sign-in? Give the account's id.");
  const now = await userOfLogin(root, loginId);
  if (now && now !== userId) {
    const db = asUser(root, now);
    const [{ used }] = await db.query<{ used: boolean }>("select exists (select 1 from facts) or exists (select 1 from judgments) or exists (select 1 from things) or exists (select 1 from bank_connections) as used");
    if (used) throw new Error("That sign-in already has a tally of its own with data in it.");
  }
  await root.query("insert into user_logins (login_id, user_id) values ($1, $2) on conflict (login_id) do update set user_id = excluded.user_id", [loginId, userId]);
  if (email) await root.query("update users set email = $2 where id = $1", [userId, email.trim().toLowerCase()]);
}

/** Users whose data the scheduled jobs (bank sync, engine, checks, reports) look after: everyone but the demo. */
export async function activeUsers(root: Db): Promise<User[]> {
  return root.query<User>("select id::text, email, name, kind from users where kind <> 'demo' order by created_at, id");
}

/**
 * The demo account, ready to use: seeded if it has no rows. `reset` throws its rows away first
 * (deleting the user cascades through every table) and seeds it again: the nightly cron does this,
 * so whatever visitors change in the demo lasts a day at most. `atLeast`: only when it is this many hours old
 * (remaking it reads its rows back about twenty times, and the cron runs more than once a day).
 */
export async function prepareDemo(root: Db, reset = false, atLeast = 0) {
  if (reset) await root.transaction([{ text: "delete from users where id = $1 and created_at <= now() - $2 * interval '1 hour'", params: [DEMO_ID, atLeast] }]);
  await root.query("insert into users (id, kind, name) values ($1, 'demo', 'Demo') on conflict (id) do nothing", [DEMO_ID]);
  const db = asUser(root, DEMO_ID);
  const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from facts where type = 'bank'");
  return n ? { seeded: null } : { seeded: await seedDemo(db) };
}
