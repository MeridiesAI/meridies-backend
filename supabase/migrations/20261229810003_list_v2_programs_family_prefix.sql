-- List builder v2: broad majors (review follow-up 1, 2026-12-28). A typed major like "Engineering" now maps to its whole
-- 2-digit CIP family ("14") instead of one 4-digit group (lib/cipMatch.ts). list_v2_programs (20261229800001) answered
-- only exact 4-digit codes, so a family code found no rows. This version also answers, for a 2-digit entry in p_cips,
-- every bachelor's row of that family, so program quality (the family's share of degrees) and earnings can be scored.
-- Everything else is exactly as before: same signature, same output shape, same limits and access.
--
--   { college_id, total_awards, programs: [{ cip, awards, earnings }], families: ["14", "26", ...] }
--
-- Access: unchanged (SECURITY INVOKER; authenticated + service_role; not anon).
--
-- Deploy order: either. With the code first, a broad major still passes the Majors dealbreaker and earns availability
-- credit from `families`, but its program quality reads 0 until this is applied. Re-runnable. Not in REQUIRED_SCHEMA.
-- No table, column or policy changes.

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
                 filter (where f.cip_code = any(coalesce(p_cips, '{}'::text[]))
                            or left(f.cip_code, 2) = any(coalesce(p_cips, '{}'::text[]))),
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
