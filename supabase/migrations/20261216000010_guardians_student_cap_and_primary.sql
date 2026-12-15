-- A student's own parents: the 4-parent cap and "not primary" now hold in the database too
-- (bug sweep 2026-11-28, finding R2-2).
--
-- A student may add parents and guardians to their own record (/me/guardians, 20261122000001). The API caps that at
-- MAX_PARENTS = 4 (lib/myGuardians.ts, 409 `guardians_full`), but the cap lived only in the API: with their own login
-- and the public anon key, a student could POST straight to /rest/v1/guardians as often as they liked (12 parallel
-- inserts all succeeded in the sweep). The insert trigger also forced `added_by` and `alerts_enabled` but left
-- `is_primary` as sent, so a student could mark their own addition as the primary parent, the one the counselor's
-- screens (Student page "Parent", composer) pick first. Alerts stayed off and `added_by` held, so nothing reached a
-- self-controlled inbox, but a student could clutter the counselor's Parents directory and blast lists.
--
-- After this file, private.guardians_student_insert_guard (the existing BEFORE INSERT trigger, same name and WHEN
-- clause, so 20261108000003's restore list still matches) does, for an insert where the caller is the student
-- themselves (student_id = auth.uid()):
--   * is_primary := false (as it already does for alerts_enabled);
--   * refuses the insert with SQLSTATE 23514 when the student already has MAX_PARENTS (4) guardians, counting every
--     guardian on their record, counselor-added ones too (the same count the API uses). A per-student transaction
--     advisory lock makes parallel inserts take turns, so they can't all see "3" at once.
-- The API maps that 23514 to its usual 409 `guardians_full`, so a race that slips past the API's own count still gets
-- the normal answer.
--
-- Unchanged: counselors and write collaborators (no cap, may set is_primary), the service role (auth.uid() is null),
-- an AxIS trash restore (the trigger's WHEN clause skips it), `added_by` stamping, and every UPDATE/DELETE rule. A
-- student's UPDATE already can't change is_primary or student_id (guardians_student_update_guard).
-- Existing students with more than 4 rows keep them; they just can't add another until they're under the cap.
--
-- Deploy order: either. With this file first, the previous build's /me/guardians already refuses a 5th parent, so
-- only a race reaches the trigger, and it answers 400 "That value isn't allowed" instead of 409 until the new build
-- is out. With the code first, nothing changes until this file is applied. Not in REQUIRED_SCHEMA.

create or replace function private.guardians_student_insert_guard()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  caller uuid := (select auth.uid());
  max_parents constant integer := 4;  -- lib/myGuardians.ts MAX_PARENTS
  n integer;
begin
  -- An AxIS restore puts the deleted row back exactly as it was, so who added it is kept.
  if current_setting('meridies.axis_restore', true) = 'on' then
    return new;
  end if;
  if caller is not null and new.student_id = caller then
    new.alerts_enabled := false;
    new.is_primary := false;
    -- One student's inserts take turns, so parallel requests each count the rows the others just added.
    perform pg_advisory_xact_lock(hashtextextended('guardians_student_cap:' || new.student_id::text, 0));
    select count(*) into n from public.guardians where student_id = new.student_id;
    if n >= max_parents then
      raise exception 'You can add up to % parents or guardians', max_parents
        using errcode = '23514';
    end if;
  end if;
  new.added_by := caller;
  return new;
end;
$$;
revoke all on function private.guardians_student_insert_guard() from public, anon, authenticated;
