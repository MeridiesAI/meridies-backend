-- "Hide from the student" rules decide by the relationship as well as the role (bug sweep 2026-11-28, D6 follow-up).
--
-- 20261216000003 stopped a rostered student from switching their account to counselor. But the rules that hide
-- counselor-only rows from a student still asked only "is the viewer's role student?", while
-- can_view_student(self, self) stays true for anyone. So any future path that changes a student's role (a new
-- SECURITY DEFINER function, a support fix by hand, a bug) would again un-hide that student's own waived
-- recommendation letters, IEP/504 and counselor-only files, hidden tasks and everything hanging off them.
--
-- After this file the viewer counts as the student when the row is theirs (student_id = auth.uid()) OR their role is
-- student. Keeping the role test means every rule is only stricter than before: a counselor, collaborator or admin is
-- never the student_id of a row, so nothing they see or write changes.
--
-- Changed (all RESTRICTIVE, to authenticated; names unchanged):
--   reads   documents_student_restricted_select, deliverables_student_visible, deliverable_stages_student_visible,
--           deliverable_documents_student_visible, deliverable_documents_student_restricted_select,
--           deliverable_tracker_checks_student_visible_task, draft_quality_checks_student_visible_task,
--           message_deliveries_student_visible_task, progress_events_student_visible_task,
--           red_flags_student_visible_task
--   writes  documents_student_scope_insert/update, document_links_student_scope_insert/update,
--           folders_student_no_create
--   trigger private.documents_guard_student_restricted (FERPA / AI settings, file text, restricted kinds) now also
--           applies when the document is about the writer (old or new student_id).
-- Already relationship-keyed, untouched: student_private_notes, student_status_overrides (is_counselor_of),
-- recommendations, research_runs (student_id <> uid).
--
-- Deploy order: either. No API code depends on this file. Not in REQUIRED_SCHEMA (no new table, column or function).
-- Re-runnable: drop policy if exists / create or replace.

-- The viewer is NOT the student for this row:
--   coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
--   and student_id is distinct from (select auth.uid())

-- 1. Reads -----------------------------------------------------------------------------------------------------------
drop policy if exists documents_student_restricted_select on public.documents;
create policy documents_student_restricted_select on public.documents
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or owner_id = (select auth.uid())
    or not ((kind = 'recommendation-letter' and ferpa_waived) or kind in ('iep-504', 'counselor-only'))
  );

drop policy if exists deliverables_student_visible on public.deliverables;
create policy deliverables_student_visible on public.deliverables
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or visible_to_student
  );

drop policy if exists deliverable_stages_student_visible on public.deliverable_stages;
create policy deliverable_stages_student_visible on public.deliverable_stages
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or exists (select 1 from public.deliverables d
               where d.id = deliverable_stages.deliverable_id and d.visible_to_student)
  );

drop policy if exists deliverable_documents_student_visible on public.deliverable_documents;
create policy deliverable_documents_student_visible on public.deliverable_documents
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or exists (select 1 from public.deliverables d
               where d.id = deliverable_documents.deliverable_id and d.visible_to_student)
  );

drop policy if exists deliverable_documents_student_restricted_select on public.deliverable_documents;
create policy deliverable_documents_student_restricted_select on public.deliverable_documents
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or document_id is null
    or exists (select 1 from public.documents d where d.id = deliverable_documents.document_id)
  );

drop policy if exists deliverable_tracker_checks_student_visible_task on public.deliverable_tracker_checks;
create policy deliverable_tracker_checks_student_visible_task on public.deliverable_tracker_checks
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or deliverable_id is null
    or exists (select 1 from public.deliverables d
               where d.id = deliverable_tracker_checks.deliverable_id and d.visible_to_student)
  );

drop policy if exists draft_quality_checks_student_visible_task on public.draft_quality_checks;
create policy draft_quality_checks_student_visible_task on public.draft_quality_checks
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or deliverable_id is null
    or exists (select 1 from public.deliverables d
               where d.id = draft_quality_checks.deliverable_id and d.visible_to_student)
  );

drop policy if exists message_deliveries_student_visible_task on public.message_deliveries;
create policy message_deliveries_student_visible_task on public.message_deliveries
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or deliverable_id is null
    or exists (select 1 from public.deliverables d
               where d.id = message_deliveries.deliverable_id and d.visible_to_student)
  );

drop policy if exists progress_events_student_visible_task on public.progress_events;
create policy progress_events_student_visible_task on public.progress_events
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or deliverable_id is null
    or exists (select 1 from public.deliverables d
               where d.id = progress_events.deliverable_id and d.visible_to_student)
  );

