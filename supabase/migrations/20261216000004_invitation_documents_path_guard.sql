-- Staged invitation documents: a counselor can no longer claim someone else's file through an invitation
-- (bug sweep 2026-11-28, finding C1, with D1 merged into it).
--
-- What was wrong: `invitation_documents` (20261124000008) had no path rule in the database. POST
-- /invites/:id/documents checks the path (it must be `<counselor id>/<invitation id>/<one file name>`, not active
-- content, not over another user's object), but the table's RLS policy lets the counselor INSERT and UPDATE it
-- straight through PostgREST with any `storage_path`. When the student accepts, the SECURITY DEFINER trigger
-- `private.invitation_documents_on_accepted` copies each staged row into `documents` as the function owner, so
-- `private.documents_guard_storage_path` (which holds only the `authenticated`/`anon` roles) never ran. A dishonest
-- counselor who knew the path of a file that had lost its row (a deleted student's upload, an AxIS-trashed file,
-- an older orphan) could stage it on their own invitation, have a throwaway student accept, and then own a
-- `documents` row for it: download it, delete it, and have its text extracted into AxIS. The staged-row DELETE
-- route also removes the row's object with the service role, which reached the same objects.
--
-- After this file:
--   1. A BEFORE INSERT OR UPDATE trigger on `invitation_documents` holds every client write (roles
--      `authenticated`/`anon`) to the API's own rules: on INSERT the path must be
--      `<auth.uid()>/<invitation_id>/<one segment>`, pass private.document_storage_path_ok, not be active content
--      (SVG/HTML) and not be another user's object (private.document_path_taken_by_other); on UPDATE the bucket,
--      storage_path, filename, mime_type and counselor_id can't change. Moving a row to another invitation
--      (`invitation_id`, what a resend does in lib/invitationDocuments.ts moveStagedDocuments) stays allowed; the
--      existing policy already requires that invitation to be the counselor's own pending one.
--   2. The accept trigger files a staged row only when its path is `<counselor id>/<an invitation of that
--      counselor>/<one segment>`, passes document_storage_path_ok, and no object at that path belongs to anyone but
--      the counselor. Rows that fail (only ever written around the API, e.g. before this file) are dropped from the
--      staging table without being filed. The second segment may be any of the counselor's invitations, not only the
--      accepted one, because a resend moves rows to the new invitation without moving the object.
--   3. Staged rows already in the table that fail the accept trigger's rule are deleted (rows only; no Storage object
--      is touched). The API never wrote such a row, so this removes only rows written around it, which could otherwise
--      still be filed later or steer DELETE /invites/:id/documents/:docId's service-role object removal onto another
--      user's file.
--
-- Redefines: private.invitation_documents_on_accepted() (body otherwise as 20261124000008). Adds:
-- private.invitation_documents_path_fileable(uuid, text, text) (the accept rule, used by the trigger and the cleanup),
-- private.invitation_documents_guard_path() and trigger invitation_documents_guard_path on
-- public.invitation_documents. No new table, no policy change.
--
-- Deploy order: either. The API already writes only paths that pass these checks, so the current build loses
-- nothing; the previous build is equally unaffected. Not in REQUIRED_SCHEMA (nothing new is read).
-- Re-runnable.

create or replace function private.invitation_documents_guard_path()
returns trigger
language plpgsql
set search_path to 'private', 'public', 'pg_temp'
as $$
declare
  v_uid uuid := auth.uid();
  v_prefix text;
begin
  -- service_role, postgres and SECURITY DEFINER functions are trusted writers (same rule as
  -- documents_guard_storage_path).
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.bucket is distinct from old.bucket
       or new.storage_path is distinct from old.storage_path
       or new.filename is distinct from old.filename
       or new.mime_type is distinct from old.mime_type
       or new.counselor_id is distinct from old.counselor_id then
      raise exception 'A staged file can''t be changed, only removed and added again' using errcode = '42501';
    end if;
    return new;
  end if;

  if v_uid is null then
    raise exception 'That file path isn''t one the app uploads to' using errcode = '23514';
  end if;
  if new.bucket is distinct from 'student-documents' then
    raise exception 'Files are registered in the documents bucket only' using errcode = '23514';
  end if;
  if private.is_active_content(new.filename, new.mime_type)
     or private.is_active_content(new.storage_path, null) then
    raise exception 'SVG and HTML files can''t be filed' using errcode = '23514';
  end if;
  v_prefix := v_uid::text || '/' || new.invitation_id::text || '/';
  if new.storage_path is null
     or left(new.storage_path, length(v_prefix)) <> v_prefix
     or length(new.storage_path) <= length(v_prefix)
     or strpos(substr(new.storage_path, length(v_prefix) + 1), '/') > 0
     or not private.document_storage_path_ok(new.storage_path)
     or private.document_path_taken_by_other(new.storage_path) then
    raise exception 'That file path isn''t one the app uploads to' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function private.invitation_documents_guard_path() from public, anon, authenticated;

