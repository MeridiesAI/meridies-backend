-- Parent invitations: only the API mints a link (bug sweep 2026-11-28, finding A3).
--
-- `parent_invite_create(p_guardian, p_token_hash)` (20261123000002) was EXECUTE to authenticated and took the token's
-- hash from its caller. A student could call it straight through PostgREST for a "parent" they had just added with ANY
-- address, using a token THEY chose, then redeem that token at the public POST /parent-invites/accept and hold a
-- confirmed parent account for an address they don't own. Parent links are live by address
-- (private.parent_links), so the account also saw every other student whose switched-on guardian row carries that
-- address, another practice's included, and could write to that student's counselor as "the family".
--
-- The link's token must reach only the parent's inbox. So the API makes the token, and the function that records its
-- hash is now EXECUTE to service_role only: `parent_invite_create_as(p_actor, p_guardian, p_token_hash)` runs exactly
-- the old checks for `p_actor`, which the API takes from the caller's verified token (request.auth.userId: the student
-- adding their own parent, or a counselor who manages that student's parents), never from a request value. The old
-- function keeps its body and loses its authenticated grant; a later PR drops it once no serving build calls it.
--
-- Deploy order: either, never insecure in between. This file first: the previous build's Invite to Meridies answers an
-- error and the parent notice goes out in its old words with no account link (it never fails the add) until this
-- build serves. Code first: the new build reads the missing function as "not switched on" (parentSchemaMissing), so
-- Invite answers 503 parent_accounts_unavailable and the notice keeps its old words until this file is applied.
-- Not in REQUIRED_SCHEMA.

create or replace function public.parent_invite_create_as(p_actor uuid, p_guardian uuid, p_token_hash text)
returns table (id uuid, student_id uuid, email text, expires_at timestamptz, via text)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_me   uuid := p_actor;
  v_role text;
  v_g    public.guardians;
  v_mail text;
  v_via  text;
  v_id   uuid;
  v_exp  timestamptz;
begin
  if v_me is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Bad token' using errcode = '22023';
  end if;
  select role into v_role from public.profiles where profiles.id = v_me;
  select * into v_g from public.guardians where guardians.id = p_guardian;
  if not found then
    raise exception 'That parent isn''t on file' using errcode = 'P0002';
  end if;
  if v_role = 'student' and v_g.student_id = v_me then
    v_via := 'student';
  elsif v_role = 'counselor' and private.can_manage_guardians(v_g.student_id, v_me) then
    v_via := 'counselor';
  else
    -- Same answer as a row that doesn't exist: nobody learns whose guardian this is.
    raise exception 'That parent isn''t on file' using errcode = 'P0002';
  end if;
  v_mail := lower(btrim(coalesce(v_g.email, '')));
  if v_mail = '' or position('@' in v_mail) = 0 then
    raise exception 'This parent has no email on file' using errcode = 'P0001', hint = 'no_email';
  end if;
  if not private.guardian_grants_view(v_g) then
    raise exception 'Switch this parent on first' using errcode = 'P0001', hint = 'guardian_off';
  end if;
  if exists (select 1 from public.profiles p where p.parent_email = v_mail) then
    raise exception 'This parent already has a Meridies account' using errcode = 'P0001', hint = 'has_account';
  end if;
  if exists (select 1 from public.profiles p where lower(p.email) = v_mail and p.role <> 'parent') then
    raise exception 'That address already has a Meridies account that isn''t a parent account' using errcode = 'P0001', hint = 'other_account';
  end if;

  update public.parent_invites pi
     set revoked_at = now()
   where pi.student_id = v_g.student_id and pi.email = v_mail and pi.used_at is null and pi.revoked_at is null;

  insert into public.parent_invites (student_id, guardian_id, email, token_hash, via, invited_by)
  values (v_g.student_id, v_g.id, v_mail, p_token_hash, v_via, v_me)
  returning parent_invites.id, parent_invites.expires_at into v_id, v_exp;

  return query select v_id, v_g.student_id, v_mail, v_exp, v_via;
end;
$$;

revoke all on function public.parent_invite_create_as(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.parent_invite_create_as(uuid, uuid, text) to service_role;

-- No client mints a link any more: a token a client chose is a token a client can redeem.
revoke execute on function public.parent_invite_create(uuid, text) from public, anon, authenticated;
