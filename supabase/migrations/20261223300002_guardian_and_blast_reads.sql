-- Speed: the parents directory and the Email blast popup each read in one trip.
--
--   public.guardian_directory_read()     GET /guardians/roster (+ .csv): the caller's students, their parents, how many
--                                        parents of shared students can't be listed, and the parents' account states
--   public.blast_filter_options_read()   GET /blasts/audiences: the counts behind the popup's filters
--   public.blast_audience_read()         who a blast could reach: the preview, the send and the cron's dispatcher
--
-- Why: the directory waited on up to eight requests in a row and the filters on five. The filters also asked for the
-- college lists of 200 students at a time, and PostgREST's max_rows (1,000) cut the answer without saying so: past
-- about five schools a student the counts were too low, and a blast to "applying to Brown" left students out.
--
-- Security: SECURITY INVOKER, RLS on every table as for a direct read. blast_audience_read names the counselor
-- (p_counselor) because the dispatcher runs as the service role for a scheduled blast; for a signed-in caller RLS
-- still answers only with their own students, whatever id is passed.
--
-- Needs 20261223300001 (private.list_caseload_ids). Deploy order: either; until this is applied the routes read as
-- before (lib/listReads.ts). Not in REQUIRED_SCHEMA.

create or replace function public.guardian_directory_read(
  p_class_year text default null,
  p_include_archived boolean default false,
  p_accounts_max integer default 0
)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  -- What JavaScript's trim() removes, so a class year matches here exactly when it does in lib/guardianRoster.ts.
  c_space    constant text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_me       uuid := (select auth.uid());
  v_caseload uuid[] := array_remove(private.list_caseload_ids(), v_me);
  v_readable uuid[];
  v_listed   uuid[];
  v_unnamed  uuid[];
  v_students json;
  v_parents  json;
  v_accounts json;
  v_hidden   bigint := 0;
begin
  select array_agg(s.id),
         array_agg(s.id) filter (where s.listed),
         json_agg(json_build_object('id', s.id, 'full_name', s.full_name, 'grad_year', s.grad_year, 'archived_at', s.archived_at))
           filter (where s.listed)
    into v_readable, v_listed, v_students
    from (
      select p.id, p.full_name, p.grad_year, p.archived_at,
             (p_include_archived or p.archived_at is null)
               and (p_class_year is null or btrim(p.grad_year, c_space) = p_class_year) as listed
        from public.profiles p
       where p.id = any (v_caseload) and p.role = 'student'
    ) s;

  -- One more than lib/guardianRoster.ts allows a request to read, so the route can tell "too many" from "all".
  select json_agg(x) into v_parents
    from (
      select g.id, g.student_id, g.full_name, g.email, g.phone, g.relationship, g.alerts_enabled, g.receives_reports, g.added_by
        from public.guardians g
       where g.student_id = any (v_listed)
       limit 20001
    ) x;

  -- Students shared with the caller whose profile RLS keeps from them: their parents are counted, never listed.
  v_unnamed := array(select unnest(v_caseload) except select unnest(v_readable));
  if cardinality(v_unnamed) > 0 then
    select count(*) into v_hidden from public.guardians g where g.student_id = any (v_unnamed);
  end if;

  -- Every listed parent's account state in the same trip while there are few; past it the route asks for its page only.
  if coalesce(cardinality(v_listed), 0) between 1 and least(p_accounts_max, 500) then
    begin
      select json_agg(a) into v_accounts from public.parent_invite_status(v_listed) a;
      v_accounts := coalesce(v_accounts, '[]'::json);
    exception when others then
      v_accounts := null; -- the list never fails over it: the route asks again, and leaves the states off if that fails
    end;
  end if;

  return json_build_object(
    'students', coalesce(v_students, '[]'::json),
    'guardians', coalesce(v_parents, '[]'::json),
    'sharedNotShown', v_hidden,
    'accounts', v_accounts
  );
end;
$$;

revoke all on function public.guardian_directory_read(text, boolean, integer) from public, anon;
grant execute on function public.guardian_directory_read(text, boolean, integer) to authenticated;

