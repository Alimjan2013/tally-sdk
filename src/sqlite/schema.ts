/**
 * What is in the database of one ledger, and of one shared event. Each entry of a list is one step, run once and in
 * order when a database is opened (migrate.ts). A change is a new step at the end; never edit one that has shipped.
 *
 * Tables are strict: a value of the wrong type is refused, not kept. Ids are text, times ISO 8601 text in UTC, days "YYYY-MM-DD", true and false 1 and 0, and `data`, `value` and the like JSON.
 */
export type Schema = readonly (readonly string[])[];

const BY = ["you", "legacy", "import", "rule", "transfer", "history", "model", "receipt", "settle", "pairing", "account", "group"];
const list = (values: string[]) => values.map((v) => `'${v}'`).join(", ");

export const LEDGER: Schema = [
  [
    // One row. The version goes up with every change of the books: what was worked out at one version holds until the next.
    "create table ledger (one integer primary key check (one = 1), version integer not null) strict",
    "insert into ledger (one, version) values (1, 1)",

    // The books (core/project.ts). facts: what the outside world said. judgments: every decision about them, the newest
    // decides, `seq` is their order. things: what you told tally about.
    `create table facts (
      seq integer primary key autoincrement,
      id text not null unique,
      type text not null check (type in ('bank', 'document', 'balance')),
      source text not null,
      external_id text,
      account text,
      date text not null,
      amount real,
      currency text not null,
      data text not null,
      created_at text not null
    ) strict`,
    "create unique index facts_external on facts (type, external_id) where external_id is not null",
    `create table judgments (
      seq integer primary key autoincrement,
      id text not null unique,
      subject_type text not null check (subject_type in ('fact', 'merchant', 'person', 'thing')),
      subject_id text not null,
      field text not null,
      value text not null,
      by text not null check (by in (${list(BY)})),
      confidence real,
      reason text not null,
      proposed integer not null check (proposed in (0, 1)),
      batch text,
      created_at text not null,
      undone_at text
    ) strict`,
    "create index judgments_batch on judgments (batch) where batch is not null",
    // A payment is lent to, or paid back by, one person: two runs at once can't book it twice.
    `create unique index judgments_one_person_per_row on judgments (json_extract(value, '$.txn'))
      where field = 'debt' and undone_at is null and proposed = 0 and json_extract(value, '$.txn') is not null and json_extract(value, '$.kind') in ('repaid', 'lent')`,
    `create table things (
      seq integer primary key autoincrement,
      id text not null unique,
      type text not null check (type in ('account', 'person', 'event', 'category', 'merchant', 'rule', 'setting')),
      key text,
      name text not null,
      data text not null,
      archived integer not null check (archived in (0, 1))
    ) strict`,
    "create unique index things_key on things (type, key) where key is not null",

    // Bank sync: one connection per bank you allowed, its accounts and where their lines go.
    `create table bank_connections (
      id text primary key,
      session_id text not null unique,
      aspsp_name text not null,
      aspsp_country text not null,
      valid_until text,
      status text not null default 'active',
      last_sync_at text,
      last_error text,
      created_at text not null
    ) strict`,
    `create table bank_accounts (
      uid text primary key,
      connection_id text not null references bank_connections (id) on delete cascade,
      name text,
      iban text,
      currency text,
      ledger_account text,
      balance_account text,
      synced_from text,
      synced_until text,
      balance real,
      balance_at text,
      created_at text not null
    ) strict`,

    // What the checks found, shown in the Inbox.
    `create table alerts (
      id text primary key,
      kind text not null,
      subject text not null,
      ref text not null,
      detail text not null,
      status text not null check (status in ('open', 'resolved', 'dismissed')),
      first_seen text not null,
      last_seen text not null,
      times integer not null default 1,
      resolved_at text,
      unique (kind, subject, ref)
    ) strict`,

    // The AIs you connected: what each may do, what it proposed, what it changed with what takes it back, and the upload links it gave out.
    "create table ai_apps (client text primary key check (client <> ''), access text not null check (access in ('read', 'edit', 'off')), first_used text not null, last_used text) strict",
    "create table ai_proposals (id text primary key, client text not null, tool text not null, why text not null, input text not null, shown text not null, change_id text, created_at text not null) strict",
    "create table ai_changes (id text primary key, client text not null, tool text not null, why text not null, did text not null, trace text not null, at text not null, undone_at text) strict",
    "create index ai_changes_recent on ai_changes (at)",
    "create table upload_links (id text primary key, token_hash text not null unique, client text not null, why text not null, created_at text not null, expires_at text not null, used_at text, calls integer not null default 0) strict",
    // Calls to the AI model each day, by what they were for: the daily allowance counts them.
    "create table ai_calls (day text not null, what text not null, n integer not null, primary key (day, what)) strict",

    // The events you share, and what their page was last told about them (server/shared-events.ts). The rest is in the event's own database.
    "create table shared_events (event_id text primary key, told text) strict",
    // What this ledger does by itself and when it is due next (server/jobs.ts).
    "create table jobs (name text primary key, due_at text not null, tries integer not null default 0, last_ok_at text, last_error text) strict",
  ],
];

export const EVENT: Schema = [
  [
    // One row: whose event it is, and what its page says about it. `closed_at`: the owner deleted it.
    `create table event (
      one integer primary key check (one = 1),
      ledger text not null,
      name text not null,
      starts text,
      ends text,
      notes text not null default '',
      currency text not null,
      closed_at text
    ) strict`,
    `create table members (
      seq integer primary key autoincrement,
      id text not null unique,
      name text not null check (length(name) between 1 and 60),
      is_owner integer not null default 0 check (is_owner in (0, 1)),
      person_id text,
      left_at text,
      created_at text not null
    ) strict`,
    "create unique index members_owner on members (is_owner) where is_owner = 1",
    // fact_id: the owner's bank line this is. A line is one cost or one payment.
    `create table costs (
      seq integer primary key autoincrement,
      id text not null unique,
      title text not null check (length(title) between 1 and 80),
      cents integer not null check (cents > 0 and cents <= 100000000),
      paid_by text not null references members (id) on delete restrict,
      split text not null,
      date text not null,
      fact_id text,
      added_by text references members (id) on delete set null,
      deleted_at text,
      created_at text not null
    ) strict`,
    "create unique index costs_fact on costs (fact_id) where fact_id is not null and deleted_at is null",
    `create table payments (
      seq integer primary key autoincrement,
      id text not null unique,
      from_member text not null references members (id) on delete restrict,
      to_member text not null references members (id) on delete restrict,
      cents integer not null check (cents > 0 and cents <= 100000000),
      fact_id text,
      added_by text references members (id) on delete set null,
      deleted_at text,
      created_at text not null
    ) strict`,
    "create unique index payments_fact on payments (fact_id) where fact_id is not null and deleted_at is null",
    // Every change anyone made, for the history on the page.
    "create table log (seq integer primary key autoincrement, member_id text, action text not null, data text not null, at text not null) strict",
    "create index log_at on log (at)",
    `create table links (
      token_hash text primary key,
      can_edit integer not null check (can_edit in (0, 1)),
      scans_per_week integer not null check (scans_per_week between 0 and 100),
      expires_at text,
      revoked_at text,
      created_at text not null
    ) strict`,
    // Receipts read by the AI model from a link; the photo is never kept.
    "create table scans (token_hash text not null, at text not null) strict",
    "create index scans_link on scans (token_hash, at)",
  ],
];
