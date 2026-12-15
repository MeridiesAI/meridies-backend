-- Two-step login in the database too (bug sweep 2026-11-28, P1).
--
-- The API refuses a password-only (aal1) token of a user with a verified second factor (lib/mfaGate.ts), but RLS never
-- looked at the token's assurance level, so the same token read and wrote everything straight through PostgREST and
-- Storage. One rule, `private.mfa_satisfied(viewer)`: the caller's token must be aal2 when the caller has a verified
-- factor. It is enforced in two places:
--
--   1. `private.account_open`, which every table's and storage.objects' restrictive `approval_gate` policy calls with
--      auth.uid() (20261017000001, 20261123000002). An aal1 token of such a user now sees and writes no rows and no
--      files, exactly like a pending counselor. The profiles gate keeps its own-row exception (`or id = auth.uid()`).
--   2. A PostgREST pre-request check (`request_guard.check`), because SECURITY DEFINER functions (RPCs) skip table
--      policies. Every PostgREST request runs it; such a token gets HTTP 401 with message `mfa_required` before any
--      table, view or function is touched. It lives in its own schema (anon must be able to run it, and anon has no
--      USAGE on `private`), which PostgREST does not expose.
--
-- Unaffected: users with no verified factor (an unverified, half-enrolled factor doesn't count), aal2 tokens, anon
-- requests and the service role (no auth.uid()). `account_open` called about ANOTHER user (no job does today) ignores
-- the rule, since the current token says nothing about them.
--
-- Deploy order: the app's /login/two-step (meridies-app #242) first, then this and the API (#237) in either order.
-- With this applied and the old app, a two-step user signed in with Google would see empty pages. Not in
-- REQUIRED_SCHEMA: the API doesn't read anything new.
--
-- Rollback (as postgres):
--   alter role authenticator reset pgrst.db_pre_request; notify pgrst, 'reload config';
--   then re-create private.account_open from 20261123000002 (without the mfa_satisfied line).

-- ---- the rule ----------------------------------------------------------------------------------------------------

create or replace function private.mfa_satisfied(viewer uuid)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select viewer is distinct from (select auth.uid())
      or coalesce((select auth.jwt()) ->> 'aal', 'aal1') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = viewer and f.status = 'verified'
      );
$$;
revoke all on function private.mfa_satisfied(uuid) from public, anon;
grant execute on function private.mfa_satisfied(uuid) to authenticated, service_role;

-- ---- 1. every table and file policy ------------------------------------------------------------------------------

-- 20261123000002's body, plus the two-step rule.
create or replace function private.account_open(viewer uuid)
returns boolean
language sql
stable
security definer
set search_path to 'private', 'public'
as $$
  select not exists (
    select 1 from public.profiles p
    where p.id = viewer
      and ((p.role = 'counselor' and p.counselor_approved_at is null) or p.role = 'parent')
  )
  and private.mfa_satisfied(viewer);
$$;
revoke all on function private.account_open(uuid) from public, anon;
grant execute on function private.account_open(uuid) to authenticated;

-- ---- 2. every PostgREST request (functions included) -------------------------------------------------------------

create schema if not exists request_guard;
revoke all on schema request_guard from public;
grant usage on schema request_guard to anon, authenticated, service_role;

create or replace function request_guard.check()
returns void
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  if not private.mfa_satisfied((select auth.uid())) then
    -- PT401: PostgREST answers HTTP 401 with this message, which the app reads as "go to the code page".
    raise sqlstate 'PT401' using
      message = 'mfa_required',
      detail = 'Enter the 6-digit code from your authenticator app to finish signing in.';
  end if;
end;
$$;
revoke all on function request_guard.check() from public;
grant execute on function request_guard.check() to anon, authenticated, service_role;

-- Refuse rather than overwrite a pre-request check someone set up by hand: two checks have to be combined on purpose.
do $$
declare
  v_existing text;
begin
  select split_part(c, '=', 2) into v_existing
  from pg_db_role_setting s
  join pg_roles r on r.oid = s.setrole
  cross join lateral unnest(s.setconfig) as c
  where r.rolname = 'authenticator' and c like 'pgrst.db_pre_request=%'
  limit 1;
  if v_existing is not null and v_existing <> 'request_guard.check' then
    raise exception 'authenticator already has pgrst.db_pre_request = %; combine it with request_guard.check by hand',
      v_existing;
  end if;
end;
$$;

alter role authenticator set pgrst.db_pre_request to 'request_guard.check';
notify pgrst, 'reload config';
