-- Read-only checks after running egzona_rsvp_setup.sql. Changes nothing.
-- The Supabase SQL Editor shows only the LAST result: select one numbered
-- query at a time and run it. Query 1 must show PASS on every row.

-- 1. Effective privileges (includes PUBLIC grants, column grants and role
--    membership). Every row must show PASS.
with tbl as (select 'public.egzona_rsvps'::regclass as oid),
fns as (
  select p.oid, p.proname, coalesce(p.proacl, acldefault('f', p.proowner)) as acl
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'egzona\_rsvp\_%' escape '\'
),
checks(check_name, ok) as (
  select 'RLS enabled on egzona_rsvps', (select relrowsecurity from pg_class where oid = (select oid from tbl))
  union all select 'anon: no table privilege',
    not has_table_privilege('anon', (select oid from tbl), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  union all select 'authenticated: no table privilege',
    not has_table_privilege('authenticated', (select oid from tbl), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  union all select 'anon: no column privilege',
    not has_any_column_privilege('anon', (select oid from tbl), 'SELECT,INSERT,UPDATE,REFERENCES')
  union all select 'authenticated: no column privilege',
    not has_any_column_privilege('authenticated', (select oid from tbl), 'SELECT,INSERT,UPDATE,REFERENCES')
  union all select 'PUBLIC: no table privilege',
    not exists (select 1 from pg_class c, aclexplode(c.relacl) a where c.oid = (select oid from tbl) and a.grantee = 0)
  union all select 'PUBLIC: no column privilege',
    not exists (select 1 from pg_attribute att, aclexplode(att.attacl) a
                 where att.attrelid = (select oid from tbl) and att.attnum > 0 and a.grantee = 0)
  union all select 'service_role: SELECT', has_table_privilege('service_role', (select oid from tbl), 'SELECT')
  union all select 'service_role: INSERT', has_table_privilege('service_role', (select oid from tbl), 'INSERT')
  union all select 'service_role: UPDATE', has_table_privilege('service_role', (select oid from tbl), 'UPDATE')
  union all select 'service_role: no DELETE', not has_table_privilege('service_role', (select oid from tbl), 'DELETE')
  union all select 'service_role: no TRUNCATE', not has_table_privilege('service_role', (select oid from tbl), 'TRUNCATE')
  union all select 'exactly 4 egzona_rsvp_* functions', (select count(*) = 4 from fns)
  union all select 'PUBLIC cannot execute ' || proname, not exists (select 1 from aclexplode(acl) a where a.grantee = 0) from fns
  union all select 'anon cannot execute ' || proname, not has_function_privilege('anon', oid, 'EXECUTE') from fns
  union all select 'authenticated cannot execute ' || proname, not has_function_privilege('authenticated', oid, 'EXECUTE') from fns
  union all select 'service_role can execute ' || proname, has_function_privilege('service_role', oid, 'EXECUTE') from fns
)
select case when ok then 'PASS' else 'FAIL' end as result, check_name
  from checks
 order by ok, check_name;

-- 2. Raw grants on the table and functions, for the record
select 'table' as object, 'egzona_rsvps' as name,
       case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end as grantee,
       a.privilege_type
  from pg_class c, aclexplode(c.relacl) a
 where c.oid = 'public.egzona_rsvps'::regclass
union all
select 'function', p.proname,
       case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end,
       a.privilege_type
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
       aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
 where n.nspname = 'public' and p.proname like 'egzona\_rsvp\_%' escape '\'
 order by 1, 2, 3, 4;

-- 3. Columns of public.egzona_rsvps
select column_name, data_type, is_nullable, column_default
  from information_schema.columns
 where table_schema = 'public' and table_name = 'egzona_rsvps'
 order by ordinal_position;

-- 4. RSVPs whose email has not been sent yet
select id, created_at, full_name, attending, guest_count, email_attempts, email_locked_until, email_error
  from public.egzona_rsvps
 where email_sent is not true
 order by created_at;
