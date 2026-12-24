-- The Calendar's rows in one read (speed work, lib/calendarFeed.ts).
--
--   public.calendar_feed_rows(owner, from, to, student, as_student, include_done, include_cancelled, part) -> json
--
-- `part` lets the API ask for the two halves side by side, in one step: 'tasks' (the tasks and their stages, most of
-- the rows) and 'rest' (everything else). 'all' is both in one answer.
--
-- GET /calendar/feed took 13 reads in three steps that waited on each other (the caseload, then every table, then
-- who attends each meeting), named every student and every meeting in URLs (a 400-student counselor's 400 meeting ids
-- were a 414 "URI too long", so their calendar was a 500), and PostgREST cut each read at 1,000 rows. This answers the
-- same rows in one round trip; the API still builds the items, so what the calendar shows is decided where it was.
--
-- WHOSE ROWS. SECURITY INVOKER: for a signed-in caller RLS decides every row, as before. The subscribed .ics feed
-- (lib/calendarIcal.ts) calls it as service_role, where RLS holds nothing, so the scope is in the queries themselves:
-- every student table is read only for `v_ids` (the owner, their roster, archived included, and the students shared
-- with them: exactly lib/guards.ts fullCaseloadStudentIds), every other table only by the owner's own id. A named
-- student outside that caseload reads nothing. A signed-in caller may only ask for themselves.
--
-- WHY IT IS WRITTEN THIS WAY. The RLS helpers cost far more per row than anything else here, so each table is first
-- narrowed by index on leakproof comparisons (ids, dates), which Postgres may run before the policy. That is why ids
-- are collected into arrays instead of joined. The statements in `execute ... using` are the ones that need a plan made
-- for the real values: only then is a long `= any (ids)` cheap enough to run before the policy, and an `or` on an
-- argument lets an index be used. Their text is fixed and every value is a parameter. Don't `set plan_cache_mode` on the
-- function instead: the RLS helpers it runs would inherit it and plan themselves again for every row.
--
-- Deploy order: either. Until this is applied the API reads the tables as before (lib/calendarFeed.ts falls back on
-- PGRST202 and asks again after a minute). Additive, idempotent, not in REQUIRED_SCHEMA.
-- Needs 20261129000003 (series_id), 20261121000001 (public_bookings) and 20261105000017 (student_calendar_events).

create or replace function public.calendar_feed_rows(
  p_owner uuid,
  p_from date,
  p_to date,
  p_student uuid default null,
  p_as_student boolean default false,
  p_include_done boolean default true,
  p_include_cancelled boolean default false,
  p_part text default 'all'
)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  -- A year for a very large practice; far above what the page can show, so an answer is never quietly cut short.
  c_cap constant integer := 20000;
  -- Meetings are timed: a day either side, so a late session isn't lost to UTC. The API filters by the local day.
  v_lo constant timestamptz := (p_from - 1)::timestamp at time zone 'UTC';
  v_hi constant timestamptz := (p_to + 2)::timestamp at time zone 'UTC';
  v_one uuid := case when p_as_student then p_owner else p_student end;
  v_ids uuid[];
  v_deadline_ids uuid[];
  v_staged uuid[];
  v_stage_deadlines uuid[];
  v_stage_tasks uuid[];
  v_invited uuid[];
  v_deadlines json;
  v_owned json;
  v_stages json;
  v_tasks json;
  v_meetings json;
  v_practice json;
  v_types json := '[]'::json;
  v_assignments json := '[]'::json;
  v_colleges json;
  v_academics json;
  v_personal json := '[]'::json;
  v_bookings json := '[]'::json;
