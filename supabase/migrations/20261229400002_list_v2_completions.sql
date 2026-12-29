-- List builder v2: each candidate school's 6-digit bachelor's programs in one read (IPEDS Completions,
-- public.college_completions from 20261229400001). The 6-digit twin of public.list_v2_programs (20261227000001).
--
--   public.list_v2_completions(college_ids, cips)  ->  json array, one element per school with completions rows:
--     { college_id, data_year, total_awards, programs: [{ cip, awards, second_major_awards }] }
--   Only each school's NEWEST data_year is used. total_awards = all first-major bachelor's degrees that year (the
--   denominator of program strength). programs = only the 6-digit codes asked for that the school reported.
--   A school with no completions rows is absent (unknown).
--
-- Access: SECURITY INVOKER, so the table's own policies apply (any signed-in, approved account may read the catalog).
-- Executable by authenticated and service_role; not by anon. At most 2,000 colleges and 50 CIP codes per call.
--
-- Deploy order: after 20261229400001 (it reads that table). Nothing calls it yet (lib/listV2Completions.ts is the
-- reader; a later PR wires it into v2 matching), and the reader answers "unknown" while it is missing. Re-runnable.
-- Not in REQUIRED_SCHEMA. No table, column or policy changes.

create or replace function public.list_v2_completions(p_college_ids uuid[], p_cips text[])
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if coalesce(cardinality(p_college_ids), 0) > 2000 or coalesce(cardinality(p_cips), 0) > 50 then
    raise exception 'list_v2_completions: too many colleges or CIP codes' using errcode = '22023';
  end if;
  return (
    with newest as (
      select c.college_id, max(c.data_year) as data_year
      from public.college_completions c
      where c.college_id = any(coalesce(p_college_ids, '{}'::uuid[]))
      group by c.college_id
    )
    select coalesce(json_agg(json_build_object(
             'college_id', t.college_id, 'data_year', t.data_year, 'total_awards', t.total_awards, 'programs', t.programs
           )), '[]'::json)
    from (
      select c.college_id,
             n.data_year,
             sum(c.awards) as total_awards,
             coalesce(
               json_agg(json_build_object('cip', c.cip6, 'awards', c.awards, 'second_major_awards', c.second_major_awards) order by c.cip6)
                 filter (where c.cip6 = any(coalesce(p_cips, '{}'::text[]))),
               '[]'::json
             ) as programs
      from public.college_completions c
      join newest n on n.college_id = c.college_id and n.data_year = c.data_year
      where c.college_id = any(coalesce(p_college_ids, '{}'::uuid[]))
      group by c.college_id, n.data_year
    ) t
  );
end;
$$;

revoke all on function public.list_v2_completions(uuid[], text[]) from public, anon;
grant execute on function public.list_v2_completions(uuid[], text[]) to authenticated, service_role;
