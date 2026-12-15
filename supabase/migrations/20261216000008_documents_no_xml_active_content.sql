-- Documents bucket: XML files (and any "+xml" type) are refused like SVG and HTML already are
-- (bug sweep 2026-11-28, finding C2, app S1).
--
-- 20261115000001 made Storage's insert policy and the documents guard refuse a file whose stored or
-- declared type is SVG, HTML or XHTML (private.is_active_content). A browser runs script from XML too:
-- an `<svg>` or XHTML document stored as `text/xml` or `application/xml` ran its script when a counselor
-- opened the student's file (a top-level signed link, or the Resume adjuster's iframe). The script runs
-- on the Storage site, not the app's, so it can't read the counselor's session, but it can draw a
-- convincing "sign in again" form. A student only needed their own login: PUT the object straight to
-- Storage as `text/xml` under a `.pdf` name, then register it as `application/pdf`.
--
-- private.is_active_content now also answers true for:
--   - text/xml, application/xml, text/xsl and every `<type>/<anything>+xml` (what browsers treat as
--     an XML document; image/svg+xml and application/xhtml+xml were already listed);
--   - a type with a comma in it (a browser reading `application/pdf, text/xml` uses the last type, so
--     the first one is never trusted); no real file type carries a comma;
--   - names ending .xml, .xsl, .xslt, .rss, .atom, .rdf or .mml, besides .svg/.svgz/.html/.htm/.xht/.xhtml;
--   - leading or trailing whitespace of any kind around the type (tabs too, not only spaces).
-- Everything that calls it gets the wider rule at once: Storage's student_documents_insert policy, the
-- documents guard (private.documents_guard_storage_path) and, once its PR lands, the invitation
-- documents guard (20261216000004). The API's own check (src/lib/storagePath.ts isActiveContentFile)
-- matches it in the same PR. Service-role writes are untouched, as before.
--
-- The bucket still has no allowed_mime_types: task attachments, the Colleges tab and Drive imports
-- take any type, so an allowlist would refuse files uploaded today. Files already stored as XML stay
-- where they are (none is expected; the app opens student files as a download or through the viewer
-- from its own PR, so an old one can't run script either). Renaming such an old row through PostgREST
-- is refused by the guard from now on, as for SVG.
--
-- Deploy order: either. With this file first, the previous build only loses XML uploads, which no
-- screen offers. With the code first, the API refuses XML registration and the database still lets a
-- direct Storage upload through until this applies. Not in REQUIRED_SCHEMA (no new object).

create or replace function private.is_active_content(p_filename text, p_mime text)
returns boolean
language sql
immutable
set search_path to 'pg_temp'
as $$
  select position(',' in coalesce(p_mime, '')) > 0
      or lower(regexp_replace(split_part(coalesce(p_mime, ''), ';', 1), '^[[:space:]]+|[[:space:]]+$', '', 'g'))
           ~ '^(text/html|text/xml|text/xsl|application/xml|[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]*\+xml)$'
      or regexp_replace(coalesce(p_filename, ''), '[[:space:]]+$', '')
           ~* '\.(svgz?|html?|xht(ml)?|xml|xslt?|rss|atom|rdf|mml)$';
$$;
revoke all on function private.is_active_content(text, text) from public, anon;
grant execute on function private.is_active_content(text, text) to authenticated;

comment on function private.is_active_content(text, text) is
  'True for a file a browser would run script from: SVG, HTML/XHTML, any XML type (text/xml, application/xml, text/xsl, */*+xml), a type list with a comma, or such a file name. Used by Storage''s student_documents_insert policy and the documents guards (20261115000001, 20261216000008).';
