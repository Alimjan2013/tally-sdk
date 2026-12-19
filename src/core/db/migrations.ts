import type { MigrationFiles } from "./migrate";

/**
 * The schema, as SQL text inside the code, so any bundler (or plain Node/Bun) carries it with no file loading.
 * `0000_schema` is the whole schema (old migrations squashed). A change is a new key with the next number;
 * never edit one that has shipped. test/architecture.test.ts checks each is additive and records its version.
 */
export const MIGRATIONS: MigrationFiles = {
  "0000_schema": String.raw`-- tally's whole schema, in one file (stage 6, step 3: migrations 0001-0018 squashed; they are in git history).
-- A new database runs only this. A database that already ran the old migrations skips it (core/db/migrate.ts).
-- Later changes go in new numbered files after it.
--
-- The core model (core/project.ts, core/db/core.ts):
--   facts      what the outside world said: bank lines, documents, balance readings
--   judgments  every decision about a subject (a fact, a merchant, a person), with who made it; the newest decides
--   things     named things a user told tally about: accounts, people, events, categories, merchants, rules
-- plus users, bank connections, alerts, and two caches (monthly reports, daily net worth).
--
-- Many users share one database. Every data table has owner_id; row-level security keeps each user to their
-- own rows. Requests run as role tally_user with tally.user_id set for the transaction (core/db/client.ts asUser),
-- so a query that forgets to filter still can't see another user's rows, and inserts get the owner from the
-- column default. A new table needs owner_id, RLS with the owner_only policy and a grant to tally_user
-- (test/multi-user.test.ts checks every table).

create table if not exists schema_migrations (
  version    text primary key,
  applied_at timestamptz not null default now()
);

create table users (
  id         uuid primary key default gen_random_uuid(),
  email      text unique,
  name       text not null default '',
  kind       text not null default 'person' check (kind in ('owner', 'person', 'demo')),
  created_at timestamptz not null default now()
);
-- The first user (the API token and the first ALLOWED_EMAILS address) and the shared demo account. Both start empty.
insert into users (id, kind, name) values
  ('00000000-0000-4000-8000-000000000001', 'owner', 'Owner'),
  ('00000000-0000-4000-8000-00000000de00', 'demo', 'Demo')
on conflict (id) do nothing;

do $$ begin if not exists (select 1 from pg_roles where rolname = 'tally_user') then create role tally_user nologin; end if; end $$;
grant tally_user to current_user;
grant usage on schema public to tally_user;

create table facts (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  type        text not null check (type in ('bank', 'document', 'balance')),
  source      text not null default '',
  external_id text,
  account     text,
  date        date not null,
  amount      numeric,
  currency    text not null default 'EUR',
  data        jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index facts_external on facts (owner_id, type, external_id) where external_id is not null;
create index facts_date on facts (owner_id, type, date);

create table judgments (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  subject_type text not null check (subject_type in ('fact', 'merchant', 'person', 'thing')),
  subject_id   text not null,
  field        text not null,
  value        jsonb,
  by           text not null check (by in ('you', 'legacy', 'import', 'rule', 'transfer', 'history', 'model', 'receipt', 'settle', 'pairing', 'account')),
  confidence   numeric,
  reason       text not null default '',
  proposed     boolean not null default false,
  batch        uuid,
  created_at   timestamptz not null default now(),
  undone_at    timestamptz
);
create index judgments_subject on judgments (owner_id, subject_type, subject_id, field, created_at desc) where undone_at is null;
create index judgments_batch on judgments (batch) where batch is not null;

create table things (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  type       text not null check (type in ('account', 'person', 'event', 'category', 'merchant', 'rule')),
  key        text,
  name       text not null,
  data       jsonb not null default '{}'::jsonb,
  archived   boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index things_key on things (owner_id, type, key) where key is not null;

-- Bank sync (Enable Banking): one connection per bank you allowed, its accounts and where their rows go.
create table bank_connections (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  session_id    text not null unique,
  aspsp_name    text not null,
  aspsp_country text not null,
  valid_until   timestamptz,
  status        text not null default 'active',
  last_sync_at  timestamptz,
  last_error    text,
  created_at    timestamptz not null default now()
);

create table bank_accounts (
  uid             text primary key,
  owner_id        uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  connection_id   uuid not null references bank_connections (id) on delete cascade,
  name            text,
  iban            text,
  currency        text,
  ledger_account  text,
  balance_account text,
  synced_from     date,
  synced_until    date,
  balance         numeric,
  balance_at      timestamptz,
  created_at      timestamptz not null default now()
);

-- What the daily check found (balance gaps, stale balances, bank connections ending), shown in the Inbox.
create table alerts (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  kind        text not null,
  subject     text not null,
  ref         text not null default '',
  detail      jsonb not null default '{}'::jsonb,
  status      text not null default 'open' check (status in ('open', 'resolved', 'dismissed')),
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  times       integer not null default 1,
  resolved_at timestamptz
);
create unique index alerts_owner_key on alerts (owner_id, kind, subject, ref);
create index alerts_open on alerts (last_seen desc) where status = 'open';

-- Caches: the monthly report as sent, and net worth per day (both can be recomputed).
create table monthly_reports (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  month      text not null check (month ~ '^\d{4}-\d{2}$'),
  data       jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index monthly_reports_owner_month on monthly_reports (owner_id, month);

create table net_worth_daily (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  date       date not null,
  total_eur  numeric not null,
  accounts   jsonb not null,
  missing    text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index net_worth_owner_date on net_worth_daily (owner_id, date);

-- Row-level security on every data table.
do $$
declare t text;
begin
  foreach t in array array['facts', 'judgments', 'things', 'bank_connections', 'bank_accounts', 'alerts', 'monthly_reports', 'net_worth_daily'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy owner_only on %I to tally_user using (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid) with check (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid)', t);
    execute format('grant select, insert, update, delete on %I to tally_user', t);
  end loop;
end $$;

insert into schema_migrations (version) values ('0000_schema') on conflict do nothing;
`,
  "0001_read_model": String.raw`-- The read side (core/db/read-model.ts): the rows and reports as they now stand, saved after the
-- core changes, so a read is a lookup instead of loading and projecting the whole core.
-- Both tables can be dropped and rebuilt at any time; facts, judgments and things stay the truth.

-- One row per bank row, as project() makes it (data is the Txn). pos keeps the projected order.
create table read_rows (
  owner_id uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  id       uuid not null,
  pos      integer not null,
  month    text not null,
  date     date not null,
  data     jsonb not null,
  primary key (owner_id, id)
);
create index read_rows_owner_date on read_rows (owner_id, date desc, pos);

-- What the rows were built from (a stamp of facts, judgments and things) and the summary built with them.
create table read_state (
  owner_id uuid primary key default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  source   text not null,
  summary  jsonb not null,
  built_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['read_rows', 'read_state'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy owner_only on %I to tally_user using (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid) with check (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid)', t);
    execute format('grant select, insert, update, delete on %I to tally_user', t);
  end loop;
end $$;

-- The stamp (read-model.ts STAMP_SQL) watches updated_at: keep it right for every update, also hand-written SQL.
create or replace function touch_updated_at() returns trigger language plpgsql as $f$
begin
  new.updated_at := clock_timestamp();
  return new;
end $f$;
create trigger facts_touch before update on facts for each row execute function touch_updated_at();
create trigger things_touch before update on things for each row execute function touch_updated_at();

insert into schema_migrations (version) values ('0001_read_model') on conflict do nothing;
`,
  "0002_read_views": String.raw`-- Saved answers of the list reads (Inbox, balances, subscriptions, ...: worker/views.ts), each with the
-- stamp of the core and the day it was built for. Like read_rows: can be dropped at any time.
create table read_views (
  owner_id uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  name     text not null,
  source   text not null,
  data     jsonb not null,
  built_at timestamptz not null default now(),
  primary key (owner_id, name)
);
alter table read_views enable row level security;
create policy owner_only on read_views to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select, insert, update, delete on read_views to tally_user;

insert into schema_migrations (version) values ('0002_read_views') on conflict do nothing;
`,
  "0003_setting_things": String.raw`-- Settings are things too (type "setting", key = the setting): the first is your home currency (core/currency.ts).
alter table things drop constraint if exists things_type_check;
alter table things add constraint things_type_check check (type in ('account', 'person', 'event', 'category', 'merchant', 'rule', 'setting'));

insert into schema_migrations (version) values ('0003_setting_things') on conflict do nothing;
`,
};

