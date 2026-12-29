-- List builder v2, phase 4: raw Common Data Set numbers (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Data pipeline" -> "Common Data Set" and "Storage").
--
--   college_cds  one row per (college, CDS year, field): the number exactly as the college's CDS states it, for the
--                sections C1 (applicants, admits), C9 (SAT/ACT), C11-C12 (GPA), C21-C22 (early plans), F1 (housing,
--                Greek life), H2/H2A (aid) and I-3 (class sections). `source_year` is the fall the CDS describes
--                (CDS 2024-2025 -> 2024). The fixed field list lives in code (src/lib/cds/cdsFields.ts); the check
--                below keeps keys well formed, the import script refuses unknown ones.
--
-- The 0-1 attribute values derived from these numbers go to college_feature_values with source_type 'cds' (one row
-- per college and attribute, newest CDS wins), never to college_core_features. Raw numbers stay here so the scaling can
-- change by recomputing, not re-extracting.
--
-- Written only by scripts/ingest/cds-import.ts, from a review file a person has checked (never straight from the
-- extractor). Who reads: public college data, so any signed-in user (like college_feature_values); only the service
-- role writes. Approval gate attached.
--
-- Deploy order: either. Nothing in the serving build reads this table; the list builder v2 reads only the derived
-- college_feature_values rows. Additive only; not in REQUIRED_SCHEMA.

create table if not exists public.college_cds (
  college_id   uuid not null references public.colleges(id) on delete cascade,
  unitid       integer not null check (unitid > 0),
  source_year  smallint not null check (source_year between 2000 and 2100),
  section      text not null check (section in ('C1', 'C9', 'C11', 'C12', 'C21', 'C22', 'F1', 'H2', 'H2A', 'I3')),
  field_key    text not null check (field_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  value        numeric not null check (value >= 0 and value <= 10000000),
  -- How it was read: straight from the college's spreadsheet, from PDF text by the fixed template (every number
  -- verbatim in the text), or typed by the reviewer.
  method       text not null check (method in ('xlsx', 'pdf-ai', 'manual')),
  quote        text check (quote is null or length(quote) <= 500),
  source_url   text not null check (source_url ~ '^https://' and length(source_url) <= 2000),
  imported_at  timestamptz not null default now(),
  primary key (college_id, source_year, field_key)
);

create index if not exists college_cds_unitid_idx on public.college_cds (unitid, source_year);

alter table public.college_cds enable row level security;
revoke all on public.college_cds from public, anon, authenticated;
grant select on public.college_cds to authenticated;
grant all on public.college_cds to service_role;

drop policy if exists college_cds_select on public.college_cds;
create policy college_cds_select on public.college_cds
  for select to authenticated using (true);

select private.attach_approval_gate('public.college_cds');
