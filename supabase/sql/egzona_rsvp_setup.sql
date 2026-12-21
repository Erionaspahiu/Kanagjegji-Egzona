-- =============================================================================
-- Egzona kanagjegji: RSVP setup for the Edge Functions
--   submit-egzona-rsvp              (public form endpoint)
--   retry-egzona-rsvp-notifications (admin-only email retries)
--
-- Run this ONCE in the Supabase SQL Editor (it is safe to run again).
-- Do NOT apply it with `supabase db push`.
--
-- Scope / safety:
--   * Touches ONLY public.egzona_rsvps and creates ONLY functions named
--     public.egzona_rsvp_*. No other table, function, policy or secret of the
--     shared project (e.g. Orhidea & Uranik's public.rsvps, rsvp_submit, ...)
--     is read, changed or dropped.
--   * Purely additive for public.egzona_rsvps: no DROP, DELETE, TRUNCATE,
--     rename or type change. The only UPDATEs turn NULL email_sent /
--     whatsapp_sent into false.
--   * New CHECK constraints are NOT VALID: existing rows are not checked.
--   * Runs in one transaction: if any step fails, nothing is applied.
--   * Grants nothing to anon / authenticated / PUBLIC; only service_role (used
--     by the Edge Functions) may execute the functions. service_role gets
--     SELECT, INSERT, UPDATE on public.egzona_rsvps and explicitly loses
--     DELETE and TRUNCATE. The script ends by checking the EFFECTIVE
--     privileges and rolls everything back if any check fails.
--
-- Email delivery semantics: AT-LEAST-ONCE, not exactly-once. Each email is
-- sent under a database lease identified by a unique claim token, so two
-- workers never send it at the same time and it is never re-sent after the
-- result "accepted" was recorded. SMTP itself cannot guarantee exactly-once:
-- if the server accepted the message but the result could not be recorded
-- (crash, timeout after DATA, database error), a later retry sends it again.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 0. Guards: verify the table before changing anything
-- -----------------------------------------------------------------------------
do $$
declare
  expected constant text[][] := array[
    -- columns that must already exist
    ['id', 'uuid'],
    ['created_at', 'timestamptz'],
    ['full_name', 'text'],
    ['attending', 'bool'],
    ['guest_count', 'int4'],
    ['guests', '_text'],
    ['message', 'text'],
    ['email_sent', 'bool'],
    ['whatsapp_sent', 'bool'],
    -- columns this script adds: if present they must have the right type
    ['submission_key', 'uuid'],
    ['payload_hash', 'text'],
    ['ip_hash', 'text'],
    ['email_attempts', 'int4'],
    ['email_locked_until', 'timestamptz'],
    ['email_last_attempt_at', 'timestamptz'],
    ['email_sent_at', 'timestamptz'],
    ['email_provider_id', 'text'],
    ['email_error', 'text'],
    ['email_claim_token', 'uuid']
  ];
  required_count constant int := 9;
  i int;
  actual text;
begin
  if to_regclass('public.egzona_rsvps') is null then
    raise exception 'public.egzona_rsvps does not exist; aborting (nothing applied)';
  end if;

  for i in 1 .. array_length(expected, 1) loop
    select c.udt_name into actual
      from information_schema.columns c
     where c.table_schema = 'public' and c.table_name = 'egzona_rsvps'
       and c.column_name = expected[i][1];
    if actual is null and i <= required_count then
      raise exception 'public.egzona_rsvps.% is missing; aborting (nothing applied)', expected[i][1];
    elsif actual is not null and actual <> expected[i][2] then
      raise exception 'public.egzona_rsvps.% has type %, expected %; aborting (nothing applied)',
        expected[i][1], actual, expected[i][2];
    end if;
  end loop;

  if not (select c.relrowsecurity from pg_class c where c.oid = 'public.egzona_rsvps'::regclass) then
    raise exception 'RLS is not enabled on public.egzona_rsvps; enable it first (nothing applied)';
  end if;

  -- An egzona_rsvp_* function with a different signature or result type
  -- (e.g. from an earlier draft of this script) cannot be replaced in place.
  -- Stop instead of guessing; the message names the function to drop.
  for actual in
    select format('%s(%s) returns %s', p.proname, pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname like 'egzona\_rsvp\_%' escape '\'
       and format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) || ' -> ' ||
           regexp_replace(pg_get_function_result(p.oid), '\s+', ' ', 'g') not in (
         'egzona_rsvp_submit(p_submission_key uuid, p_ip_hash text, p_payload_hash text, p_full_name text, p_attending boolean, p_guest_count integer, p_message text, p_ip_limit integer, p_ip_window_seconds integer, p_global_limit integer, p_global_window_seconds integer, p_duplicate_window_seconds integer) -> TABLE(rsvp_id uuid, rsvp_created_at timestamp with time zone, status text, rsvp_email_sent boolean, rsvp_full_name text, rsvp_attending boolean, rsvp_guest_count integer, rsvp_message text)',
         'egzona_rsvp_claim_email(p_rsvp_id uuid, p_lease_seconds integer, p_max_attempts integer) -> uuid',
         'egzona_rsvp_record_email(p_rsvp_id uuid, p_claim_token uuid, p_accepted boolean, p_provider_ref text, p_error text) -> TABLE(rsvp_email_sent boolean, lease_owned boolean)',
         'egzona_rsvp_pending_emails(p_max_attempts integer, p_limit integer) -> TABLE(rsvp_id uuid, rsvp_created_at timestamp with time zone, rsvp_full_name text, rsvp_attending boolean, rsvp_guest_count integer, rsvp_message text, rsvp_attempts integer)')
  loop
    raise exception 'unexpected existing function public.% (earlier draft?). Drop that egzona function manually and run again; nothing applied', actual;
  end loop;

  -- Report pre-existing CHECK constraints (they could reject a decline with 0 guests).
  for actual in
    select conname || ': ' || pg_get_constraintdef(oid)
      from pg_constraint
     where conrelid = 'public.egzona_rsvps'::regclass and contype = 'c'
       and conname not like 'egzona\_rsvps\_%\_app' escape '\'
  loop
    raise notice 'existing check constraint on public.egzona_rsvps -> %', actual;
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- 1. Additional columns (nullable or defaulted)
-- -----------------------------------------------------------------------------
alter table public.egzona_rsvps
  add column if not exists submission_key        uuid,
  add column if not exists payload_hash          text,
  add column if not exists ip_hash               text,
  add column if not exists email_attempts        integer not null default 0,
  add column if not exists email_locked_until    timestamptz,
  add column if not exists email_last_attempt_at timestamptz,
  add column if not exists email_sent_at         timestamptz,
  add column if not exists email_provider_id     text,
  add column if not exists email_error           text,
  add column if not exists email_claim_token     uuid;

-- Defaults only where none exists (existing defaults are kept).
do $$
declare
  col text;
  def text;
begin
  foreach col in array array['id', 'created_at', 'email_sent', 'whatsapp_sent', 'guests'] loop
    if (select column_default from information_schema.columns
         where table_schema = 'public' and table_name = 'egzona_rsvps' and column_name = col) is null then
      def := case col
        when 'id' then 'gen_random_uuid()'
        when 'created_at' then 'now()'
        when 'guests' then '''{}''::text[]'
        else 'false' end;
      execute format('alter table public.egzona_rsvps alter column %I set default %s', col, def);
    end if;
  end loop;
end $$;

-- NULL -> false only; rows already true stay true.
update public.egzona_rsvps set email_sent    = false where email_sent    is null;
update public.egzona_rsvps set whatsapp_sent = false where whatsapp_sent is null;

-- One row per client submission (retries / double clicks reuse the key).
create unique index if not exists egzona_rsvps_submission_key_key
  on public.egzona_rsvps (submission_key);
create index if not exists egzona_rsvps_ip_hash_created_at_idx
  on public.egzona_rsvps (ip_hash, created_at desc);
create index if not exists egzona_rsvps_payload_hash_created_at_idx
  on public.egzona_rsvps (payload_hash, created_at desc);
create index if not exists egzona_rsvps_created_at_idx
  on public.egzona_rsvps (created_at desc);
create index if not exists egzona_rsvps_pending_email_idx
  on public.egzona_rsvps (created_at)
  where email_sent is not true;

-- Integrity rules for new rows (NOT VALID: existing rows are not checked).
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.egzona_rsvps'::regclass
                    and conname = 'egzona_rsvps_full_name_length_app') then
    alter table public.egzona_rsvps add constraint egzona_rsvps_full_name_length_app
      check (char_length(full_name) between 2 and 80) not valid;
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.egzona_rsvps'::regclass
                    and conname = 'egzona_rsvps_guest_count_app') then
    alter table public.egzona_rsvps add constraint egzona_rsvps_guest_count_app
      check (
        (attending is true  and guest_count between 1 and 20) or
        (attending is false and guest_count = 0)
      ) not valid;
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.egzona_rsvps'::regclass
                    and conname = 'egzona_rsvps_message_length_app') then
    alter table public.egzona_rsvps add constraint egzona_rsvps_message_length_app
      check (message is null or char_length(message) <= 450) not valid;
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.egzona_rsvps'::regclass
                    and conname = 'egzona_rsvps_email_attempts_app') then
    alter table public.egzona_rsvps add constraint egzona_rsvps_email_attempts_app
      check (email_attempts >= 0) not valid;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 2. Atomic submit: idempotency -> rate limits -> duplicate content -> insert
--
-- All Egzona submissions are serialized by one transaction-scoped advisory
-- lock, so the limit checks and the insert cannot interleave (no race between
-- "count" and "insert"). Rate limits count stored RSVPs in egzona_rsvps
-- (per salted IP hash, and globally): no extra table is needed.
-- -----------------------------------------------------------------------------
create or replace function public.egzona_rsvp_submit(
  p_submission_key           uuid,
  p_ip_hash                  text,
  p_payload_hash             text,
  p_full_name                text,
  p_attending                boolean,
  p_guest_count              integer,
  p_message                  text,
  p_ip_limit                 integer default 5,
  p_ip_window_seconds        integer default 600,
  p_global_limit             integer default 200,
  p_global_window_seconds    integer default 3600,
  p_duplicate_window_seconds integer default 86400
)
returns table (
  rsvp_id          uuid,
  rsvp_created_at  timestamptz,
  status           text,
  rsvp_email_sent  boolean,
  rsvp_full_name   text,
  rsvp_attending   boolean,
  rsvp_guest_count integer,
  rsvp_message     text
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row   public.egzona_rsvps%rowtype;
  v_count integer;
begin
  if p_submission_key is null or p_ip_hash is null or p_payload_hash is null then
    raise exception 'egzona_rsvp_submit: missing required argument';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('egzona_rsvp_submit', 0));

  -- a) Same submission key already stored (retry / double click): no new row.
  --    The same key with DIFFERENT content is refused ('key_conflict').
  select * into v_row from public.egzona_rsvps r where r.submission_key = p_submission_key;
  if found then
    if v_row.payload_hash is distinct from p_payload_hash then
      return query select null::uuid, null::timestamptz, 'key_conflict'::text, null::boolean,
                          null::text, null::boolean, null::integer, null::text;
      return;
    end if;
    return query select v_row.id, v_row.created_at, 'duplicate'::text, coalesce(v_row.email_sent, false),
                        v_row.full_name, v_row.attending, v_row.guest_count, v_row.message;
    return;
  end if;

  -- b) Identical content stored recently: same row, no new insert.
  select * into v_row
    from public.egzona_rsvps r
   where r.payload_hash = p_payload_hash
     and r.created_at > now() - make_interval(secs => p_duplicate_window_seconds)
   order by r.created_at desc
   limit 1;
  if found then
    return query select v_row.id, v_row.created_at, 'duplicate'::text, coalesce(v_row.email_sent, false),
                        v_row.full_name, v_row.attending, v_row.guest_count, v_row.message;
    return;
  end if;

  -- c) Rate limits.
  select count(*) into v_count
    from public.egzona_rsvps r
   where r.ip_hash = p_ip_hash
     and r.created_at > now() - make_interval(secs => p_ip_window_seconds);
  if v_count >= p_ip_limit then
    return query select null::uuid, null::timestamptz, 'rate_limited'::text, null::boolean,
                        null::text, null::boolean, null::integer, null::text;
    return;
  end if;

  select count(*) into v_count
    from public.egzona_rsvps r
   where r.created_at > now() - make_interval(secs => p_global_window_seconds);
  if v_count >= p_global_limit then
    return query select null::uuid, null::timestamptz, 'rate_limited'::text, null::boolean,
                        null::text, null::boolean, null::integer, null::text;
    return;
  end if;

  -- d) Insert. The form does not collect guest names, so guests stays empty.
  insert into public.egzona_rsvps as r (
    submission_key, payload_hash, ip_hash,
    full_name, attending, guest_count, guests, message,
    email_sent, whatsapp_sent
  ) values (
    p_submission_key, p_payload_hash, p_ip_hash,
    p_full_name, p_attending, p_guest_count, '{}'::text[], p_message,
    false, false
  )
  returning r.* into v_row;

  return query select v_row.id, v_row.created_at, 'created'::text, false,
                      v_row.full_name, v_row.attending, v_row.guest_count, v_row.message;
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. Email notification claim / record
-- -----------------------------------------------------------------------------
-- Claims the email of one RSVP and returns a NEW unique claim token, or NULL
-- if it was already sent, has no attempts left, or is leased by another
-- worker. The UPDATE's row lock makes this atomic, so two workers can never
-- hold the lease at the same time. The lease must outlast the SMTP timeout
-- (the Edge Functions use a 15 s SMTP timeout and a 120 s lease).
create or replace function public.egzona_rsvp_claim_email(
  p_rsvp_id       uuid,
  p_lease_seconds integer default 120,
  p_max_attempts  integer default 5
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  if p_lease_seconds is null or p_lease_seconds < 30 or p_lease_seconds > 3600 then
    raise exception 'egzona_rsvp_claim_email: lease must be between 30 and 3600 seconds';
  end if;
  update public.egzona_rsvps r
     set email_attempts        = r.email_attempts + 1,
         email_last_attempt_at = now(),
         email_locked_until    = now() + make_interval(secs => p_lease_seconds),
         email_claim_token     = v_token
   where r.id = p_rsvp_id
     and r.email_sent is not true
     and r.email_attempts < p_max_attempts
     and (r.email_locked_until is null or r.email_locked_until < now());
  if found then
    return v_token;
  end if;
  return null;
end;
$$;

-- Records the SMTP result of the worker holding p_claim_token.
--  * Token matches (the worker still owns the lease): stores the result and
--    releases the lease.
--  * Token does not match (the lease expired and another worker claimed the
--    email): the stale worker may NOT release or overwrite the other
--    worker's lease, error or attempt data. Only an ACCEPTED result is kept,
--    as email_sent = true (monotonic), so nobody sends that email again.
-- email_sent never goes back from true to false.
create or replace function public.egzona_rsvp_record_email(
  p_rsvp_id      uuid,
  p_claim_token  uuid,
  p_accepted     boolean,
  p_provider_ref text,
  p_error        text
)
returns table (rsvp_email_sent boolean, lease_owned boolean)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_sent boolean;
begin
  if p_claim_token is null then
    raise exception 'egzona_rsvp_record_email: claim token is required';
  end if;

  update public.egzona_rsvps r
     set email_sent         = (r.email_sent is true) or coalesce(p_accepted, false),
         email_sent_at      = case when p_accepted and r.email_sent is not true then now() else r.email_sent_at end,
         email_provider_id  = case when p_accepted then left(p_provider_ref, 300) else r.email_provider_id end,
         email_error        = left(p_error, 1000),
         email_locked_until = null,
         email_claim_token  = null
   where r.id = p_rsvp_id
     and r.email_claim_token = p_claim_token
  returning r.email_sent into v_sent;
  if found then
    return query select v_sent, true;
    return;
  end if;

  -- Stale worker: keep only an accepted result; never touch the lease.
  if p_accepted then
    update public.egzona_rsvps r
       set email_sent        = true,
           email_sent_at     = coalesce(r.email_sent_at, now()),
           email_provider_id = coalesce(r.email_provider_id, left(p_provider_ref, 300))
     where r.id = p_rsvp_id;
  end if;
  select coalesce(r.email_sent, false) into v_sent from public.egzona_rsvps r where r.id = p_rsvp_id;
  return query select coalesce(v_sent, false), false;
end;
$$;

-- RSVPs whose email still has to be sent (oldest first), for the retry function.
create or replace function public.egzona_rsvp_pending_emails(
  p_max_attempts integer default 5,
  p_limit        integer default 20
)
returns table (
  rsvp_id          uuid,
  rsvp_created_at  timestamptz,
  rsvp_full_name   text,
  rsvp_attending   boolean,
  rsvp_guest_count integer,
  rsvp_message     text,
  rsvp_attempts    integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.id, r.created_at, r.full_name, r.attending, r.guest_count, r.message, r.email_attempts
    from public.egzona_rsvps r
   where r.email_sent is not true
     and r.email_attempts < p_max_attempts
     and (r.email_locked_until is null or r.email_locked_until < now())
   order by r.created_at
   limit greatest(1, least(p_limit, 100));
$$;

-- -----------------------------------------------------------------------------
-- 4. Privileges: only service_role (the Edge Functions)
-- -----------------------------------------------------------------------------
revoke all on function public.egzona_rsvp_submit(uuid, text, text, text, boolean, integer, text,
                                                 integer, integer, integer, integer, integer)
  from public, anon, authenticated;
revoke all on function public.egzona_rsvp_claim_email(uuid, integer, integer)
  from public, anon, authenticated;
revoke all on function public.egzona_rsvp_record_email(uuid, uuid, boolean, text, text)
  from public, anon, authenticated;
revoke all on function public.egzona_rsvp_pending_emails(integer, integer)
  from public, anon, authenticated;

grant execute on function public.egzona_rsvp_submit(uuid, text, text, text, boolean, integer, text,
                                                    integer, integer, integer, integer, integer)
  to service_role;
grant execute on function public.egzona_rsvp_claim_email(uuid, integer, integer) to service_role;
grant execute on function public.egzona_rsvp_record_email(uuid, uuid, boolean, text, text) to service_role;
grant execute on function public.egzona_rsvp_pending_emails(integer, integer) to service_role;

-- Table: the functions are SECURITY INVOKER, so service_role needs SELECT,
-- INSERT, UPDATE. It explicitly loses DELETE and TRUNCATE (on this table
-- only). PUBLIC, anon and authenticated get nothing.
revoke all on table public.egzona_rsvps from public, anon, authenticated;
grant select, insert, update on table public.egzona_rsvps to service_role;
revoke delete, truncate on table public.egzona_rsvps from service_role;

-- -----------------------------------------------------------------------------
-- 5. Self-check of EFFECTIVE privileges (includes PUBLIC grants, column grants
--    and role membership). Any failure aborts and rolls back the whole script.
-- -----------------------------------------------------------------------------
do $$
declare
  tbl constant regclass := 'public.egzona_rsvps'::regclass;
  r text;
  f record;
  problems text[] := '{}';
begin
  -- Table: nothing for anon / authenticated, whether granted directly, to
  -- PUBLIC, via role membership or per column.
  foreach r in array array['anon', 'authenticated'] loop
    if has_table_privilege(r, tbl, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') then
      problems := problems || format('%s has a table privilege on egzona_rsvps', r);
    end if;
    if has_any_column_privilege(r, tbl, 'SELECT,INSERT,UPDATE,REFERENCES') then
      problems := problems || format('%s has a column privilege on egzona_rsvps', r);
    end if;
  end loop;
  if exists (select 1 from pg_class c, aclexplode(c.relacl) a where c.oid = tbl and a.grantee = 0) then
    problems := problems || 'PUBLIC has a privilege on egzona_rsvps'::text;
  end if;
  if exists (select 1 from pg_attribute att, aclexplode(att.attacl) a
              where att.attrelid = tbl and att.attnum > 0 and a.grantee = 0) then
    problems := problems || 'PUBLIC has a column privilege on egzona_rsvps'::text;
  end if;
  if not (has_table_privilege('service_role', tbl, 'SELECT') and
          has_table_privilege('service_role', tbl, 'INSERT') and
          has_table_privilege('service_role', tbl, 'UPDATE')) then
    problems := problems || 'service_role lacks SELECT/INSERT/UPDATE on egzona_rsvps'::text;
  end if;
  if has_table_privilege('service_role', tbl, 'DELETE') then
    problems := problems || 'service_role still has DELETE on egzona_rsvps (granted through another role?)'::text;
  end if;
  if has_table_privilege('service_role', tbl, 'TRUNCATE') then
    problems := problems || 'service_role still has TRUNCATE on egzona_rsvps (granted through another role?)'::text;
  end if;
  if not (select c.relrowsecurity from pg_class c where c.oid = tbl) then
    problems := problems || 'RLS is off on egzona_rsvps'::text;
  end if;

  -- Functions: only service_role may execute (an unset ACL means PUBLIC can).
  for f in
    select p.oid, p.proname, coalesce(p.proacl, acldefault('f', p.proowner)) as acl
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname like 'egzona\_rsvp\_%' escape '\'
  loop
    if exists (select 1 from aclexplode(f.acl) a where a.grantee = 0) then
      problems := problems || format('PUBLIC can execute %s', f.proname);
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if has_function_privilege(r, f.oid, 'EXECUTE') then
        problems := problems || format('%s can execute %s', r, f.proname);
      end if;
    end loop;
    if not has_function_privilege('service_role', f.oid, 'EXECUTE') then
      problems := problems || format('service_role cannot execute %s', f.proname);
    end if;
  end loop;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname like 'egzona\_rsvp\_%' escape '\') <> 4 then
    problems := problems || 'expected exactly 4 egzona_rsvp_* functions'::text;
  end if;

  if cardinality(problems) > 0 then
    raise exception 'privilege self-check failed, nothing applied: %', array_to_string(problems, '; ');
  end if;
  raise notice 'egzona RSVP setup: privilege self-check passed';
end $$;

commit;
