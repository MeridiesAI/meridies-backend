-- List builder v2: the 2-digit CIP family credit (spec "Majors" and the review's 4-digit start: same 4-digit group
-- 1.0, same 2-digit family 0.4).
--
-- list_v2_programs (20261227000001) answers only the student's own 4-digit groups, so a school that has engineering
-- (14.xx) but not the student's software engineering (14.09) looked like it had nothing related. This adds one field
-- per school, `families`: the distinct 2-digit families of ALL its bachelor's programs (at most 47 two-character
-- strings), so code can give the 0.4 family credit. Everything else is exactly as before; the signature is unchanged.
--
--   { college_id, total_awards, programs: [{ cip, awards, earnings }], families: ["14", "26", ...] }
--
-- Access: unchanged (SECURITY INVOKER; authenticated + service_role; not anon). Limits unchanged.
--
-- Deploy order: either. The serving build ignores the new field. Before this file the API sees no `families` and gives
-- no family credit (exactly as before). Re-runnable. Not in REQUIRED_SCHEMA. No table, column or policy changes.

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
    select coalesce(json_agg(json_build_object('college_id', t.college_id, 'total_awards', t.total_awards, 'programs', t.programs, 'families', t.families)), '[]'::json)
    from (
      select f.college_id,
             sum(f.awards) as total_awards,
             coalesce(
               json_agg(json_build_object('cip', f.cip_code, 'awards', f.awards, 'earnings', f.earnings_4yr) order by f.cip_code)
                 filter (where f.cip_code = any(coalesce(p_cips, '{}'::text[]))),
               '[]'::json
             ) as programs,
             to_json(array_agg(distinct left(f.cip_code, 2) order by left(f.cip_code, 2))) as families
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
