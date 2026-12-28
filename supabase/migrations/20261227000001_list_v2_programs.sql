-- List builder v2: each candidate school's bachelor's program facts in one read (review of PR #269, 2026-12-27).
--
-- lib/listV2Load.ts read college_fields_of_study 4 colleges at a time, all at once: about 90 requests for one Build
-- College Lists run, re-run on every answer change. v2 only needs, per school, (a) the student's own CIP groups
-- (degrees awarded, earnings) and (b) the school's total bachelor's degrees awarded (the denominator of program
-- strength, and whether the school has program data at all). This answers both for every candidate in one request:
--
--   public.list_v2_programs(college_ids, cips)  ->  json array, one element per school that has bachelor's rows:
--     { college_id, total_awards, programs: [{ cip, awards, earnings }] }  (programs: only the CIP groups asked for)
--   A school with no bachelor's rows is absent (unknown), exactly as before.
--
-- A function's scalar json is not cut at PostgREST's max_rows, so there is no row cap to fall under.
--
-- Access: SECURITY INVOKER, so the table's own policies apply (any signed-in, approved account may read the
-- catalog). Executable by authenticated and service_role; not by anon. At most 2,000 colleges and 50 CIP groups per
-- call, which is far above one run (about 350 candidates, up to 3 majors).
--
-- Deploy order: either. Without this file the API marks every school's programs unknown (PGRST202, logged by code),
-- and only counselors with list_match_v2 on ever call it. Re-runnable. Not in REQUIRED_SCHEMA. No table, column or
-- policy changes.

create or replace function public.list_v2_programs(p_college_ids uuid[], p_cips text[])
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if coalesce(cardinality(p_college_ids), 0) > 2000 or coalesce(cardinality(p_cips), 0) > 50 then
    raise exception 'list_v2_programs: too many colleges or CIP groups' using errcode = '22023';
  end if;
  return (
    select coalesce(json_agg(json_build_object('college_id', t.college_id, 'total_awards', t.total_awards, 'programs', t.programs)), '[]'::json)
    from (
      select f.college_id,
             sum(f.awards) as total_awards,
             coalesce(
               json_agg(json_build_object('cip', f.cip_code, 'awards', f.awards, 'earnings', f.earnings_4yr) order by f.cip_code)
                 filter (where f.cip_code = any(coalesce(p_cips, '{}'::text[]))),
               '[]'::json
             ) as programs
      from public.college_fields_of_study f
      where f.college_id = any(coalesce(p_college_ids, '{}'::uuid[]))
        and f.credential_level = 3
      group by f.college_id
    ) t
  );
end;
$$;

revoke all on function public.list_v2_programs(uuid[], text[]) from public, anon;
grant execute on function public.list_v2_programs(uuid[], text[]) to authenticated, service_role;