create or replace function public.blast_filter_options_read()
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_ids     uuid[];
  v_years   json;
  v_schools json;
  v_aid     json;
begin
  select array_agg(r.id) into v_ids
    from (select p.id from public.profiles p where p.counselor_id = (select auth.uid()) and p.archived_at is null) r;

  select json_agg(y) into v_years
    from (
      select p.grad_year as value, count(*) as count
        from public.profiles p
       where p.id = any (v_ids)
       group by p.grad_year
    ) y;

  -- Per spelling and status, which students (their place in the roster): the route counts each student once per
  -- school however it was typed. The most used spelling comes first and is the one shown.
  select json_agg(l) into v_schools
    from (
      select c.name, c.status, json_agg(s.n) as students
        from unnest(v_ids) with ordinality s(id, n)
        join public.student_colleges c on c.student_id = s.id
       group by c.name, c.status
       order by count(*) desc, c.name, c.status
    ) l;

  select json_agg(a) into v_aid
    from (
      select ap.fafsa_status, ap.css_status, count(*) as count
        from public.student_aid_profiles ap
       where ap.student_id = any (v_ids)
       group by ap.fafsa_status, ap.css_status
    ) a;

  return json_build_object(
    'rosterCount', coalesce(cardinality(v_ids), 0),
    'years', coalesce(v_years, '[]'::json),
    'schools', coalesce(v_schools, '[]'::json),
    'aid', coalesce(v_aid, '[]'::json)
  );
end;
$$;

revoke all on function public.blast_filter_options_read() from public, anon;
grant execute on function public.blast_filter_options_read() to authenticated;

create or replace function public.blast_audience_read(
  p_counselor uuid,
  p_class_years text[] default null,
  p_lists boolean default false,
  p_statuses text[] default null,
  p_aid boolean default false,
  p_guardians boolean default false
)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  c_space    constant text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_ids      uuid[];
  v_roster   json;
  v_lists    json;
  v_aid      json;
  v_parents  json;
begin
  -- RLS already gives anyone else no rows. Said here too, before a row is read, because the same pooled connection also
  -- runs this as the service role, and a Postgres older than 17.1 / 16.5 / 15.9 can reuse that plan (CVE-2024-10976).
  if current_user in ('authenticated', 'anon') and p_counselor is distinct from (select auth.uid()) then
    raise exception 'You can only read your own students' using errcode = '42501';
  end if;

  select json_agg(json_build_object('id', r.id, 'full_name', r.full_name, 'email', r.email, 'grad_year', r.grad_year)),
         array_agg(r.id) filter (where p_class_years is null or btrim(coalesce(r.grad_year, ''), c_space) = any (p_class_years))
    into v_roster, v_ids
    from (
      select p.id, p.full_name, p.email, p.grad_year
        from public.profiles p
       where p.counselor_id = p_counselor and p.archived_at is null
       order by p.full_name
    ) r;

  if p_lists then
    select json_agg(l) into v_lists
      from (
        select c.student_id, c.name, c.status
          from public.student_colleges c
         where c.student_id = any (v_ids)
           and (p_statuses is null or c.status = any (p_statuses))
      ) l;
  end if;

  if p_aid then
    select json_agg(a) into v_aid
      from (select ap.student_id, ap.fafsa_status, ap.css_status from public.student_aid_profiles ap where ap.student_id = any (v_ids)) a;
  end if;

  if p_guardians then
    select json_agg(x) into v_parents
      from (
        select g.student_id, g.full_name, g.email, g.alerts_enabled, g.is_primary
          from public.guardians g
         where g.student_id = any (v_ids)
         order by g.is_primary desc
      ) x;
  end if;

  return json_build_object(
    'roster', coalesce(v_roster, '[]'::json),
    'lists', coalesce(v_lists, '[]'::json),
    'aid', coalesce(v_aid, '[]'::json),
    'guardians', coalesce(v_parents, '[]'::json)
  );
end;
$$;

revoke all on function public.blast_audience_read(uuid, text[], boolean, text[], boolean, boolean) from public, anon;
grant execute on function public.blast_audience_read(uuid, text[], boolean, text[], boolean, boolean) to authenticated, service_role;