drop policy if exists red_flags_student_visible_task on public.red_flags;
create policy red_flags_student_visible_task on public.red_flags
  as restrictive for select to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or deliverable_id is null
    or exists (select 1 from public.deliverables d
               where d.id = red_flags.deliverable_id and d.visible_to_student)
  );

-- 2. Writes ----------------------------------------------------------------------------------------------------------
drop policy if exists documents_student_scope_insert on public.documents;
create policy documents_student_scope_insert on public.documents
  as restrictive for insert to authenticated
  with check (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or (student_id = (select auth.uid())
        and (folder_id is null or private.is_student_folder_of(folder_id, (select auth.uid()))))
  );

drop policy if exists documents_student_scope_update on public.documents;
create policy documents_student_scope_update on public.documents
  as restrictive for update to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or student_id = (select auth.uid())
  )
  with check (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or (student_id = (select auth.uid())
        and (folder_id is null or private.is_student_folder_of(folder_id, (select auth.uid()))))
  );

drop policy if exists document_links_student_scope_insert on public.document_links;
create policy document_links_student_scope_insert on public.document_links
  as restrictive for insert to authenticated
  with check (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or (student_id = (select auth.uid())
        and (folder_id is null or private.is_student_folder_of(folder_id, (select auth.uid()))))
  );

drop policy if exists document_links_student_scope_update on public.document_links;
create policy document_links_student_scope_update on public.document_links
  as restrictive for update to authenticated
  using (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or student_id = (select auth.uid())
  )
  with check (
    (coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
      and student_id is distinct from (select auth.uid()))
    or (student_id = (select auth.uid())
        and (folder_id is null or private.is_student_folder_of(folder_id, (select auth.uid()))))
  );

drop policy if exists folders_student_no_create on public.folders;
create policy folders_student_no_create on public.folders
  as restrictive for insert to authenticated
  with check (
    coalesce((select private.user_role((select auth.uid()))), '') <> 'student'
    and student_id is distinct from (select auth.uid())
  );

-- 3. The documents guard trigger -------------------------------------------------------------------------------------
-- Body unchanged from 20261216000001 (C7) except the early return: it now also runs when the document is about the
-- writer (the new row's student_id, or the old one's on UPDATE).
create or replace function private.documents_guard_student_restricted()
returns trigger
language plpgsql
set search_path to 'public','pg_temp'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if v_uid is null then
    return new;
  end if;
  if coalesce(private.user_role(v_uid), '') <> 'student'
     and new.student_id is distinct from v_uid
     and (tg_op = 'INSERT' or old.student_id is distinct from v_uid) then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.ai_access is distinct from 'default' or new.ferpa_waived is distinct from false then
      raise exception 'Only your counselor can change those settings' using errcode = '42501';
    end if;
    if new.kind_confirmed is distinct from true or new.kind_guess is not null or new.extraction_requested_at is not null
       or new.extraction_attempts is distinct from 0 or new.extraction_lease_until is not null then
      raise exception 'Only your counselor can change those settings' using errcode = '42501';
    end if;
    -- C7: a new file's text comes from the extraction worker, never from the student.
    if new.parsed_data is distinct from '{}'::jsonb or new.parse_status is distinct from 'pending'
       or new.parse_error is not null then
      raise exception 'A file''s text is read from the file itself' using errcode = '42501';
    end if;
  else
    if new.ai_access is distinct from old.ai_access or new.ferpa_waived is distinct from old.ferpa_waived then
      raise exception 'Only your counselor can change those settings' using errcode = '42501';
    end if;
    if new.kind_confirmed is distinct from old.kind_confirmed
       or new.kind_guess is distinct from old.kind_guess
       or new.extraction_requested_at is distinct from old.extraction_requested_at
       or new.extraction_attempts is distinct from old.extraction_attempts
       or new.extraction_lease_until is distinct from old.extraction_lease_until then
      raise exception 'Only your counselor can change those settings' using errcode = '42501';
    end if;
    -- C7: the extracted text and its read status belong to the extraction worker.
    if new.parsed_data is distinct from old.parsed_data
       or new.parse_status is distinct from old.parse_status
       or new.parse_error is distinct from old.parse_error then
      raise exception 'A file''s text is read from the file itself' using errcode = '42501';
    end if;
    -- C7: the type of a file the student didn't upload stays (financial -> other would lift the AI exclusion).
    if new.kind is distinct from old.kind and old.owner_id is distinct from v_uid then
      raise exception 'Only the person who uploaded this file can change its type' using errcode = '42501';
    end if;
  end if;

  if new.kind in ('recommendation-letter', 'iep-504', 'counselor-only')
     and new.owner_id is distinct from v_uid
     and (tg_op = 'INSERT' or new.kind is distinct from old.kind) then
    raise exception 'Only your counselor can file a document under that kind' using errcode = '42501';
  end if;
  return new;
end;
$function$;
