-- A student connected to a counselor can no longer switch their own account to "counselor"
-- (bug sweep 2026-11-28, finding D6).
--
-- An OAuth sign-up has no role, so handle_new_user makes it `student` with role_confirmed = false. Such a student
-- could accept their counselor's invitation (accept_invitation never confirmed the role) and later call
-- `rpc/confirm_user_role {"p_role":"counselor"}` with their own login and the public anon key. It succeeded and
-- counselor_id stayed set. Once any approved counselor approved the account (create_firm + a firm invitation), every
-- "hide from students" policy stopped applying to their own record, because those policies test
-- `user_role(uid) <> 'student'` while `can_view_student(self, self)` stays true: FERPA-waived recommendation letters
-- (and the file in Storage), hidden tasks, and so on. Their parents also lost the Parent view.
--
-- Three layers after this file:
--   1. confirm_user_role refuses `counselor` for an account that is connected to a counselor, or that ever accepted a
--      student invitation (so a student their counselor later removed can't do it either).
--   2. accept_invitation confirms the role: a student who joins a counselor is a student, settled, so the once-only
--      confirm_user_role has nothing left to change.
--   3. A trigger on profiles keeps the invariant for every writer (SECURITY DEFINER functions, the service role,
--      anything added later): an account with a counselor_id must be a student. Checked only when role or
--      counselor_id changes. No existing path writes otherwise (transfer_caseload moves students; parent_invite_redeem
--      already refuses an account with a counselor).
--
-- Unchanged: a fresh OAuth sign-up still picks student or counselor once (the app's /auth/callback confirms the role
-- BEFORE it accepts an invite), POST /auth/confirm-role still works for them, and an unconnected student who never
-- confirmed can still pick counselor.
--
-- Deploy order: either. No API code depends on this file; the API maps the new refusal (SQLSTATE 42501) to 403, and
-- before it applies the previous behaviour simply continues. Not in REQUIRED_SCHEMA.
-- Re-runnable: create or replace / drop trigger if exists.

-- 1. confirm_user_role ------------------------------------------------------------------------------------------------
create or replace function public.confirm_user_role(p_role text)
returns public.profiles
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare
  v_user uuid := auth.uid();
  v_row  public.profiles;
begin
  if v_user is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_role not in ('student','counselor') then
    raise exception 'Unknown role' using errcode = '22023';
  end if;

  select * into v_row from public.profiles where id = v_user for update;
  if not found or v_row.role_confirmed then
    raise exception 'Your role is already set' using errcode = '23505';
  end if;

  -- A student who is (or was) on a counselor's roster stays a student: as a counselor the "hide from students"
  -- policies would stop hiding their own waived letters and hidden tasks from them.
  if p_role = 'counselor' and (
       v_row.counselor_id is not null
       or exists (select 1 from public.invitations i where i.accepted_by = v_user)
     ) then
    raise exception 'An account connected to a counselor can''t become a counselor account'
      using errcode = '42501';
  end if;

  update public.profiles
     set role = p_role, role_confirmed = true
   where id = v_user
     and role_confirmed = false
  returning * into v_row;

  if not found then
    raise exception 'Your role is already set' using errcode = '23505';
  end if;

  return v_row;
end;
$function$;

revoke all on function public.confirm_user_role(text) from public, anon;
grant execute on function public.confirm_user_role(text) to authenticated;

comment on function public.confirm_user_role(text) is
  'The only client path that may write profiles.role. Succeeds exactly once, while role_confirmed is false (an OAuth sign-up that never picked a role). Refuses counselor for an account connected to a counselor or that accepted an invitation (sweep D6). Direct column UPDATE is revoked from authenticated.';

-- 2. accept_invitation: same body as 20261024000062, plus role_confirmed = true ---------------------------------------
create or replace function public.accept_invitation(p_token text)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_user             uuid := auth.uid();
  v_role             text;
  v_counselor        uuid;
  v_inv              public.invitations;
  v_inviter_role     text;
  v_inviter_approved timestamptz;
begin
  if v_user is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  select role, counselor_id into v_role, v_counselor
  from public.profiles where id = v_user;

  if v_role is distinct from 'student' then
    raise exception 'Only students can accept an invitation' using errcode = '42501';
  end if;
  if v_counselor is not null then
    raise exception 'You are already connected to a counselor' using errcode = '23505';
  end if;

  select * into v_inv
  from public.invitations
  where token = p_token
  for update;

  if not found then
    raise exception 'That invitation link is not valid' using errcode = 'P0002';
  end if;
  if v_inv.status = 'revoked' then
    raise exception 'That invitation was revoked' using errcode = 'P0001';
  end if;
  if v_inv.status = 'accepted' then
    raise exception 'That invitation has already been used' using errcode = '23505';
  end if;
  if v_inv.expires_at < now() then
    raise exception 'That invitation link has expired' using errcode = 'P0001';
  end if;
  if v_inv.counselor_id = v_user then
    raise exception 'You cannot accept your own invitation' using errcode = 'P0001';
  end if;

  select role, counselor_approved_at into v_inviter_role, v_inviter_approved
  from public.profiles where id = v_inv.counselor_id;
  if v_inviter_role is distinct from 'counselor' then
    raise exception 'That invitation is no longer valid' using errcode = 'P0001';
  end if;
  if v_inviter_approved is null then
    raise exception 'That invitation is not available' using errcode = 'P0001';
  end if;

  update public.invitations
     set status = 'accepted', accepted_by = v_user, accepted_at = now()
   where id = v_inv.id;

  -- Joining a counselor settles the role: role_confirmed = true (sweep D6).
  update public.profiles
     set counselor_id   = v_inv.counselor_id,
         role_confirmed = true,
         grad_year      = coalesce(nullif(grad_year, ''), v_inv.grad_year::text),
         timezone       = coalesce(nullif(timezone, ''), v_inv.timezone)
   where id = v_user;

  update public.import_items it
     set match_status = 'awaiting_counselor', student_id = v_user,
         held_until = now() + interval '30 days', invitation_id = v_inv.id
    from public.invitations i
   where i.id = it.invitation_id and it.match_status = 'new_invite'
     and (i.id = v_inv.id
          or (i.counselor_id = v_inv.counselor_id and lower(i.email) = lower(v_inv.email)
              and i.status in ('pending','revoked')
              and private.invitation_same_student(i.full_name, v_inv.full_name)));

  perform private.import_hold_legacy_rows(v_inv.id, v_user);

  return v_inv.counselor_id;
end;
$function$;

-- 3. The invariant, for every writer ----------------------------------------------------------------------------------
create or replace function private.profiles_guard_counselor_link()
returns trigger
language plpgsql
set search_path to 'private', 'public', 'pg_temp'
as $$
begin
  if new.counselor_id is not null and new.role is distinct from 'student' then
    raise exception 'Only a student account can be connected to a counselor'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.profiles_guard_counselor_link() from public, anon, authenticated;

drop trigger if exists profiles_guard_counselor_link on public.profiles;
create trigger profiles_guard_counselor_link
  before insert or update of role, counselor_id on public.profiles
  for each row execute function private.profiles_guard_counselor_link();
