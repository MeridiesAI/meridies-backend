-- My Work Queue in one read (speed work, routes/workItems.ts).
--
--   public.work_queue_rows(student, include_done, now) -> json
--
-- GET /work-items?includeDerived=true read five lists side by side, then, once a counselor had confirmed a student
-- from New student, eleven more tables to see what is left to set up. Those named every confirmed student in a URL
-- (a few hundred ids are refused as too long, a 500) and stopped at PostgREST's 1,000 rows, so past that a student
-- whose activities were on file could still be told to add them. Here each question is "is there any" for each student,
-- and everything comes back in one round trip. The API still builds the rows people see.
--
-- WHOSE ROWS. SECURITY INVOKER: RLS decides every row, and "me" is auth.uid(), never an argument. The filters are the
-- route's own.
--
-- Deploy order: either. Until this is applied the route reads as before (PGRST202, asked again after a minute).
-- Additive, idempotent, not in REQUIRED_SCHEMA. Needs 20261028000002 (pipeline_followups) and 20261015000001
-- (invitations.confirmed_at).

create or replace function public.work_queue_rows(
  p_student uuid default null,
  p_include_done boolean default false,
  p_now timestamptz default now()
)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_me constant uuid := (select auth.uid());
  v_week constant timestamptz := p_now + interval '168 hours';
  v_people uuid[];
  v_confirmed_ids uuid[];
  v_items json;
  v_reports json;
  v_meetings json;
  v_followups json := '[]'::json;
  v_confirmed json;
  v_facts json := '[]'::json;
  v_names json;
begin
  if v_me is null then
    raise exception 'work_queue_rows needs a signed-in counselor' using errcode = '42501';
  end if;

  select coalesce(json_agg(row_to_json(x)), '[]'::json),
         array_agg(x.student_id) || array_agg(x.counselor_id) || array_agg(x.assigned_by)
    into v_items, v_people
  from (
    select w.*
    from public.counselor_work_items w
    where w.counselor_id = v_me
      and (p_student is null or w.student_id = p_student)
      and (p_include_done or w.done = false)
    order by w.done, w.due_date asc nulls last, w.created_at desc
    limit 500
  ) x;

  select coalesce(json_agg(row_to_json(x)), '[]'::json), v_people || array_agg(x.student_id) into v_reports, v_people
  from (
    select r.id, r.title, r.student_id, r.created_at
    from public.family_reports r
    where r.counselor_id = v_me and r.status = 'draft' and (p_student is null or r.student_id = p_student)
    limit 100
  ) x;

  select coalesce(json_agg(row_to_json(x)), '[]'::json), v_people || array_agg(x.student_id) into v_meetings, v_people
  from (
    select m.id, m.title, m.student_id, m.starts_at, m.created_at
    from public.meetings m
    where m.counselor_id = v_me and m.status = 'scheduled'
      and m.starts_at >= p_now and m.starts_at <= v_week
      and (p_student is null or m.student_id = p_student)
    order by m.starts_at
    limit 100
  ) x;

  -- Follow-ups hang off a family, not a student, so a student's own queue has none.
  if p_student is null then
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_followups
    from (
      select f.id, f.title, f.due_on, f.contact_id, f.created_at,
        (select json_build_object('student_name', c.student_name) from public.pipeline_contacts c where c.id = f.contact_id) as contact
      from public.pipeline_followups f
      where f.assignee_id = v_me and f.done = false
        and f.due_on <= (v_week at time zone 'UTC')::date
      order by f.due_on
      limit 100
    ) x;
  end if;

  select coalesce(json_agg(json_build_object('accepted_by', x.accepted_by, 'full_name', x.full_name)), '[]'::json),
         -- (No DISTINCT here: it would sort the rows the other aggregate reads, and so the queue.)
         coalesce(array_agg(x.accepted_by) filter (where p_student is null or x.accepted_by = p_student), '{}')
    into v_confirmed, v_confirmed_ids
  from (
    select i.accepted_by, i.full_name
    from public.invitations i
    where i.counselor_id = v_me and i.status = 'accepted'
      and i.confirmed_at is not null and i.accepted_by is not null
    limit 500
  ) x;

  -- What lib/studentSetup.ts COUNSELOR_STEPS asks of each confirmed student. Where the read policy is a list of the
  -- caller's students (20261223600002), one read finds everyone who has a row (`in`): asked student by student, that
  -- list is sorted again each time. Where it is still a question about each row, or a student may have hundreds of
  -- rows, `exists` stops at the first.
  if cardinality(v_confirmed_ids) > 0 then
    select json_agg(json_build_object(
      'student_id', s.id,
      'academics', s.id in (select a.student_id from public.student_academics a where a.student_id = any (v_confirmed_ids)
                              and (a.gpa_weighted is not null or a.gpa_unweighted is not null))
                or exists (select 1 from public.test_scores t where t.student_id = s.id),
      'polygon', exists (select 1 from public.polygon_axis_history h where h.student_id = s.id and h.is_manual),
      'recommend', exists (select 1 from public.student_college_recommendations r where r.student_id = s.id),
      'activities', s.id in (select v.student_id from public.activities v where v.student_id = any (v_confirmed_ids))
                 or s.id in (select w.student_id from public.awards w where w.student_id = any (v_confirmed_ids)),
      'guardian', s.id in (select g.student_id from public.guardians g where g.student_id = any (v_confirmed_ids)),
      'meeting', exists (select 1 from public.meetings m where m.student_id = s.id)
    )) into v_facts
    from (select distinct u.id from unnest(v_confirmed_ids) as u(id)) s;
  end if;

  -- Each person's name once, however many rows name them.
  select coalesce(json_object_agg(p.id, p.full_name), '{}'::json) into v_names
  from public.profiles p
  where p.id = any (v_people);

  return json_build_object(
    'items', v_items,
    'reports', v_reports,
    'meetings', v_meetings,
    'followups', v_followups,
    'confirmed', v_confirmed,
    'facts', v_facts,
    'names', v_names
  );
end;
$$;

comment on function public.work_queue_rows(uuid, boolean, timestamptz) is
  'The rows GET /work-items is built from when derived rows are asked for, for the signed-in counselor (auth.uid()). SECURITY INVOKER: RLS decides every row.';

revoke all on function public.work_queue_rows(uuid, boolean, timestamptz) from public, anon;
grant execute on function public.work_queue_rows(uuid, boolean, timestamptz) to authenticated;
