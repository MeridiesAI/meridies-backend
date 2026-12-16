-- Invitations: the "Someone other than ... joined" bell notice reads itself once the counselor confirms
-- (follow-up to 20261217000002, A2).
--
-- What was missing: 20261217000002 writes one high-urgency bell notice to the counselor when someone other than the
-- invited address joins and the staged files and details are held. Pressing Confirm on the New student card releases
-- the hold (20261216000007: staged_held_at set -> null, the files and details are filed), but the notice stayed
-- unread in the bell, still saying the files are on hold.
--
-- After this file: the moment staged_held_at turns from set to null on an accepted, confirmed invitation (only
-- private.invitations_hold_staged does that, and only on the counselor's Confirm), an AFTER UPDATE trigger sets
-- read_at = now() on that hold's notice. It runs in the database beside the release, so every path that confirms
-- (PATCH /invites/:id { confirmed: true }, or any later route that sets confirmed_at) is covered.
--
-- Which row: exactly the notice 20261217000002 wrote for this hold, matched on all of
--   recipient_id = the invitation's counselor, student_id = the account that joined, kind 'invite', urgency 'high',
--   href '/dashboard/counselor#student-profiles', the same title (recomputed from the invited address), and
--   created_at at or after the hold began (the notice is written in the same transaction as the hold).
-- Only unread rows are touched; a notice the counselor already read keeps its read_at. No other notice of that
-- counselor (the intake "submitted" notice is urgency 'normal' with another title), and no other counselor's, moves.
--
-- Never in the way of the Confirm: every error is swallowed with a warning.
--
-- Adds private.invitation_staged_hold_notice_read() and trigger invitation_staged_hold_notice_read on
-- public.invitations. No table, column, policy or grant change. Must apply AFTER 20261217000002 (the check below
-- refuses otherwise: it needs private.staged_hold_label).
--
-- Deploy order: either; no API change. Without this file the notice simply stays unread as before. Not in
-- REQUIRED_SCHEMA (no request reads anything it adds). Re-runnable.

do $$
begin
  if to_regprocedure('private.staged_hold_label(text)') is null then
    raise exception 'Apply 20261217000002_invitation_staged_hold_notify.sql before this file';
  end if;
end $$;

create or replace function private.invitation_staged_hold_notice_read()
returns trigger
language plpgsql
security definer
set search_path to 'pg_catalog', 'pg_temp'
as $function$
begin
  if not (old.staged_held_at is not null and new.staged_held_at is null
          and new.status = 'accepted' and new.accepted_by is not null
          and new.confirmed_at is not null) then
    return null;
  end if;

  begin
    update public.notifications n
       set read_at = now()
     where n.recipient_id = new.counselor_id
       and n.student_id = new.accepted_by
       and n.kind = 'invite'
       and n.urgency = 'high'
       and n.href = '/dashboard/counselor#student-profiles'
       and n.title = left('Someone other than '
                          || coalesce(private.staged_hold_label(lower(new.email)), 'the invited email')
                          || ' joined with your invitation', 300)
       and n.created_at >= old.staged_held_at
       and n.read_at is null;
  exception when others then
    raise warning 'staged hold notice not marked read for invitation % (sqlstate %)', new.id, sqlstate;
  end;
  return null;
end;
$function$;

revoke all on function private.invitation_staged_hold_notice_read() from public, anon, authenticated;

drop trigger if exists invitation_staged_hold_notice_read on public.invitations;
create trigger invitation_staged_hold_notice_read
  after update of staged_held_at, confirmed_at on public.invitations
  for each row execute function private.invitation_staged_hold_notice_read();
