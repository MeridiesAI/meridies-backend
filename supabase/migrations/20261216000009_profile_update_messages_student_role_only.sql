-- Profile Update chat: a student can only add their OWN lines, straight through PostgREST too
-- (bug sweep 2026-11-28, finding R2-1).
--
-- `profile_update_messages` keeps a Profile Update conversation; every turn is replayed into the model prompt as
-- "Student: ..." or "AxIS: ..." from the row's `role`. The insert policy `profile_update_messages_insert_self`
-- (20261010000005) only checked that the row and its thread belong to the caller, and the column CHECK allows
-- `role in ('student','axis')`. So a student, with their own login and the public anon key, could
-- `POST /rest/v1/profile_update_messages {role:'axis', ...}` and plant fake AxIS turns that the next chat request
-- replays to the model as its own earlier answers: a stronger way around the chat's guardrails than anything the
-- student can type. It reaches nobody else (the counselor reads the filed `profile_updates`, not the chat).
--
-- After this file a client insert must be `role = 'student'`. The API writes AxIS's replies with the service role
-- (src/routes/profileUpdates.ts, same PR), after checking the thread is the caller's own open thread. There is
-- still no UPDATE or DELETE grant on the table, so an existing row can't be turned into an AxIS turn either.
--
-- Deploy order: CODE FIRST. The previous build writes AxIS's reply with the student's own login, so if this file
-- applies before the new build is live, a chat turn saves the student's message and then answers 500 instead of
-- AxIS's reply (the thread itself is fine; the student just asks again once the new build is up). The new build
-- works with or without this file. Not in REQUIRED_SCHEMA (nothing to detect: the new code needs no new schema).
-- Re-runnable.

drop policy if exists profile_update_messages_insert_self on public.profile_update_messages;
create policy profile_update_messages_insert_self on public.profile_update_messages
  for insert to authenticated
  with check (
    role = 'student'
    and student_id = (select auth.uid())
    and exists (
      select 1 from public.profile_update_threads t
      where t.id = thread_id and t.student_id = (select auth.uid())
    )
  );

comment on policy profile_update_messages_insert_self on public.profile_update_messages is
  'A student adds only their own lines (role = student) to their own thread. AxIS turns are written by the API with the service role (sweep R2-1).';
