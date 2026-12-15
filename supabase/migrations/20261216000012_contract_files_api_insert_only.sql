-- Contract library: only the API registers a contract, so the recorded SHA-256 is always the stored file's
-- (bug sweep 2026-11-28, finding C3).
--
-- 20261124000005 binds the family's typed-name acceptance to "the exact bytes": attaching a contract writes
-- "Contract file: <name> / File SHA-256: <contract_files.sha256>" into the agreement, and its body hash (which the
-- acceptance certificate records) covers that line. POST /pipeline/contracts computes size, type and SHA-256 from
-- the stored object. But the table also granted INSERT (every column, sha256 included) to `authenticated`, with a
-- policy that checked only workspace/admin/created_by, so a firm owner/admin or solo counselor could POST
-- /rest/v1/contract_files with any path in their own folder and the hash of a DIFFERENT document. The family then
-- got no file (serving re-hashes) but could still accept an agreement naming a hash the practice chose; it also
-- skipped the "not a real PDF/DOCX is removed" check.
--
-- After this file:
--   * `authenticated` (and `anon`) have no INSERT on public.contract_files and the insert policy is gone, so a
--     direct PostgREST insert is refused (42501). The API inserts with the service role after its own checks
--     (approved counselor, admin of the practice, a path in the practice's own folder, created_by = caller, the
--     bytes read back, sniffed and hashed).
--   * A BEFORE INSERT trigger refuses any insert made as `authenticated` or `anon`, as a second line should a
--     grant ever come back. postgres and service_role pass.
--   * Unchanged: SELECT (members), UPDATE of (name, archived_at) for an admin, no DELETE, the approval gate, the
--     agreements guard.
--
-- Deploy order: CODE FIRST. This PR's API inserts with the service role, which works with or without this file.
-- If this file is applied while the PREVIOUS build is still serving, registering a new contract answers an error
-- (its insert runs on the caller's client and is now refused) until the new build is live; listing, viewing,
-- archiving and attaching existing contracts keep working. Not in REQUIRED_SCHEMA. Re-runnable.

drop policy if exists contract_files_insert on public.contract_files;

revoke insert on public.contract_files from public, anon, authenticated;

create or replace function private.contract_files_client_insert_guard()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
begin
  if coalesce(current_setting('role', true), 'none') in ('authenticated', 'anon') then
    raise exception 'Upload contracts through Meridies' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.contract_files_client_insert_guard() from public, anon, authenticated;

drop trigger if exists contract_files_client_insert_guard on public.contract_files;
create trigger contract_files_client_insert_guard
  before insert on public.contract_files
  for each row execute function private.contract_files_client_insert_guard();

comment on table public.contract_files is
  'The practice''s contract library (PDF/DOCX). Members read; a firm owner/admin or the solo counselor renames and archives. Only the API (service role) inserts, after hashing the stored bytes, so sha256 is always the file''s (20261216000012).';
