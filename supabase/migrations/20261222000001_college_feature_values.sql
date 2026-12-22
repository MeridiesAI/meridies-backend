-- List builder v2, phase 1: one college attribute value per SOURCE (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Changes after review", must-fix 2).
--
--   college_feature_values  one row per (college, attribute, source_type). A scrape can no longer overwrite an official
--                           number: each source keeps its own row, and which one counts is decided in code on every read
--                           (src/lib/featurePrecedence.ts: official ipeds/scorecard/clery/cds > the practice's counselor
--                           note > licensed > scraped; newer source_year, then newer extracted_at, inside a tier).
--                           `value` is 0-1 as scoring reads it; `raw` keeps the number before scaling (null for scraped),
--                           so scaling can change by recomputing instead of re-extracting.
--
-- Who reads and writes: public college data. Any signed-in user reads (like college_core_features); only the service
-- role writes. Approval gate attached.
--
-- The site crawl still writes college_core_features. A trigger mirrors every insert, update and delete there into the
-- 'scraped' row here, so the two stay in step whichever build is serving and nothing in the crawl had to change. The
-- backfill copies every existing college_core_features row as 'scraped' (every one came from the crawl).
--
-- Deploy order: either. Before this file the list builder reads college_core_features as it does today (it probes for
-- this table and falls back on 42P01/PGRST205); the serving build never reads this table. Additive only; not in
-- REQUIRED_SCHEMA. college_core_features is NOT dropped here: that goes in a later PR, after the crawl writes here
-- directly.

create table if not exists public.college_feature_values (
  college_id   uuid not null references public.colleges(id) on delete cascade,
  feature_key  text not null check (feature_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  source_type  text not null check (source_type in ('ipeds', 'scorecard', 'clery', 'cds', 'licensed', 'scraped')),
  source_year  smallint check (source_year is null or source_year between 1990 and 2100),
  value        numeric check (value is null or (value >= 0 and value <= 1)),
  raw          numeric,
  quote        text check (quote is null or length(quote) <= 2000),
  source_url   text check (source_url is null or (source_url ~ '^https?://' and length(source_url) <= 2000)),
  extracted_at timestamptz not null default now(),
  primary key (college_id, feature_key, source_type)
);

alter table public.college_feature_values enable row level security;
revoke all on public.college_feature_values from public, anon, authenticated;
grant select on public.college_feature_values to authenticated;
grant all on public.college_feature_values to service_role;

drop policy if exists college_feature_values_select on public.college_feature_values;
create policy college_feature_values_select on public.college_feature_values
  for select to authenticated using (true);

select private.attach_approval_gate('public.college_feature_values');

-- ---------------------------------------------------------------------------
-- Keep the 'scraped' row in step with college_core_features
-- ---------------------------------------------------------------------------

create or replace function private.mirror_core_feature()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    delete from public.college_feature_values
     where college_id = old.college_id and feature_key = old.feature_key and source_type = 'scraped';
    return old;
  end if;
  if tg_op = 'UPDATE' and (old.college_id, old.feature_key) is distinct from (new.college_id, new.feature_key) then
    delete from public.college_feature_values
     where college_id = old.college_id and feature_key = old.feature_key and source_type = 'scraped';
  end if;
  insert into public.college_feature_values (college_id, feature_key, source_type, source_year, value, raw, quote, source_url, extracted_at)
  values (new.college_id, new.feature_key, 'scraped', null, new.value, null, new.quote, new.source_url, new.extracted_at)
  on conflict (college_id, feature_key, source_type) do update
    set value = excluded.value, quote = excluded.quote, source_url = excluded.source_url, extracted_at = excluded.extracted_at;
  return new;
end;
$$;

revoke all on function private.mirror_core_feature() from public;

drop trigger if exists college_core_features_mirror on public.college_core_features;
create trigger college_core_features_mirror
  after insert or update or delete on public.college_core_features
  for each row execute function private.mirror_core_feature();

-- Backfill: every current row came from the site crawl.
insert into public.college_feature_values (college_id, feature_key, source_type, source_year, value, raw, quote, source_url, extracted_at)
select college_id, feature_key, 'scraped', null, value, null, quote, source_url, extracted_at
  from public.college_core_features
on conflict (college_id, feature_key, source_type) do nothing;
