-- Row-level security asked once per query instead of once per row, on the tables read for many students at a time.
--
-- `private.can_view_student(student_id, auth.uid())` in a policy runs for every row the query touches, every other
-- practice's rows included when the query has no student filter: listing one counselor's 240 tasks asked it 3,520
-- times, and would ask it once for every task on Meridies. The question has one answer for the whole query: the list
-- of students this person may see. These policies now fetch that list once (an InitPlan) and compare against it,
-- which Postgres can also look up in the table's student_id index, so a list reads its own rows and no one else's.
--
-- THE SAME RULE, NOT A NEW ONE:
--   can_view_student(s, me)  =  s is me, or I am an approved counselor and s is mine or shared with me.
--   viewable_student_ids()   =  me, and, for an approved counselor, everyone who is mine or shared with me.
--   can_edit_student / editable_student_ids: the same with only the students shared for writing.
-- A NULL student_id or a request with no user matched nothing before and matches nothing now. Policy names, commands,
-- roles, WITH CHECK and every other policy (approval_gate, the student-visible ones) are unchanged; ALTER POLICY swaps
-- the USING expression in place, so there is no moment without it. Tables read for one student at a time keep the
-- function: there the list costs more than the one call it would replace.
--
--   can_view_meeting_attendee(m, me) / viewable_meeting_ids: the meetings one of those students attends.
--
-- The functions take no argument and answer only about the caller (auth.uid()), and `private` isn't exposed.
--
-- Proof: test/integration/rls-once-per-query.sql (the list against the function for every pair of people, then every
-- table read by each kind of person under the old expressions and the new; rolled back).
--
-- Deploy order: after 20261223600001 (which makes the functions above cheap); the API either way. No route reads
-- anything new; not in REQUIRED_SCHEMA. Idempotent. ALTER POLICY needs each table to itself for an instant: the locks
-- are asked for together, for half a second at a time and up to thirty times, letting go of all of them in between, so
-- nobody's request waits longer than that or is cancelled for a deadlock. If the tables never come free it stops with
-- nothing changed and can be run again.
-- Rollback: the old expressions are in the `before` list of that test file.

do $$
begin
  perform set_config('lock_timeout', '500ms', true); -- under deadlock_timeout (1 s), so it is always this side that gives way
  for attempt in 1..30 loop
    begin
      lock table public.activities, public.award_letters, public.awards, public.deadlines, public.deliverable_documents,
        public.deliverable_stages, public.deliverable_tracker_checks, public.deliverables, public.essays, public.guardians,
        public.meetings, public.red_flags, public.scholarship_matches, public.student_academics, public.student_aid_profiles,
        public.student_colleges, public.student_personal_details, public.student_polygon_axes, public.documents,
        public.document_links, public.folders, public.profiles in access exclusive mode;
      return;
    exception when lock_not_available then
      perform pg_sleep(0.3);
    end;
  end loop;
  raise exception 'rls_once_per_query: the tables were busy; nothing was changed, run it again';
end $$;

create or replace function private.viewable_student_ids()
returns uuid[]
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  v_me uuid := (select auth.uid());
begin
  if not private.is_counselor(v_me) then
    return array[v_me];
  end if;
  return array(
    select v_me
    union all
    select p.id from public.profiles p where p.counselor_id = v_me
    union all
    select c.student_id from public.student_collaborators c where c.counselor_id = v_me
  );
end;
$$;

create or replace function private.editable_student_ids()
returns uuid[]
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  v_me uuid := (select auth.uid());
begin
  if not private.is_counselor(v_me) then
    return array[v_me];
  end if;
  return array(
    select v_me
    union all
    select p.id from public.profiles p where p.counselor_id = v_me
    union all
    select c.student_id from public.student_collaborators c where c.counselor_id = v_me and c.access = 'write'
  );
end;
$$;

-- Meetings one of those students attends (private.can_view_meeting_attendee, for every meeting at once).
create or replace function private.viewable_meeting_ids()
returns uuid[]
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  return array(
    select distinct a.meeting_id from public.meeting_attendees a
     where a.student_id = any (private.viewable_student_ids())
  );
end;
$$;

revoke all on function private.viewable_meeting_ids() from public, anon;
grant execute on function private.viewable_meeting_ids() to authenticated;
revoke all on function private.viewable_student_ids() from public, anon;
revoke all on function private.editable_student_ids() from public, anon;
grant execute on function private.viewable_student_ids() to authenticated;
grant execute on function private.editable_student_ids() to authenticated;

-- ---- a student's rows -------------------------------------------------------------------------------------------
-- Each of these policies was exactly `private.can_view_student(student_id, (select auth.uid()))`. One that has been
-- changed since is left alone and named, rather than overwritten with this rule.
do $$
declare
  t text;
  v_qual text;
begin
  foreach t in array array[
    'activities', 'award_letters', 'awards', 'deadlines', 'deliverable_documents', 'deliverable_stages',
    'deliverable_tracker_checks', 'deliverables', 'essays', 'guardians', 'meetings', 'red_flags',
    'scholarship_matches', 'student_academics', 'student_aid_profiles', 'student_colleges',
    'student_personal_details', 'student_polygon_axes'
  ] loop
    select qual into v_qual from pg_policies
     where schemaname = 'public' and tablename = t and policyname = t || '_select' and cmd = 'SELECT';
    if v_qual = 'private.can_view_student(student_id, ( SELECT auth.uid() AS uid))' then
      execute format(
        'alter policy %I on public.%I using (student_id = any ((select private.viewable_student_ids())::uuid[]))',
        t || '_select', t);
    elsif v_qual is null or v_qual !~ 'viewable_student_ids' then
      raise warning 'rls_once_per_query: % has a different read policy now and was left as it is: %', t, v_qual;
    end if;
  end loop;
end $$;

-- The other way to see a meeting: a student of yours attends it.
alter policy meetings_select_attendee on public.meetings using (id = any ((select private.viewable_meeting_ids())::uuid[]));

-- ---- files: the owner's, or a student's ---------------------------------------------------------------------------
-- The write policies are FOR ALL, so a read asks them too.
alter policy documents_select on public.documents using (
  owner_id = (select auth.uid())
  or (student_id is not null and student_id = any ((select private.viewable_student_ids())::uuid[])));
alter policy documents_write on public.documents using (
  owner_id = (select auth.uid())
  or (student_id is not null and student_id = any ((select private.editable_student_ids())::uuid[])));
alter policy document_links_select on public.document_links using (
  owner_id = (select auth.uid())
  or (student_id is not null and student_id = any ((select private.viewable_student_ids())::uuid[])));
alter policy document_links_write on public.document_links using (
  owner_id = (select auth.uid())
  or (student_id is not null and student_id = any ((select private.editable_student_ids())::uuid[])));
alter policy folders_select on public.folders using (
  owner_id = (select auth.uid())
  or (student_id is not null and student_id = any ((select private.viewable_student_ids())::uuid[])));

-- ---- people -------------------------------------------------------------------------------------------------------
-- The same three rules; the questions about the caller are asked once.
alter policy profiles_select_self on public.profiles using (id = (select auth.uid()));
alter policy profiles_select_own_counselor on public.profiles using (
  id = (select private.get_user_counselor_id((select auth.uid()))));
alter policy profiles_select_counselor_of_student on public.profiles using (
  counselor_id = (select auth.uid()) and (select private.is_counselor((select auth.uid()))));
