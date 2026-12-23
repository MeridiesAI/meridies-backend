-- The student's Events tab in one read (speed work, routes/myEvents.ts).
--
--   public.my_events_rows(since) -> json
--
-- GET /me/events asked for seven things one after the other (listings, the student's list, typed names, the listed
-- colleges' figures, the candidates like them, photos and logos, then the colleges again). This answers all but the
-- last in one round trip: the upcoming listings a student may see with their college, photo, logo and the caller's
-- save; the caller's own list, each typed name matched to a college; those colleges' pages, offerings and figures; and
-- the candidates to pick similar colleges from. Which candidates are picked stays in lib/similarColleges.ts.
--
-- WHOSE ROWS. SECURITY INVOKER: RLS decides every row, and "me" is auth.uid(), never an argument. The rest is the
-- shared college catalog. The filters are the ones the route used, on the same tables.
--
-- Deploy order: either. Until this is applied the route reads as before (PGRST202, asked again after a minute).
-- Additive, idempotent, not in REQUIRED_SCHEMA.

create or replace function public.my_events_rows(p_since date)
returns json
language plpgsql
stable
security invoker
set search_path = ''
set plan_cache_mode = 'force_custom_plan'
as $$
declare
  v_me constant uuid := (select auth.uid());
  v_typed text[];
  v_matches json := '[]'::json;
  v_list json;
  v_mine uuid[];
  v_events json;
  v_colleges json;
  v_offerings json;
  v_stats json;
  v_low numeric;
  v_high numeric;
  v_rated boolean;
  v_candidates json := '[]'::json;
begin
  if v_me is null or p_since is null then
    raise exception 'my_events_rows needs a signed-in student and a date' using errcode = '42501';
  end if;

  select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_events
  from (
    select e.*,
      (
        select row_to_json(c) from (
          select k.id, k.slug, k.name, k.aka,
            (select row_to_json(p) from (
              select h.college_id, h.storage_path, h.thumb_path, h.width, h.height, h.credit, h.license, h.license_url,
                h.source_url, h.commons_title
              from public.college_photos h where h.college_id = k.id) p) as photo,
            (select row_to_json(l) from (
              select g.college_id, g.storage_path, g.checked_at from public.college_logos g where g.college_id = k.id) l) as logo
          from public.colleges k where k.id = e.college_id
        ) c
      ) as college_ref,
      (
        select row_to_json(s) from public.hub_event_saves s
        where s.event_id = e.id and s.profile_id = v_me
      ) as save
    from public.hub_events e
    where e.created_by is null and e.firm_id is null
      and e.audience in ('student', 'everyone')
      and (e.start_date >= p_since or e.end_date >= p_since)
    order by e.start_date asc, e.start_time asc nulls first
    limit 500
  ) x;

  select coalesce(json_agg(json_build_object('college_id', l.college_id, 'name', l.name)), '[]'::json),
         -- (No DISTINCT here: it would sort the rows the other aggregates read, and so the list. Repeats do no harm.)
         coalesce(array_agg(l.name) filter (where l.college_id is null and l.name <> ''), '{}'),
         coalesce(array_agg(l.college_id) filter (where l.college_id is not null), '{}')
    into v_list, v_typed, v_mine
  from (
    select c.college_id, c.name from public.student_colleges c where c.student_id = v_me limit 5000
  ) l;

  -- A name typed by hand counts as the college it spells (the rule every roster read uses).
  if cardinality(v_typed) > 0 then
    select coalesce(json_agg(json_build_object('name', m.name, 'college_id', m.college_id)), '[]'::json),
           v_mine || coalesce(array_agg(m.college_id) filter (where m.college_id is not null), '{}')
      into v_matches, v_mine
    from public.match_college_names(v_typed[1:500]) m;
  end if;

  select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_colleges
  from (
    select k.id, k.slug, k.name, k.aka, k.website, k.visit_url, k.visit_url_checked_at,
      (select row_to_json(p) from (
        select h.college_id, h.storage_path, h.thumb_path, h.width, h.height, h.credit, h.license, h.license_url,
          h.source_url, h.commons_title
        from public.college_photos h where h.college_id = k.id) p) as photo,
      (select row_to_json(l) from (
        select g.college_id, g.storage_path, g.checked_at from public.college_logos g where g.college_id = k.id) l) as logo
    from public.colleges k
    where k.id = any (v_mine)
  ) x;

  select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_offerings
  from (
    select o.* from public.college_visit_offerings o where o.college_id = any (v_mine) order by o.kind
  ) x;

  select coalesce(json_agg(row_to_json(x)), '[]'::json),
         -- The window lib/similarColleges.ts asks for, in the same floating point, so a rate on the edge falls the same way.
         greatest(0, min(x.admit_rate)::double precision - 0.1::double precision)::text::numeric,
         least(1, max(x.admit_rate)::double precision + 0.1::double precision)::text::numeric,
         count(x.admit_rate) > 0
    into v_stats, v_low, v_high, v_rated
  from (
    select t.college_id, t.admit_rate, t.sat_total_25, t.sat_total_75, t.control
    from public.college_stats t
    where t.college_id = any (v_mine)
  ) x;

  -- With no published rate on the list there is nothing to be similar to.
  if v_rated then
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_candidates
    from (
      select t.college_id, t.admit_rate, t.sat_total_25, t.sat_total_75, t.control,
        k.name, k.website, k.visit_url_checked_at
      from public.college_stats t
      join public.colleges k on k.id = t.college_id
      where t.admit_rate >= v_low and t.admit_rate <= v_high
        and t.undergrad_enrollment >= 1500
        and k.website is not null
      order by t.undergrad_enrollment desc
      limit 300
    ) x;
  end if;

  return json_build_object(
    'events', v_events,
    'list', v_list,
    'matches', v_matches,
    'colleges', v_colleges,
    'offerings', v_offerings,
    'stats', v_stats,
    'candidates', v_candidates
  );
end;
$$;

comment on function public.my_events_rows(date) is
  'The rows GET /me/events is built from, for the signed-in student (auth.uid()). SECURITY INVOKER: RLS decides every row.';

revoke all on function public.my_events_rows(date) from public, anon;
grant execute on function public.my_events_rows(date) to authenticated;
