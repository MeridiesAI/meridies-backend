-- Red flags: a student can no longer change their own flag, straight through PostgREST either
-- (bug sweep 2026-11-28, finding A8).
--
-- "acknowledged" is the counselor's "seen it, don't escalate": the escalation sweep only escalates `open` flags, so
-- whoever can set it can stop a parent alert. PR #231 stopped the API from letting a STUDENT set it on their own
-- flag. The database still let them, with just their own login and the public anon key:
-- `red_flags_acknowledge_self` (20260923000005) is an UPDATE policy for the flag's own student, and
-- `private.red_flags_student_update_guard` let that student move an open or escalated flag to `acknowledged`. Now
-- that queued escalations really reach parents (the dispatch cron, PR #235), that was a way for a student to keep
-- their parents from ever hearing about a flag.
--
-- After this file a student has no UPDATE policy on red_flags (a direct PATCH changes 0 rows), and the guard refuses
-- any change by the flag's own student as a second line, should a policy ever let one through again. Counselors
-- (`red_flags_write_counselor`), the service role (the sweep) and the API are unchanged. No app screen lets a student
-- acknowledge a flag (the student Red flags page is gone), and the API already answers a student 403 (#231).
--
-- Deploy order: either. With this file first, the previous build loses nothing a real screen uses. Not in
-- REQUIRED_SCHEMA.

drop policy if exists red_flags_acknowledge_self on public.red_flags;

create or replace function private.red_flags_student_update_guard()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  caller uuid := (select auth.uid());
begin
  -- Service role (the sweep) and counselors of this student pass untouched.
  if caller is null or private.is_counselor_of(old.student_id, caller) then
    return new;
  end if;

  -- The flag's own student changes nothing: only their counselor acknowledges, resolves or cancels a flag.
  if caller = old.student_id then
    raise exception 'Only your counselor can change a red flag'
      using errcode = '42501';
  end if;

  return new;
end;
$$;
