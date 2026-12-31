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
  "0004_groups": String.raw`-- Shared events (core/group-split.ts, core/db/groups.ts): friends add their own costs to one event through a
-- link, with no account. Kept apart from facts/judgments/things on purpose: a friend's cost is never a bank
-- row, so nothing here can reach the ledger, reports or the read side; and a friend's write doesn't touch
-- the owner's data version. The owner's own money still comes only from bank rows (group_costs.fact_id).
--
-- Who can see what:
--   tally_user  (the owner, as everywhere): owner_only, every row of their events.
--   tally_guest (someone with a share link): only rows of the one event the link opened (tally.event_id),
--               never event_links, never any other table. A request finds its owner and event only through
--               resolve_share(token hash), a security definer function that returns those and nothing else.

create table group_members (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  event_id   uuid not null,
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(name) between 1 and 60),
  is_owner   boolean not null default false,
  person_id  uuid,
  left_at    timestamptz,
  pos        integer not null default 0,
  created_at timestamptz not null default now()
);
create index group_members_event on group_members (owner_id, event_id, pos);

create table group_costs (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  event_id   uuid not null,
  id         uuid primary key default gen_random_uuid(),
  title      text not null check (length(title) between 1 and 80),
  cents      integer not null check (cents > 0 and cents <= 100000000),
  paid_by    uuid not null references group_members (id) on delete restrict,
  split      jsonb not null,
  date       date not null default current_date,
  fact_id    uuid,
  added_by   uuid references group_members (id) on delete set null,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index group_costs_event on group_costs (owner_id, event_id);

create table group_payments (
  owner_id    uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  event_id    uuid not null,
  id          uuid primary key default gen_random_uuid(),
  from_member uuid not null references group_members (id) on delete restrict,
  to_member   uuid not null references group_members (id) on delete restrict,
  cents       integer not null check (cents > 0 and cents <= 100000000),
  fact_id     uuid,
  added_by    uuid references group_members (id) on delete set null,
  deleted_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index group_payments_event on group_payments (owner_id, event_id);

-- Every change anyone made, for the history on the page and for undo by the owner.
create table group_log (
  owner_id  uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  event_id  uuid not null,
  id        bigint generated always as identity primary key,
  member_id uuid,
  action    text not null,
  data      jsonb not null default '{}'::jsonb,
  at        timestamptz not null default now()
);
create index group_log_event on group_log (owner_id, event_id, at desc);

create table event_links (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  event_id   uuid not null,
  token_hash text primary key,
  can_edit   boolean not null default true,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index event_links_event on event_links (owner_id, event_id);

do $$ begin if not exists (select 1 from pg_roles where rolname = 'tally_guest') then create role tally_guest nologin; end if; end $$;
grant tally_guest to current_user;
grant usage on schema public to tally_guest;

do $$
declare t text;
begin
  foreach t in array array['group_members', 'group_costs', 'group_payments', 'group_log', 'event_links'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy owner_only on %I to tally_user using (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid) with check (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid)', t);
    execute format('grant select, insert, update, delete on %I to tally_user', t);
  end loop;
  foreach t in array array['group_members', 'group_costs', 'group_payments', 'group_log'] loop
    execute format('create policy one_event on %I to tally_guest using (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid and event_id = nullif(current_setting(''tally.event_id'', true), '''')::uuid) with check (owner_id = nullif(current_setting(''tally.user_id'', true), '''')::uuid and event_id = nullif(current_setting(''tally.event_id'', true), '''')::uuid)', t);
  end loop;
end $$;
grant select, insert, update on group_members, group_costs, group_payments to tally_guest;
grant select, insert on group_log to tally_guest;
grant usage on all sequences in schema public to tally_guest;

-- A share link's owner and event, plus what the page shows about the event (name, dates, notes, currency).
-- Only for a link that is not revoked or expired. Security definer: it reads event_links and the event
-- thing without RLS, and returns nothing else.
create or replace function resolve_share(hash text)
returns table (owner_id uuid, event_id uuid, can_edit boolean, name text, data jsonb, currency text)
language sql stable security definer set search_path = public as $f$
  select l.owner_id, l.event_id, l.can_edit and not coalesce((t.data ->> 'locked')::boolean, false), t.name, t.data,
         coalesce((select s.data ->> 'value' from things s where s.owner_id = l.owner_id and s.type = 'setting' and s.key = 'currency' and not s.archived limit 1), 'EUR')
  from event_links l
  join things t on t.id = l.event_id and t.owner_id = l.owner_id and t.type = 'event' and not t.archived
  where l.token_hash = hash and l.revoked_at is null and (l.expires_at is null or l.expires_at > now())
$f$;
revoke all on function resolve_share(text) from public;
grant execute on function resolve_share(text) to tally_guest;

insert into schema_migrations (version) values ('0004_groups') on conflict do nothing;
`,
  "0005_group_rows": String.raw`-- The engine's "group" step (core/steps/groups.ts) judges bank rows that are part of a shared event.
alter table judgments drop constraint if exists judgments_by_check;
alter table judgments add constraint judgments_by_check check (by in ('you', 'legacy', 'import', 'rule', 'transfer', 'history', 'model', 'receipt', 'settle', 'pairing', 'account', 'group'));
-- A bank row is at most one cost and one payment.
create unique index if not exists group_costs_fact on group_costs (owner_id, fact_id) where fact_id is not null and deleted_at is null;
create unique index if not exists group_payments_fact on group_payments (owner_id, fact_id) where fact_id is not null and deleted_at is null;

insert into schema_migrations (version) values ('0005_group_rows') on conflict do nothing;
`,
  "0006_guest_limits": String.raw`-- What a link's guest can write is limited in the database too, not only in routes/share.ts.
-- 1. Only the columns the page uses: never is_owner, person_id or fact_id (the owner's link to people and bank rows).
revoke insert, update on group_members, group_costs, group_payments from tally_guest;
grant insert (event_id, id, name, pos) on group_members to tally_guest;
grant update (name) on group_members to tally_guest;
grant insert (event_id, id, title, cents, paid_by, split, date, added_by) on group_costs to tally_guest;
grant update (title, cents, paid_by, split, date, deleted_at, updated_at) on group_costs to tally_guest;
grant insert (event_id, id, from_member, to_member, cents, added_by) on group_payments to tally_guest;
grant update (deleted_at) on group_payments to tally_guest;
-- 2. A cost or payment that is the owner's bank row is read-only for a guest.
create policy guest_not_bank on group_costs as restrictive for update to tally_guest using (fact_id is null);
create policy guest_not_bank on group_payments as restrictive for update to tally_guest using (fact_id is null);
-- 3. Who paid, and who paid whom, are members of the same event (a foreign key doesn't see row-level security).
alter table group_members add constraint group_members_event_id unique (event_id, id);
alter table group_costs add constraint group_costs_payer_event foreign key (event_id, paid_by) references group_members (event_id, id) on delete restrict;
alter table group_payments add constraint group_payments_from_event foreign key (event_id, from_member) references group_members (event_id, id) on delete restrict;
alter table group_payments add constraint group_payments_to_event foreign key (event_id, to_member) references group_members (event_id, id) on delete restrict;

insert into schema_migrations (version) values ('0006_guest_limits') on conflict do nothing;
`,
  "0007_share_scans": String.raw`-- Receipt scans from a share link (routes/share.ts): each one is an OpenAI call anyone holding the link can start,
-- so every link has a weekly allowance and every owner a daily one. Scans are counted here; the photo is never kept.
alter table event_links add column scans_per_week integer not null default 10 check (scans_per_week between 0 and 100);
create table share_scans (
  owner_id   uuid not null references users (id) on delete cascade,
  event_id   uuid not null,
  token_hash text not null,
  at         timestamptz not null default now()
);
create index share_scans_link on share_scans (token_hash, at);
create index share_scans_owner on share_scans (owner_id, at);
alter table share_scans enable row level security;
create policy owner_only on share_scans to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select on share_scans to tally_user;

-- Take one scan from the link's week and the owner's day, or say no. The link row is locked while counting, so
-- two scans at once can't both take the last one. A closed, revoked or expired link gets none.
create or replace function use_share_scan(hash text, owner_per_day integer)
returns table (allowed boolean, used integer, per_week integer)
language plpgsql volatile security definer set search_path = public as $f$
declare l event_links%rowtype; n integer; d integer;
begin
  select * into l from event_links where token_hash = hash and revoked_at is null and (expires_at is null or expires_at > now()) and can_edit for update;
  if not found then return query select false, 0, 0; return; end if;
  select count(*) into n from share_scans s where s.token_hash = hash and s.at > now() - interval '7 days';
  select count(*) into d from share_scans s where s.owner_id = l.owner_id and s.at > now() - interval '1 day';
  if n >= l.scans_per_week or d >= owner_per_day then return query select false, n, l.scans_per_week; return; end if;
  insert into share_scans (owner_id, event_id, token_hash) values (l.owner_id, l.event_id, hash);
  return query select true, n + 1, l.scans_per_week;
end
$f$;
-- How many scans the link has left this week (for the page).
create or replace function share_scans_left(hash text)
returns integer
language sql stable security definer set search_path = public as $f$
  select greatest(0, l.scans_per_week - (select count(*)::integer from share_scans s where s.token_hash = hash and s.at > now() - interval '7 days'))
  from event_links l where l.token_hash = hash
$f$;
revoke all on function use_share_scan(text, integer) from public;
revoke all on function share_scans_left(text) from public;
grant execute on function use_share_scan(text, integer) to tally_guest;
grant execute on function share_scans_left(text) to tally_guest;

insert into schema_migrations (version) values ('0007_share_scans') on conflict do nothing;
`,
  "0008_one_person_per_row": String.raw`-- A payment is lent to, or paid back by, one person: two runs at once can't book it twice (core/db/postgres-store.ts).
-- Older doubles are taken back first; the newest stays, as the projection would have it.
update judgments j set undone_at = clock_timestamp()
where j.field = 'debt' and j.undone_at is null and not j.proposed and j.value->>'txn' is not null and j.value->>'kind' in ('repaid', 'lent')
  and exists (
    select 1 from judgments n
    where n.owner_id = j.owner_id and n.field = 'debt' and n.undone_at is null and not n.proposed
      and n.value->>'txn' = j.value->>'txn' and n.value->>'kind' in ('repaid', 'lent')
      and (n.created_at, n.id) > (j.created_at, j.id)
  );
create unique index if not exists judgments_one_person_per_row on judgments (owner_id, (value->>'txn'))
  where field = 'debt' and undone_at is null and not proposed and value->>'txn' is not null and value->>'kind' in ('repaid', 'lent');

insert into schema_migrations (version) values ('0008_one_person_per_row') on conflict do nothing;
`,
  "0009_logins": String.raw`-- Which sign-in opens which user's data. A sign-in is the account's id at the auth provider, never its email: an email
-- can be typed in by anyone, or change hands. One user may have several sign-ins; a sign-in has exactly one user.
-- Like users, no tally_user or tally_guest may read it.
create table user_logins (
  login_id   text primary key check (login_id <> ''),
  user_id    uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index user_logins_user on user_logins (user_id);

insert into schema_migrations (version) values ('0009_logins') on conflict do nothing;
`,
  "0010_ai_calls": String.raw`-- Anyone who signs in can start a call to the AI model, on the key of whoever runs this tally. So each user has a daily
-- allowance, and all of them together another. The first user is outside the shared one: it is their key, and other
-- people using it up must not stop them. Only use_ai_call counts: a user can read their number, not change it.
create table ai_calls (
  owner_id uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  day      date not null default current_date,
  n        integer not null default 0,
  primary key (owner_id, day)
);
create index ai_calls_day on ai_calls (day);
alter table ai_calls enable row level security;
create policy owner_only on ai_calls to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select on ai_calls to tally_user;

-- Take one call from today's allowances, or say no. Security definer: the total is over every user.
create or replace function use_ai_call(per_user integer, everyone integer)
returns boolean
language plpgsql volatile security definer set search_path = public as $f$
declare me uuid := nullif(current_setting('tally.user_id', true), '')::uuid; mine integer; others integer; first boolean;
begin
  if me is null then return false; end if;
  -- One at a time, so two calls at once can't both take the last one.
  perform pg_advisory_xact_lock(7461002);
  select u.kind = 'owner' into first from users u where u.id = me;
  select coalesce(sum(a.n) filter (where u.kind <> 'owner'), 0), coalesce(sum(a.n) filter (where a.owner_id = me), 0) into others, mine
    from ai_calls a join users u on u.id = a.owner_id where a.day = current_date;
  if mine >= per_user or (not first and others >= everyone) then return false; end if;
  insert into ai_calls (owner_id, day, n) values (me, current_date, 1) on conflict (owner_id, day) do update set n = ai_calls.n + 1;
  return true;
end
$f$;
revoke all on function use_ai_call(integer, integer) from public;
grant execute on function use_ai_call(integer, integer) to tally_user;

insert into schema_migrations (version) values ('0010_ai_calls') on conflict do nothing;
`,
  "0011_guest_edit": String.raw`-- A cost a guest changed is no longer the owner's own words, so the guest's change also says who wrote it down.
grant update (added_by) on group_costs to tally_guest;

insert into schema_migrations (version) values ('0011_guest_edit') on conflict do nothing;
`,
  "0012_ai_apps": String.raw`-- The AIs a user connected over MCP, what each may do, and what they changed with what takes it back.
create table ai_apps (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  client     text not null check (client <> ''),
  access     text not null default 'read' check (access in ('read', 'edit', 'off')),
  first_used timestamptz not null default now(),
  last_used  timestamptz,
  primary key (owner_id, client)
);
create table ai_changes (
  id        uuid primary key,
  owner_id  uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  client    text not null,
  tool      text not null,
  why       text not null,
  did       jsonb not null,
  trace     jsonb not null,
  at        timestamptz not null default now(),
  undone_at timestamptz
);
create index ai_changes_recent on ai_changes (owner_id, at desc);
alter table ai_apps enable row level security;
create policy owner_only on ai_apps to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select, insert, update, delete on ai_apps to tally_user;
alter table ai_changes enable row level security;
create policy owner_only on ai_changes to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select, insert, update, delete on ai_changes to tally_user;

insert into schema_migrations (version) values ('0012_ai_apps') on conflict do nothing;
`,
  "0013_upload_links": String.raw`-- A link an AI hands its user, to put a statement or a bill straight into their own tally (core/db/uploads.ts).
create table upload_links (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  id         uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  client     text not null,
  why        text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at    timestamptz,
  calls      integer not null default 0
);
create index upload_links_owner on upload_links (owner_id, created_at);
alter table upload_links enable row level security;
create policy owner_only on upload_links to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select, insert, update, delete on upload_links to tally_user;

-- Whose link this is, while it works: not used, not too old, and not asked more often than any import needs.
-- Security definer: it reads upload_links without RLS, counts the call, and returns nothing else.
create or replace function open_upload(hash text)
returns table (owner_id uuid, id uuid, client text, why text, expires_at timestamptz)
language sql volatile security definer set search_path = public as $f$
  update upload_links l set calls = l.calls + 1
  where l.token_hash = hash and l.used_at is null and l.expires_at > now() and l.calls < 300
  returning l.owner_id, l.id, l.client, l.why, l.expires_at
$f$;
revoke all on function open_upload(text) from public;
grant execute on function open_upload(text) to tally_guest;

insert into schema_migrations (version) values ('0013_upload_links') on conflict do nothing;
`,
  "0014_groups_are_events": String.raw`-- Payments that belong together (a "group") are an event like any other: the same thing, without dates. A group's one
-- date only sorted the list; as an event's dates it would suggest payments of that day, so it goes.
update things set data = (data - 'date') || '{"kind": "trip"}'::jsonb where type = 'event' and data->>'kind' = 'group';

insert into schema_migrations (version) values ('0014_groups_are_events') on conflict do nothing;
`,
  "0015_ai_proposals": String.raw`-- What an AI proposed to change, until it is saved or a week has gone (core/db/ai-apps.ts). Not in the backup: nothing here is in the books.
create table ai_proposals (
  owner_id   uuid not null default nullif(current_setting('tally.user_id', true), '')::uuid references users (id) on delete cascade,
  id         uuid primary key default gen_random_uuid(),
  client     text not null,
  tool       text not null,
  why        text not null,
  input      jsonb not null,
  -- A hash of what the user was shown: only that is saved.
  shown      text not null,
  change_id  uuid,
  created_at timestamptz not null default now()
);
create index ai_proposals_owner on ai_proposals (owner_id, created_at);
alter table ai_proposals enable row level security;
create policy owner_only on ai_proposals to tally_user using (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid) with check (owner_id = nullif(current_setting('tally.user_id', true), '')::uuid);
grant select, insert, update, delete on ai_proposals to tally_user;

insert into schema_migrations (version) values ('0015_ai_proposals') on conflict do nothing;
`,
};
