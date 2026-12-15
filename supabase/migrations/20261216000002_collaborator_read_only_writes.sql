-- Read-only collaborators can no longer write counselor-only tables straight through PostgREST
-- (bug sweep 2026-11-28, finding D3).
--
-- A counselor a student is shared with at `student_collaborators.access = 'read'` is meant to look, not change.
-- The API already holds them to that (every write route runs `resolveStudentId(..., "edit")` /
-- `assertCanEditStudent`), and `activities` and the other attach_student_policies tables refuse them in the
-- database too. But the write policies below were keyed on `private.is_counselor_of`, which is true for ANY
-- collaborator. With their own login and the public anon key a read-only collaborator could:
--   - insert a `meeting_notes` row with visibility 'shared' and `counselor_id` = the primary counselor (the student
--     reads a forged note "from" their counselor); the same for a 'sent' `family_reports` row;
--   - upsert `student_alert_prefs` with copy_parents = false (the family stops getting messages);
--   - raise `red_flags`, set the private `student_status_overrides`, overwrite `student_private_notes`, insert
--     `parent_alerts` (they count toward the throttle), write `narrative_flags`, `opportunity_matches`,
--     `alumni_records`, and put a student-visible (`shared_with_student`) `calendar_events` row on the student.
--
-- After this file every one of those writes needs `private.counselor_can_edit_student` (the primary counselor or a
-- 'write' collaborator; never the student themselves). Reads are unchanged: each table keeps a SELECT policy on
-- `is_counselor_of` (added here for the three whose only policy was FOR ALL). Where the table records who wrote the
-- row (`meeting_notes`, `family_reports`, `parent_alerts`) an insert must also name the caller as `counselor_id`;
-- every API insert already does. `alumni_records` keeps its existing `counselor_id = auth.uid()` check.
-- `calendar_events`: an owner may still keep a private event about a student they can only view (it is seen by
-- nobody else); a student-visible one needs edit access.
--
-- Not here: `student_learning_support` (the learning-support note) is finding D2, fixed by its own migration
-- (20261216000005). Service role (crons, the scheduled sweep), SECURITY DEFINER functions (`transfer_caseload`,
-- `close_admission_cycle`, `axis_trash_restore`, invitation triggers) bypass RLS and are unchanged. A read-only
-- collaborator who presses "Run sweep" now escalates nothing for the shared student (the claim updates 0 rows and is
-- reported as skipped), which is the intended read-only behaviour.
--
-- Deploy order: either. The API already refuses these writes to read-only collaborators, so no screen loses
-- anything whichever lands first. Not in REQUIRED_SCHEMA (no new table, column or function). Re-runnable.

