-- The college catalog in one read, for the API's in-memory copy (speed work, 2026-12-23).
--
-- The catalog is reference data: every table below has one SELECT policy, `using (true)` for authenticated, plus the
-- account gate the API applies itself, and only ingests and Meridies' own tools write it. Search, the "Add a school"
-- box, Recommended, Compare and a college's profile each read it again in 4 to 16 requests, and search_colleges spends
-- 50 to 300 ms of database time per keystroke. The API (lib/collegeCatalogStore.ts) now keeps a copy in memory and
-- asks for it here:
--
--   * public.college_catalog_snapshot(known)  what search, suggest and the cards need, for every school, in one
--       answer (a function's scalar json is not cut at PostgREST's max_rows). With the version the caller already has
--       it answers `unchanged` and reads no catalog row, so asking once a minute costs next to nothing.
--   * public.college_records(ids)  every row a profile, its extras, its majors and Compare show, for a few schools:
--       one request instead of 10 + 16 + 4.
--   * private.college_catalog_version()  a number that moves whenever a row of any catalog table is inserted, updated
--       or deleted (Postgres' own per-table counters, up to about 10 seconds behind the commit).
--   * public.roster_college_lists()  the caller's own students' lists, for Recommended: one request instead of the
--       roster, then 200 students at a time. Read as the caller, under RLS, and never cached.
--
-- Access: all SECURITY INVOKER. The three catalog functions are for service_role only (the API's copy belongs to no
-- caller); roster_college_lists is for authenticated and sees exactly what the caller's own policies let it see.
-- A table whose SELECT policy ever stops being "any signed-in user" has to leave these three functions.
--
-- Deploy order: either. Without this file the API reads the tables one by one, as before (PGRST202).
-- Re-runnable. Not in REQUIRED_SCHEMA. No table, column or policy changes.

create or replace function private.college_catalog_version()
returns text
language sql
volatile
security invoker
set search_path = ''
as $$
  select coalesce(sum(
           pg_catalog.pg_stat_get_tuples_inserted(c.oid)
         + pg_catalog.pg_stat_get_tuples_updated(c.oid)
         + pg_catalog.pg_stat_get_tuples_deleted(c.oid)), 0)::text
         -- A TRUNCATE or a rewrite moves no counter but gives the table a new file.
         || '-' || coalesce(sum(c.relfilenode::bigint), 0)::text
  from pg_catalog.pg_class c
  where c.relnamespace = 'public'::regnamespace
    and c.relkind = 'r'
    and c.relname = any (array[
      'colleges', 'college_accessibility', 'college_admission_factors', 'college_admission_stats',
      'college_admitted_profiles', 'college_aid_band_ratings', 'college_aid_profiles', 'college_aid_ratings',
      'college_application_requirements', 'college_cds_editions', 'college_cds_factors', 'college_course_requirements',
      'college_fields_of_study', 'college_intel_profiles', 'college_list_profiles', 'college_logos',
      'college_major_admit_rates', 'college_major_admit_stats', 'college_majors', 'college_photos', 'college_policies',
      'college_profile_facts', 'college_programs', 'college_rigor_flags', 'college_site_info', 'college_stats',
      'college_supplements'])
$$;

revoke all on function private.college_catalog_version() from public, anon, authenticated;
grant execute on function private.college_catalog_version() to service_role;

-- VOLATILE on purpose: the version is read in one statement and the rows in the next, so a write that lands in
-- between is in the rows and not in the version (one needless reload), never the other way round (a stale copy).
create or replace function public.college_catalog_snapshot(p_known text default null)
returns json
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_version text := private.college_catalog_version();
begin
  if p_known is not null and p_known = v_version then
    return json_build_object('version', v_version, 'unchanged', true);
  end if;

  return (
    with ranked as materialized (
      select c.*,
             (row_number() over (order by c.name, c.id) - 1)::int as pos,
             -- The database's own order of names, so memory sorts them as ORDER BY name does.
             (dense_rank() over (order by c.name))::int as name_rank,
             -- The table's own order, which a read that names no order (`id in (...)`) comes back in.
             (row_number() over (order by c.ctid))::int as stored_at
      from public.colleges c
    )
    select json_build_object(
      'version', v_version,
      'colleges', (
        select coalesce(json_agg(json_build_array(
                 r.id, r.name, r.slug, r.aka, r.initials, r.brand_color, r.city, r.state, r.control, r.size,
                 r.acceptance_rate, r.test_policy, r.website, r.deadlines, r.unitid,
                 r.search_name, r.search_aka, r.search_aka_list, pg_catalog.tsvector_to_array(r.search_doc), r.name_rank, r.stored_at,
                 case when s.college_id is null then null else json_build_array(
                   s.admit_rate, s.sat_total_25, s.sat_total_75, s.act_25, s.act_75, s.avg_net_price, s.net_price_by_income,
                   s.undergrad_enrollment, s.source_verified_at, s.data_year, s.control, s.locale, s.hbcu, s.hsi,
                   s.women_only, s.religious_affiliation, s.latitude, s.longitude) end
               ) order by r.pos), '[]'::json)
        from ranked r left join public.college_stats s on s.college_id = r.id),
      -- Bachelor's programs, each title once with the schools (by position) that offer it.
      'programs', (
        select coalesce(json_agg(json_build_array(p.cip_code, p.title, lower(p.title), p.words, p.at)), '[]'::json)
        from (
          select f.cip_code, f.title, pg_catalog.tsvector_to_array(f.search_title) as words, json_agg(r.pos order by r.pos) as at
          from public.college_fields_of_study f join ranked r on r.id = f.college_id
          where f.credential_level = 3
          group by f.cip_code, f.title, f.search_title
          order by f.cip_code, f.title
        ) p),
      'lists', (select coalesce(json_agg(row_to_json(l)), '[]'::json) from public.college_list_profiles l),
      'ratings', (
        select coalesce(json_agg(json_build_array(x.college_id, x.kind, x.rating)), '[]'::json)
        from public.college_aid_ratings x),
      'facts', (
        select coalesce(json_agg(json_build_array(x.college_id, x.net_price_by_income)), '[]'::json)
        from public.college_profile_facts x),
      'factors', (
        select coalesce(json_agg(json_build_array(x.college_id, x.test_policy)), '[]'::json)
        from public.college_admission_factors x),
      'policies', (
        select coalesce(json_agg(json_build_array(x.college_id, x.superscore, x.css_profile_required, x.stars_required)), '[]'::json)
        from public.college_policies x),
      'photos', (
        select coalesce(json_agg(json_build_array(
                 x.college_id, x.storage_path, x.thumb_path, x.width, x.height, x.credit, x.license, x.license_url,
                 x.source_url, x.commons_title)), '[]'::json)
        from public.college_photos x),
      'logos', (
        select coalesce(json_agg(json_build_array(x.college_id, x.storage_path, x.checked_at)), '[]'::json)
        from public.college_logos x),
      'facets', public.college_search_facets(),
      -- What private.search_norm makes of the accented Latin letters and curly quotes, so a typed query is
      -- normalized in memory exactly as here. A letter this leaves out is searched in SQL.
      'letters', (
        select json_object_agg(l.ch, l.plain)
        from (
          select chr(i) as ch, lower(extensions.unaccent('extensions.unaccent'::regdictionary, chr(i))) as plain
          from (select generate_series(161, 591) union all select unnest(array[8216, 8217, 8220, 8221, 8211, 8212])) g(i)
        ) l
        where l.plain ~ '^[ -~]+$')
    )
  );
end;
$$;

revoke all on function public.college_catalog_snapshot(text) from public, anon, authenticated;
grant execute on function public.college_catalog_snapshot(text) to service_role;

-- One object per school found, in the order asked. Every list has the order and the cap its route always used.
create or replace function public.college_records(p_ids uuid[])
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(json_agg(json_build_object(
    'id', c.id,
    'college', row_to_json(c),
    'photo', (select row_to_json(x) from (
        select p.college_id, p.storage_path, p.thumb_path, p.width, p.height, p.credit, p.license, p.license_url, p.source_url, p.commons_title
        from public.college_photos p where p.college_id = c.id) x),
    'intel', (select row_to_json(x) from public.college_intel_profiles x where x.college_id = c.id),
    'admissionStats', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_admission_stats t where t.college_id = c.id order by t.cohort_year desc limit 10) x),
    'aidProfile', (select row_to_json(x) from public.college_aid_profiles x where x.college_id = c.id),
    'aidRatings', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_aid_ratings t where t.college_id = c.id) x),
    'aidBandRatings', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_aid_band_ratings t where t.college_id = c.id order by t.sort_order) x),
    'cdsFactors', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_cds_factors t where t.college_id = c.id order by t.cds_year desc limit 60) x),
    'courseRequirements', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_course_requirements t
        where t.college_id = c.id and t.college_major_id is null order by t.subject limit 100) x),
    'rigorFlags', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_rigor_flags t
        where t.college_id = c.id and t.college_major_id is null order by t.severity limit 50) x),
    'facts', (select row_to_json(x) from public.college_profile_facts x where x.college_id = c.id),
    'admitted', (select row_to_json(x) from public.college_admitted_profiles x where x.college_id = c.id),
    'cdsEditions', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_cds_editions t where t.college_id = c.id order by t.edition desc limit 5) x),
    'programs', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_programs t where t.college_id = c.id order by t.kind, t.sort_order limit 100) x),
    'listProfile', (select row_to_json(x) from public.college_list_profiles x where x.college_id = c.id),
    'supplements', (select coalesce(json_agg(x), '[]'::json) from (
        select t.admission_cycle, t.title, t.prompt, t.word_limit, t.required, t.sort_order, t.source_url
        from public.college_supplements t where t.college_id = c.id order by t.admission_cycle desc, t.sort_order limit 40) x),
    'stats', (select row_to_json(x) from public.college_stats x where x.college_id = c.id),
    'factors', (select row_to_json(x) from public.college_admission_factors x where x.college_id = c.id),
    'bachelors', (select coalesce(json_agg(x), '[]'::json) from (
        select t.cip_code, t.title, t.credential_level, t.awards, t.earnings_4yr, t.median_debt
        from public.college_fields_of_study t
        where t.college_id = c.id and t.credential_level = 3 order by t.awards desc nulls last limit 150) x),
    'associates', (select coalesce(json_agg(x), '[]'::json) from (
        select t.cip_code, t.title, t.credential_level, t.awards, t.earnings_4yr, t.median_debt
        from public.college_fields_of_study t
        where t.college_id = c.id and t.credential_level = 2 order by t.awards desc nulls last limit 150) x),
    'policies', (select row_to_json(x) from public.college_policies x where x.college_id = c.id),
    'requirements', (select row_to_json(x) from (
        select * from public.college_application_requirements t where t.college_id = c.id order by t.cycle desc limit 1) x),
    'majorAdmitRates', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_major_admit_rates t
        where t.college_id = c.id order by t.entry_year desc, t.major limit 300) x),
    'siteInfo', (select row_to_json(x) from (
        select t.college_id, t.source_url, t.pages, t.about, t.deadlines, t.test_policy, t.essays_recs, t.programs, t.fetched_at, t.model
        from public.college_site_info t where t.college_id = c.id) x),
    'accessibility', (select row_to_json(x) from public.college_accessibility x where x.college_id = c.id),
    'majors', (select coalesce(json_agg(x), '[]'::json) from (
        select * from public.college_majors t where t.college_id = c.id and t.is_active order by t.name limit 300) x),
    'majorStats', (select coalesce(json_agg(x), '[]'::json) from (
        select t.* from public.college_major_admit_stats t join public.college_majors m on m.id = t.college_major_id
        where m.college_id = c.id and m.is_active order by t.cohort_year desc) x),
    'majorRequirements', (select coalesce(json_agg(x), '[]'::json) from (
        select t.* from public.college_course_requirements t join public.college_majors m on m.id = t.college_major_id
        where m.college_id = c.id and m.is_active) x),
    'majorFlags', (select coalesce(json_agg(x), '[]'::json) from (
        select t.* from public.college_rigor_flags t join public.college_majors m on m.id = t.college_major_id
        where m.college_id = c.id and m.is_active) x)
  ) order by i.at), '[]'::json)
  from unnest(p_ids[1:24]) with ordinality i(id, at)
  join public.colleges c on c.id = i.id
$$;

revoke all on function public.college_records(uuid[]) from public, anon, authenticated;
grant execute on function public.college_records(uuid[]) to service_role;

-- { "names": { student id: name }, "rows": [[student id, college id, typed name], ...] }: only the caller's own students
-- (counselor_id), not one shared with them, and only students with something on the list; first listed first. A row with
-- a catalog id sends no typed name.
create or replace function public.roster_college_lists()
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  with listed as materialized (
    select sc.student_id, sc.college_id, case when sc.college_id is null then sc.name end as typed,
           p.full_name, row_number() over (order by sc.created_at, sc.ctid) as at
    from public.profiles p
    join public.student_colleges sc on sc.student_id = p.id
    where p.role = 'student' and p.counselor_id = (select auth.uid())
  )
  select json_build_object(
    'names', coalesce((select json_object_agg(n.student_id, n.full_name) from (select distinct student_id, full_name from listed) n), '{}'::json),
    'rows', coalesce((select json_agg(json_build_array(l.student_id, l.college_id, l.typed) order by l.at) from listed l), '[]'::json))
$$;

revoke all on function public.roster_college_lists() from public, anon;
grant execute on function public.roster_college_lists() to authenticated;
