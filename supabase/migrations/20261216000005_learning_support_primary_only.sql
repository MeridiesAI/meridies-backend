-- Learning support: only the student's own (primary) Consultant reads or writes the note, straight through
-- PostgREST too (bug sweep 2026-11-28, finding D2).
--
-- `student_learning_support` (20261127000003) is the SENSITIVE disability / learning-support note. Its header and the
-- route (`routes/learningSupport.ts`, `counselor_id === caller`) say only the student's own Consultant reads or writes
-- it. The RLS policy used `private.is_counselor_of`, which is also true for every `student_collaborators` row,
-- read-only ones and other firms' counselors included. So a collaborator could GET, POST, PATCH or DELETE the note
-- directly with their own login and the public anon key, bypassing the route.
--
-- After this file the one policy admits only the student's primary counselor (`profiles.counselor_id`), and only
-- while that counselor is an approved counselor (`private.is_counselor`, as before). A collaborator, read or write,
-- sees 0 rows and every write is refused. The approval_gate restrictive policy is untouched. The route, the
-- service role and the primary counselor are unchanged. After a caseload transfer the new primary gets the note and
-- the old one loses it (the policy follows `profiles.counselor_id`).
--
-- Coordination: D3 (20261216000002) lists this table as "plus D2"; this file owns it and is stricter than D3's
-- "collaborators with write access may write" rule (no collaborator reads or writes here at all).
--
-- Deploy order: either. No app screen or API path lets a collaborator use the note (the route already answered 404),
-- so applying this before or after the build loses nothing. Not in REQUIRED_SCHEMA.

drop policy if exists student_learning_support_counselor on public.student_learning_support;
create policy student_learning_support_counselor on public.student_learning_support
  for all to authenticated
  using (
    student_id <> (select auth.uid())
    and private.get_user_counselor_id(student_id) = (select auth.uid())
    and private.is_counselor((select auth.uid()))
  )
  with check (
    student_id <> (select auth.uid())
    and private.get_user_counselor_id(student_id) = (select auth.uid())
    and private.is_counselor((select auth.uid()))
  );
