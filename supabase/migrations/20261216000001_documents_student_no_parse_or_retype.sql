-- Documents: a student can no longer rewrite a file's extracted text or read status, or re-type a file someone
-- else uploaded, straight through PostgREST (bug sweep 2026-11-28, finding C7).
--
-- `parsed_data` is "the text of the stored file": only the extraction worker (service role) and the counselor-only
-- tracker write it, and AxIS, Coherence and the task tracker quote it as the file's contents. `documents_write`
-- lets a student update any column of a row about themselves (private.can_edit_student is true for the student),
-- and private.documents_guard_student_restricted (last body: 20261124000008) did not look at `parsed_data`,
-- `parse_status` or `parse_error`, nor at a move OUT of a kind. So with only their own login and the public anon
-- key a student could PATCH their counselor's transcript to read "Cumulative GPA 4.00" and mark it parsed, insert
-- their own upload with text already "extracted", or flip a counselor's `financial` file to `other`, which lifts
-- the sensitive-kind exclusion. The API already refused the re-type (src/routes/files.ts, "the type of what they
-- didn't upload stays"); the database did not.
--
-- After this file, for a client session whose role is student (the same callers the guard already holds):
--   - INSERT: parsed_data must be the default '{}', parse_status 'pending', parse_error null (the API's student
--     upload sends none of the three, so it gets exactly these defaults);
--   - UPDATE: parsed_data, parse_status and parse_error can't change at all;
--   - UPDATE: kind can't change on a row the student doesn't own (their own upload they may still re-type).
-- Everything else in the guard is 20261124000008's body, unchanged. Counselors, the service role (extraction
-- worker), postgres and SECURITY DEFINER functions (accept_invitation's filing trigger, transfer_caseload) are
-- untouched, exactly as before. Re-runnable (create or replace; the trigger from 20261016000001 already exists).
--
-- Deploy order: either. No build writes these columns from a student session (student uploads leave them at the
-- defaults; the tracker, confirm-types and extraction-retry are counselor-only; the worker is the service role),
-- and the student re-type of someone else's file is already a 403 in the API. Not in REQUIRED_SCHEMA.

create or replace function private.documents_guard_student_restricted()
returns trigger
language plpgsql
security invoker
set search_path = ''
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
  if coalesce(private.user_role(v_uid), '') <> 'student' then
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

revoke all on function private.documents_guard_student_restricted() from public, anon, authenticated;