-- ---- meeting_notes --------------------------------------------------------------------------------------------
drop policy if exists meeting_notes_write on public.meeting_notes;
drop policy if exists meeting_notes_insert_editor on public.meeting_notes;
drop policy if exists meeting_notes_update_editor on public.meeting_notes;
drop policy if exists meeting_notes_delete_editor on public.meeting_notes;
create policy meeting_notes_insert_editor on public.meeting_notes for insert to authenticated
  with check (counselor_id = (select auth.uid()) and private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy meeting_notes_update_editor on public.meeting_notes for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy meeting_notes_delete_editor on public.meeting_notes for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- narrative_flags (the student's own coherence-report policies are untouched) ------------------------------
drop policy if exists narrative_flags_write on public.narrative_flags;
drop policy if exists narrative_flags_insert_editor on public.narrative_flags;
drop policy if exists narrative_flags_update_editor on public.narrative_flags;
drop policy if exists narrative_flags_delete_editor on public.narrative_flags;
create policy narrative_flags_insert_editor on public.narrative_flags for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy narrative_flags_update_editor on public.narrative_flags for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy narrative_flags_delete_editor on public.narrative_flags for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- family_reports -------------------------------------------------------------------------------------------
drop policy if exists family_reports_write on public.family_reports;
drop policy if exists family_reports_insert_editor on public.family_reports;
drop policy if exists family_reports_update_editor on public.family_reports;
drop policy if exists family_reports_delete_editor on public.family_reports;
create policy family_reports_insert_editor on public.family_reports for insert to authenticated
  with check (counselor_id = (select auth.uid()) and private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy family_reports_update_editor on public.family_reports for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy family_reports_delete_editor on public.family_reports for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- red_flags (read stays on red_flags_select / red_flags_student_visible_task) ------------------------------
drop policy if exists red_flags_write_counselor on public.red_flags;
drop policy if exists red_flags_insert_editor on public.red_flags;
drop policy if exists red_flags_update_editor on public.red_flags;
drop policy if exists red_flags_delete_editor on public.red_flags;
create policy red_flags_insert_editor on public.red_flags for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy red_flags_update_editor on public.red_flags for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy red_flags_delete_editor on public.red_flags for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- parent_alerts (its FOR ALL policy was also its only read policy) -----------------------------------------
drop policy if exists parent_alerts_counselor on public.parent_alerts;
drop policy if exists parent_alerts_select_counselor on public.parent_alerts;
drop policy if exists parent_alerts_insert_editor on public.parent_alerts;
drop policy if exists parent_alerts_update_editor on public.parent_alerts;
drop policy if exists parent_alerts_delete_editor on public.parent_alerts;
create policy parent_alerts_select_counselor on public.parent_alerts for select to authenticated
  using (private.is_counselor_of(student_id, (select auth.uid())));
create policy parent_alerts_insert_editor on public.parent_alerts for insert to authenticated
  with check (counselor_id = (select auth.uid()) and private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy parent_alerts_update_editor on public.parent_alerts for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy parent_alerts_delete_editor on public.parent_alerts for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- opportunity_matches (the student's own suggestion policies are untouched) --------------------------------
drop policy if exists opportunity_matches_write_counselor on public.opportunity_matches;
drop policy if exists opportunity_matches_insert_editor on public.opportunity_matches;
drop policy if exists opportunity_matches_update_editor on public.opportunity_matches;
drop policy if exists opportunity_matches_delete_editor on public.opportunity_matches;
create policy opportunity_matches_insert_editor on public.opportunity_matches for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy opportunity_matches_update_editor on public.opportunity_matches for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy opportunity_matches_delete_editor on public.opportunity_matches for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- student_alert_prefs (read stays on student_alert_prefs_select) -------------------------------------------
drop policy if exists student_alert_prefs_write on public.student_alert_prefs;
drop policy if exists student_alert_prefs_insert_editor on public.student_alert_prefs;
drop policy if exists student_alert_prefs_update_editor on public.student_alert_prefs;
drop policy if exists student_alert_prefs_delete_editor on public.student_alert_prefs;
create policy student_alert_prefs_insert_editor on public.student_alert_prefs for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_alert_prefs_update_editor on public.student_alert_prefs for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_alert_prefs_delete_editor on public.student_alert_prefs for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- student_status_overrides (FOR ALL was its only read policy) ----------------------------------------------
drop policy if exists student_status_overrides_counselor on public.student_status_overrides;
drop policy if exists student_status_overrides_select_counselor on public.student_status_overrides;
drop policy if exists student_status_overrides_insert_editor on public.student_status_overrides;
drop policy if exists student_status_overrides_update_editor on public.student_status_overrides;
drop policy if exists student_status_overrides_delete_editor on public.student_status_overrides;
create policy student_status_overrides_select_counselor on public.student_status_overrides for select to authenticated
  using (private.is_counselor_of(student_id, (select auth.uid())));
create policy student_status_overrides_insert_editor on public.student_status_overrides for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_status_overrides_update_editor on public.student_status_overrides for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_status_overrides_delete_editor on public.student_status_overrides for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- student_private_notes (FOR ALL was its only read policy) -------------------------------------------------
drop policy if exists student_private_notes_counselor on public.student_private_notes;
drop policy if exists student_private_notes_select_counselor on public.student_private_notes;
drop policy if exists student_private_notes_insert_editor on public.student_private_notes;
drop policy if exists student_private_notes_update_editor on public.student_private_notes;
drop policy if exists student_private_notes_delete_editor on public.student_private_notes;
create policy student_private_notes_select_counselor on public.student_private_notes for select to authenticated
  using (private.is_counselor_of(student_id, (select auth.uid())));
create policy student_private_notes_insert_editor on public.student_private_notes for insert to authenticated
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_private_notes_update_editor on public.student_private_notes for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy student_private_notes_delete_editor on public.student_private_notes for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- alumni_records (read stays on alumni_records_select; the counselor_id check is kept) ---------------------
drop policy if exists alumni_records_write on public.alumni_records;
drop policy if exists alumni_records_insert_editor on public.alumni_records;
drop policy if exists alumni_records_update_editor on public.alumni_records;
drop policy if exists alumni_records_delete_editor on public.alumni_records;
create policy alumni_records_insert_editor on public.alumni_records for insert to authenticated
  with check (counselor_id = (select auth.uid()) and private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy alumni_records_update_editor on public.alumni_records for update to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())))
  with check (counselor_id = (select auth.uid()) and private.counselor_can_edit_student(student_id, (select auth.uid())));
create policy alumni_records_delete_editor on public.alumni_records for delete to authenticated
  using (private.counselor_can_edit_student(student_id, (select auth.uid())));

-- ---- calendar_events: a student-visible event needs edit access ------------------------------------------------
drop policy if exists calendar_events_insert on public.calendar_events;
drop policy if exists calendar_events_update on public.calendar_events;
create policy calendar_events_insert on public.calendar_events for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and (
      student_id is null
      or (
        private.is_counselor_of(student_id, (select auth.uid()))
        and (not coalesce(shared_with_student, false) or private.counselor_can_edit_student(student_id, (select auth.uid())))
      )
    )
  );
create policy calendar_events_update on public.calendar_events for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and (
      student_id is null
      or (
        private.is_counselor_of(student_id, (select auth.uid()))
        and (not coalesce(shared_with_student, false) or private.counselor_can_edit_student(student_id, (select auth.uid())))
      )
    )
  );