drop trigger if exists invitation_documents_guard_path on public.invitation_documents;
create trigger invitation_documents_guard_path
  before insert or update on public.invitation_documents
  for each row execute function private.invitation_documents_guard_path();

-- ---------------------------------------------------------------------------
-- The accept rule: `<counselor id>/<one of their invitations>/<one segment>`, a path the app writes, and no object of
-- anyone else's at that name.
-- ---------------------------------------------------------------------------

create or replace function private.invitation_documents_path_fileable(p_counselor uuid, p_bucket text, p_path text)
returns boolean
language sql
stable
security definer
set search_path to 'pg_catalog', 'pg_temp'
as $$
  select p_bucket = 'student-documents'
     and private.document_storage_path_ok(p_path)
     and cardinality(string_to_array(p_path, '/')) = 3
     and split_part(p_path, '/', 1) = p_counselor::text
     and exists (
       select 1 from public.invitations i
        where i.id::text = split_part(p_path, '/', 2)
          and i.counselor_id = p_counselor
     )
     and not exists (
       select 1 from storage.objects o
        where o.bucket_id = 'student-documents'
          and o.name = p_path
          and o.owner_id is distinct from p_counselor::text
     );
$$;

revoke all on function private.invitation_documents_path_fileable(uuid, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Accepting the invitation files only staged rows whose path is the counselor's own staging path.
-- ---------------------------------------------------------------------------

create or replace function private.invitation_documents_on_accepted()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_folder uuid;
begin
  if new.status = 'accepted' and new.accepted_by is not null
     and (old.status is distinct from 'accepted' or old.accepted_by is distinct from new.accepted_by)
     and exists (select 1 from public.invitation_documents where invitation_id = new.id) then

    -- Idempotent; does not depend on whether profiles_student_folder has already fired.
    v_folder := private.ensure_student_folder(new.accepted_by, new.counselor_id);

    -- Files kept out of AI by default (the sort's keepOut kinds) are not queued for text extraction.
    -- Only `<counselor id>/<one of their invitations>/<file>` paths, never over another user's object (C1).
    insert into public.documents
      (owner_id, student_id, folder_id, bucket, storage_path, filename, title, mime_type, size_bytes,
       kind, source, available_to_llm, uploaded_by, extraction_requested_at)
    select d.counselor_id, new.accepted_by, v_folder, d.bucket, d.storage_path, d.filename, d.title, d.mime_type,
           d.size_bytes, d.kind, 'upload',
           d.kind not in ('financial', 'iep-504', 'counselor-only'),
           d.counselor_id,
           case when d.kind not in ('financial', 'iep-504', 'counselor-only') then now() end
      from public.invitation_documents d
     where d.invitation_id = new.id
       and private.invitation_documents_path_fileable(d.counselor_id, d.bucket, d.storage_path)
    on conflict (bucket, storage_path) do nothing;

    delete from public.invitation_documents where invitation_id = new.id;
  end if;
  return new;
end;
$$;

revoke all on function private.invitation_documents_on_accepted() from public, anon, authenticated;

drop trigger if exists invitation_documents_on_accepted on public.invitations;
create trigger invitation_documents_on_accepted
  after update on public.invitations
  for each row execute function private.invitation_documents_on_accepted();

-- Rows written around the API before this file (see 3. above). Rows only; Storage is not touched.
delete from public.invitation_documents d
 where not private.invitation_documents_path_fileable(d.counselor_id, d.bucket, d.storage_path);
