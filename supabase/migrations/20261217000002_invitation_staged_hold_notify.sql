-- Invitations: tell the counselor when someone other than the invited address joined and their staged files and
-- details are on hold (follow-up to bug sweep 2026-11-28, A2; 20261216000007).
--
-- What was missing: 20261216000007 holds what a counselor staged for a student (files in `invitation_documents`,
-- details in `invitations.info`) when the account that accepts the invitation isn't the invited address's own
-- confirmed sign-in, until the counselor presses Confirm on the New student card. Nothing told the counselor that
-- happened, so a wrong person on the roster looked like any other new student.
--
-- After this file: the moment `staged_held_at` turns from null to set (only private.invitations_hold_staged does
-- that, and only on the accept itself), an AFTER UPDATE trigger writes ONE bell notification to the invitation's
-- counselor, only while they are an approved counselor (private.is_counselor, as every other notice). It covers
-- POST /invites/accept and a direct `rpc/accept_invitation` alike. In plain words it says who joined (the joining
-- account's sign-in email and the name they signed up with) and which address was invited, that the files and
-- details are on hold until the counselor confirms, and lists the held files' names (action_items, at most 5).
--
--   kind 'invite', urgency 'high', href '/dashboard/counselor#student-profiles' (the New student card),
--   student_id = the account that joined, created_by = that account (as the intake Submit notice).
--
-- Once per hold: an accept is one-shot (accept_invitation refuses a used link) and the column is written only by the
-- hold trigger, so a later write to the invitation never repeats the notice. A matching-email accept never holds,
-- so it never notifies.
--
-- Privacy: the row is readable only by its recipient (notifications_select_own); the account that joined never sees
-- it, nor the invited address. A push carries only the generic line for kind 'invite' (src/lib/push.ts). Text the
-- joining account controls (its display name, its sign-in email) is cut to one line of at most 80 characters. Never
-- in the way of the accept: every error is swallowed with a warning.
--
-- The API also emails the counselor once, from POST /invites/accept (src/lib/stagedHoldNotice.ts).
--
-- Adds private.invitation_staged_hold_notify() and trigger invitation_staged_hold_notify on public.invitations. No
-- table, column, policy or grant change. Must apply AFTER 20261216000007 (the check below refuses otherwise).
--
-- Deploy order: either. Without the new build the bell row still appears (the old app shows it like any other); the
-- new build without this file sends the email only and the bell stays quiet. Not in REQUIRED_SCHEMA. Re-runnable.

do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'invitations' and column_name = 'staged_held_at') then
    raise exception 'Apply 20261216000007_invitation_staged_hold_wrong_account.sql before this file';
  end if;
end $$;

-- One line, at most 80 characters, or null.
create or replace function private.staged_hold_label(p_text text)
returns text
language sql
immutable
set search_path to ''
as $function$
  select nullif(left(btrim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g')), 80), '');
$function$;

revoke all on function private.staged_hold_label(text) from public, anon, authenticated;

create or replace function private.invitation_staged_hold_notify()
returns trigger
language plpgsql
security definer
set search_path to 'pg_catalog', 'pg_temp'
as $function$
declare
  v_joined_email text;
  v_confirmed    boolean;
  v_joined_name  text;
  v_invited      text := private.staged_hold_label(lower(new.email));
  v_who          text;
  v_files        text[];
  v_file_count   int;
  v_has_info     boolean := coalesce(new.info, '{}'::jsonb) <> '{}'::jsonb;
  v_held         text;
  v_body         text;
begin
  if not (old.staged_held_at is null and new.staged_held_at is not null
          and new.status = 'accepted' and new.accepted_by is not null) then
    return null;
  end if;

  begin
    if not private.is_counselor(new.counselor_id) then
      return null;
    end if;

    select private.staged_hold_label(lower(u.email)), u.email_confirmed_at is not null
      into v_joined_email, v_confirmed
      from auth.users u
     where u.id = new.accepted_by;
    select private.staged_hold_label(p.full_name) into v_joined_name
      from public.profiles p
     where p.id = new.accepted_by;

    select coalesce(array_agg(n order by created_at, id), '{}'::text[]), count(*)
      into v_files, v_file_count
      from (select coalesce(private.staged_hold_label(d.title), private.staged_hold_label(d.filename), 'A file') as n,
                   d.created_at, d.id
              from public.invitation_documents d
             where d.invitation_id = new.id) f;

    v_who := coalesce(v_joined_email, 'An account without an email')
             || coalesce(' (' || v_joined_name || ')', '');
    v_held := case
      when v_file_count > 0 and v_has_info then
        'The ' || v_file_count || case when v_file_count = 1 then ' file' else ' files' end
        || ' and the details you added for this student are'
      when v_file_count > 0 then
        'The ' || v_file_count || case when v_file_count = 1 then ' file you added for this student is'
                                       else ' files you added for this student are' end
      else 'The details you added for this student are'
    end;
    v_body := v_who || ' joined using the invitation you sent to ' || coalesce(v_invited, 'another address') || '.'
      || case when v_joined_email is not null and v_joined_email = v_invited and not coalesce(v_confirmed, false)
              then ' They haven''t confirmed that email address yet.' else '' end
      || ' ' || v_held || ' on hold: they haven''t been added to this account. Check who this is on the New student'
      || ' card. Confirm only if it is your student; confirming adds them.';

    insert into public.notifications
      (recipient_id, student_id, kind, urgency, title, body, href, action_items, created_by)
    values
      (new.counselor_id, new.accepted_by, 'invite', 'high',
       left('Someone other than ' || coalesce(v_invited, 'the invited email') || ' joined with your invitation', 300),
       left(v_body, 2000),
       '/dashboard/counselor#student-profiles',
       v_files[1:5],
       new.accepted_by);
  exception when others then
    raise warning 'staged hold notice not written for invitation % (sqlstate %)', new.id, sqlstate;
  end;
  return null;
end;
$function$;

revoke all on function private.invitation_staged_hold_notify() from public, anon, authenticated;

drop trigger if exists invitation_staged_hold_notify on public.invitations;
create trigger invitation_staged_hold_notify
  after update of staged_held_at, status, accepted_by on public.invitations
  for each row execute function private.invitation_staged_hold_notify();