begin
  if p_owner is null or p_from is null or p_to is null then
    raise exception 'calendar_feed_rows needs an owner and a window' using errcode = '22004';
  end if;
  if current_user in ('authenticated', 'anon') and p_owner is distinct from (select auth.uid()) then
    raise exception 'You can only read your own calendar' using errcode = '42501';
  end if;

  if p_part not in ('all', 'tasks', 'rest') then
    raise exception 'calendar_feed_rows: unknown part' using errcode = '22023';
  end if;

  if p_as_student then
    v_ids := array[p_owner];
  else
    select coalesce(array_agg(c.id), '{}') into v_ids
    from (
      select p_owner as id
      union
      select p.id from public.profiles p where p.counselor_id = p_owner
      union
      select sc.student_id from public.student_collaborators sc where sc.counselor_id = p_owner
    ) c
    where p_student is null or c.id = p_student;
  end if;

  if p_part <> 'rest' then
    -- Stages due in the window, then the tasks they belong to and the tasks due in it themselves.
    select coalesce(json_agg(row_to_json(x)), '[]'::json), coalesce(array_agg(x.deliverable_id), '{}')
      into v_stages, v_staged
    from (
      select s.deliverable_id, s.id, s.name, s.detail, s.due_date, s.done, s.sequence
      from public.deliverable_stages s
      where s.student_id = any (v_ids)
        and s.due_date >= p_from and s.due_date <= p_to
      limit c_cap
    ) x;

    execute $q$
      select coalesce(json_agg(row_to_json(x)), '[]'::json)
      from (
        select d.id, d.student_id, d.title, d.status, d.due_date, d.instructions,
          -- A stage the window leaves out: the task still has stages (so its own due date isn't shown).
          -- (`in`, not a question per task: the caseload's stages are read once and each task looks itself up.)
          d.id in (
            select o.deliverable_id from public.deliverable_stages o
            where o.student_id = any ($1) and (o.due_date is null or o.due_date < $3 or o.due_date > $4)
          ) as other_stages
        from public.deliverables d
        where d.student_id = any ($1)
          and ((d.due_date >= $3 and d.due_date <= $4) or d.id = any ($2))
          and (not $5 or d.visible_to_student)
          and ($6 or d.status <> 'complete')
        limit $7
      ) x
    $q$ into v_tasks using v_ids, v_staged, p_from, p_to, p_as_student, p_include_done, c_cap;
  end if;
  if p_part = 'tasks' then
    return json_build_object('tasks', v_tasks, 'stages', v_stages);
  end if;

  select coalesce(json_agg(row_to_json(x)), '[]'::json), coalesce(array_agg(x.id), '{}')
    into v_deadlines, v_deadline_ids
  from (
    select d.id, d.student_id, d.title, d.school, d.due_date, d.done, d.description
    from public.deadlines d
    where d.student_id = any (v_ids)
      and d.due_date >= p_from and d.due_date <= p_to
      and (p_include_done or d.done = false)
    order by d.due_date
    limit c_cap
  ) x;

  -- Deadlines a task or a stage stands for are shown once, as the task. The stages are found first: joined straight
  -- to their tasks, Postgres checks every task on the caseload.
  execute $q$
    select coalesce(array_agg(s.deadline_id), '{}'), coalesce(array_agg(s.deliverable_id), '{}')
    from public.deliverable_stages s
    where s.student_id = any ($1) and s.deadline_id = any ($2)
  $q$ into v_stage_deadlines, v_stage_tasks using v_ids, v_deadline_ids;

  execute $q$
    select coalesce(json_agg(distinct x.deadline_id), '[]'::json)
    from (
      select d.deadline_id
      from public.deliverables d
      where d.student_id = any ($1)
        and d.deadline_id = any ($2)
        and (not $5 or d.visible_to_student)
        and ($6 or d.status <> 'complete')
      union all
      select u.deadline_id
      from unnest($3, $4) as u(deadline_id, task_id)
      join public.deliverables d on d.id = u.task_id
      where d.id = any ($4)
        and (not $5 or d.visible_to_student)
        and ($6 or d.status <> 'complete')
    ) x
  $q$ into v_owned using v_ids, v_deadline_ids, v_stage_deadlines, v_stage_tasks, p_as_student, p_include_done;

  -- One student's meetings: theirs and the ones they are invited to. A counselor reads only the calendar they own.
  if v_one is not null then
    select coalesce(array_agg(a.meeting_id), '{}') into v_invited
    from public.meeting_attendees a
    where a.student_id = v_one and a.student_id = any (v_ids);
  end if;
  execute $q$
    select coalesce(json_agg(row_to_json(x)), '[]'::json)
    from (
      select m.id, m.student_id, m.title, m.starts_at, m.ends_at, m.status, m.agenda, m.mode, m.join_url, m.series_id,
        (
          select coalesce(json_agg(a.student_id order by a.created_at, a.student_id), '[]'::json)
          from public.meeting_attendees a
          where a.meeting_id = m.id
        ) as attendee_ids
      from public.meetings m
      where m.starts_at >= $1 and m.starts_at < $2
        and ($3 or m.counselor_id = $4)
        and ($5 is null or (m.student_id = $5 and m.student_id = any ($6)) or m.id = any ($7))
        and ($8 or m.status <> 'cancelled')
      order by m.starts_at
      limit $9
    ) x
  $q$ into v_meetings using v_lo, v_hi, p_as_student, p_owner, v_one, v_ids, v_invited, p_include_cancelled, c_cap;

  execute $q$
    select coalesce(json_agg(row_to_json(x)), '[]'::json)
    from (
      select e.id, e.student_id, e.title, e.detail, e.on_date, e.starts_at, e.ends_at, e.type_id, e.series_id
      from public.calendar_events e
      where e.on_date >= $1 and e.on_date <= $2
        and case
          when $3 then e.student_id = $4 and e.shared_with_student
          else e.owner_id = $4 and ($5 is null or e.student_id = $5)
        end
      order by e.on_date
      limit $6
    ) x
  $q$ into v_practice using p_from, p_to, p_as_student, p_owner, v_one, c_cap;

  select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_colleges
  from (
    select c.id, c.student_id, c.name, c.round, c.deadline, c.custom_deadline, c.status
    from public.student_colleges c
    where c.student_id = any (v_ids)
      and ((c.deadline >= p_from and c.deadline <= p_to) or (c.custom_deadline >= p_from and c.custom_deadline <= p_to))
      and (c.status in ('not-started', 'in-progress') or (p_include_done and c.status = 'submitted'))
    order by c.deadline
    limit c_cap
  ) x;

  select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_academics
  from (
    select a.student_id, a.planned_test_date, a.test_status
    from public.student_academics a
    where a.student_id = any (v_ids)
      and a.planned_test_date >= p_from and a.planned_test_date <= p_to
    order by a.planned_test_date
    limit c_cap
  ) x;

  if not p_as_student then
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_types
    from (
      select t.id, t.name, t.description, t.time_zone, t.color, t.sort_order, t.created_at
      from public.calendar_event_types t
      where t.owner_id = p_owner
      order by t.sort_order, t.created_at
      limit 200
    ) x;
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_assignments
    from (
      select g.event_kind, g.event_ref, g.builtin_type, g.type_id
      from public.calendar_event_type_assignments g
      where g.owner_id = p_owner
      limit 5000
    ) x;
  end if;

  if v_one is not null then
    -- One student's own events: the student themselves, or a counselor looking at that student.
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_personal
    from (
      select e.id, e.student_id, e.title, e.detail, e.on_date, e.starts_at, e.ends_at
      from public.student_calendar_events e
      where e.student_id = v_one and e.student_id = any (v_ids)
        and e.on_date >= p_from - 1 and e.on_date <= p_to + 1
      order by e.on_date
      limit 1000
    ) x;
  else
    -- Bookings through the counselor's public link belong to no student: the whole calendar only.
    select coalesce(json_agg(row_to_json(x)), '[]'::json) into v_bookings
    from (
      select b.id, b.type_name, b.name, b.email, b.phone, b.note, b.starts_at, b.ends_at, b.status,
        b.calendar_provider, b.calendar_event_id
      from public.public_bookings b
      where b.counselor_id = p_owner
        and b.starts_at >= v_lo and b.starts_at < v_hi
        and (p_include_cancelled or b.status <> 'cancelled')
      order by b.starts_at
      limit c_cap
    ) x;
  end if;

  return json_build_object(
    'deadlines', v_deadlines,
    'owned_deadlines', v_owned,
    'tasks', coalesce(v_tasks, '[]'::json),
    'stages', coalesce(v_stages, '[]'::json),
    'meetings', v_meetings,
    'practice', v_practice,
    'event_types', v_types,
    'assignments', v_assignments,
    'colleges', v_colleges,
    'academics', v_academics,
    'personal', v_personal,
    'bookings', v_bookings
  );
end;
$$;

comment on function public.calendar_feed_rows(uuid, date, date, uuid, boolean, boolean, boolean, text) is
  'Every row GET /calendar/feed and the subscribed .ics feed are built from, for one owner and window. SECURITY INVOKER; under service_role the caseload scope in the body is the only guard.';

revoke all on function public.calendar_feed_rows(uuid, date, date, uuid, boolean, boolean, boolean, text) from public, anon;
grant execute on function public.calendar_feed_rows(uuid, date, date, uuid, boolean, boolean, boolean, text) to authenticated, service_role;
