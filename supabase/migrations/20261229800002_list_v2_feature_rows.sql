-- List builder v2: every candidate school's attribute rows in one request (review of PR #278, 2026-12-28).
--
-- lib/listV2Load.ts read college_feature_values with plain selects. With the 17 parameters that is about 24 keys x 6
-- source types per school, so the 1,000-row cap allowed only 7 schools per request: about 50 requests for one Build
-- College Lists run (about 350 candidates), re-run on every answer change.
--
--   public.list_v2_feature_rows(college_ids, keys)  ->  json array, one element per school that has a value:
--     { c: college_id, r: [[feature_key, source_type, source_year, value, extracted_at], ...] }
--
-- It returns the raw per-source rows, NOT a winner: which source counts is still decided in code on every read
-- (lib/featurePrecedence.ts pickFeature, together with the practice's counselor note). Rows whose value is null are
-- left out; pickFeature skips those anyway ("the source doesn't say"), so the answer is the same and smaller.
-- A function's scalar json is not cut at PostgREST's max_rows, so there is no row cap to fall under.
--
-- Access: SECURITY INVOKER, so the table's own policy applies (any signed-in, approved account reads the catalog).
-- Executable by authenticated and service_role; not by anon. At most 2,000 colleges and 100 keys per call.
--
-- Deploy order: either. Without this file the API falls back to the plain selects (PGRST202). Only counselors with
-- list_match_v2 on ever call it. Re-runnable. Not in REQUIRED_SCHEMA. No table, column or policy changes.

create or replace function public.list_v2_feature_rows(p_college_ids uuid[], p_keys text[])
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if coalesce(cardinality(p_college_ids), 0) > 2000 or coalesce(cardinality(p_keys), 0) > 100 then
    raise exception 'list_v2_feature_rows: too many colleges or keys' using errcode = '22023';
  end if;
  return (
    select coalesce(json_agg(json_build_object('c', t.college_id, 'r', t.rows)), '[]'::json)
    from (
      select v.college_id,
             json_agg(json_build_array(v.feature_key, v.source_type, v.source_year, v.value, v.extracted_at)) as rows
      from public.college_feature_values v
      where v.college_id = any(coalesce(p_college_ids, '{}'::uuid[]))
        and v.feature_key = any(coalesce(p_keys, '{}'::text[]))
        and v.value is not null
      group by v.college_id
    ) t
  );
end;
$$;

revoke all on function public.list_v2_feature_rows(uuid[], text[]) from public, anon;
grant execute on function public.list_v2_feature_rows(uuid[], text[]) to authenticated, service_role;
