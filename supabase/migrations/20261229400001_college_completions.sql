-- List builder v2: IPEDS Completions, bachelor's degrees awarded per 6-digit CIP program (spec
-- docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Majors": same 6-digit code 1.0, same 4-digit group 0.7, same
-- 2-digit family 0.4). college_fields_of_study (Scorecard) only has 4-digit groups; this is the 6-digit level.
--
--   college_completions  one row per (college, 6-digit CIP, data year). Loaded by scripts/ingest/ipeds-completions.ts
--                        from the NCES file C<year>_A.zip (https://nces.ed.gov/ipeds/datacenter/data/C2024_A.zip is
--                        the 2023-24 award year), award level 5 (bachelor's) only.
--     cip6                 '110701' (the NCES code 11.0701 without the dot, like college_fields_of_study's '1107')
--     awards               first-major bachelor's degrees awarded (CTOTALT where MAJORNUM = 1). 0 = the program is
--                          reported but had no graduates that year (still offered).
--     second_major_awards  second-major degrees (MAJORNUM = 2); null when the school reported none for this code.
--     data_year            the year the award year ENDS (2024 = July 2023 to June 2024), as NCES names the file.
--   Every load keeps older years; readers use each college's newest data_year (public.list_v2_completions).
--
-- Who reads and writes: public college data, like college_fields_of_study. Any signed-in user reads; only the service
-- role writes. Approval gate attached.
--
-- Deploy order: either. Nothing reads this table yet (a later PR wires 6-digit majors into v2 matching). Additive only;
-- not in REQUIRED_SCHEMA. Re-runnable.

create table if not exists public.college_completions (
  college_id          uuid not null references public.colleges(id) on delete cascade,
  cip6                text not null check (cip6 ~ '^[0-9]{6}$'),
  data_year           smallint not null check (data_year between 2000 and 2100),
  awards              integer not null check (awards >= 0),
  second_major_awards integer check (second_major_awards is null or second_major_awards >= 0),
  source_url          text not null check (source_url ~ '^https://' and length(source_url) <= 500),
  source_verified_at  timestamptz not null,
  primary key (college_id, cip6, data_year)
);

-- "Which schools award this program?" (the form's major search, later the candidate filter).
create index if not exists college_completions_cip6_idx on public.college_completions (cip6, data_year);

alter table public.college_completions enable row level security;
revoke all on public.college_completions from public, anon, authenticated;
grant select on public.college_completions to authenticated;
grant all on public.college_completions to service_role;

drop policy if exists college_completions_select on public.college_completions;
create policy college_completions_select on public.college_completions
  for select to authenticated using (true);

select private.attach_approval_gate('public.college_completions');
