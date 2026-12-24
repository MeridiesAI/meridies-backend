-- The counselor Overview's reads, one round trip each.
--
-- Each function answers one route with the raw rows it needs, as one JSON value. The route kept asking PostgREST
-- for the same rows table by table, naming every student in the URL: past a few hundred students the URL was
-- refused (GET /overview/student-summaries answered 500 at 400), past 1,000 rows a table was cut short without a
-- word (`max_rows`), and each read that needed another's ids was one more round trip.
--
--   overview_student_summaries()      GET /overview/student-summaries
--   counselor_roster(archived)        GET /students
--   counselor_invitations()           GET /invites
--   building_invitations()            GET /invites/building
--   past_student_sources(limit)       GET /alumni/analysis
--
-- All are SECURITY INVOKER: every row passes the caller's own row level security, exactly as it did when the API
-- read the tables, and each starts from rows that are the caller's (`auth.uid()`), so nothing about another practice
-- is even looked at. They hold no rules: what a status means stays in the API, which turns these rows into the
-- response. The API falls back to the table reads when a function is missing, so either deploy order works.
--
-- `json`, not `jsonb`: the value is only ever written out, and building it as text takes about half the time.
--
-- Additive: no table, column, policy or existing function changes.

-- ---------------------------------------------------------------------------
-- 1. Overview's student cards
-- ---------------------------------------------------------------------------

-- Each table is read once for the whole roster and grouped by student, never once per student: the read policies hold
-- a list of everyone the caller may see (20261223600002), which Postgres sorts again for every lookup by student, so
-- a subquery per student costs 400 sorts of 400 ids per table. Named together, the policy's list and the roster meet
-- in the student_id index once, and an archived or shared student's rows aren't touched.
--
-- The answer is one object per table, keyed by student, and the API puts each card together. Joining them here would
-- leave it to the planner, which takes both lists for a handful of ids, whether to run the reads once per student.
--
-- `axes` and `colleges` are most of the rows, so theirs are arrays: axes in the order of AXIS_COLUMNS, colleges as
-- [name, status] (lib/studentSummaries.ts).
create or replace function public.overview_student_summaries()
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  with roster as materialized (
    select p.id, p.grad_year
    from public.profiles p
    where p.counselor_id = (select auth.uid())
      and p.role = 'student'
      and p.archived_at is null
    limit 2000
  ),
  ids as materialized (select array(select r.id from roster r) as list)
  select json_build_object(
    'students', (select coalesce(json_agg(r), '[]'::json) from roster r),
    'academics', (
      select json_object_agg(a.student_id, a)
      from (
        select m.student_id, m.gpa_weighted, m.gpa_unweighted, m.gpa_scale, m.sat_superscore, m.act_composite,
          m.rigor_context, m.rigor_count, m.class_rank, m.class_rank_value
        from public.student_academics m
        where m.student_id = any ((select list from ids)::uuid[])
      ) a),
    'axes', (
      select json_object_agg(g.student_id, g.list)
      from (
        select x.student_id, json_agg(json_build_array(
            x.id, x.key, x.label, x.description, x.max_score, x.auto_score, x.manual_score, x.ai_score, x.score,
            x.note, x.source, x.sort_order) order by x.sort_order, x.key) as list
        from public.student_polygon_axes x
        where x.student_id = any ((select list from ids)::uuid[]) and not x.hidden
        group by x.student_id
      ) g),
    'activities', (
      select json_object_agg(g.student_id, g.n)
      from (
        select v.student_id, count(*) as n
        from public.activities v
        where v.student_id = any ((select list from ids)::uuid[])
        group by v.student_id
      ) g),
    'awards', (
      select json_object_agg(g.student_id, g.n)
      from (
        select w.student_id, count(*) as n
        from public.awards w
        where w.student_id = any ((select list from ids)::uuid[])
        group by w.student_id
      ) g),
    'essays', (
      select json_object_agg(g.student_id, g.list)
      from (
        select e.student_id, json_agg(e.status order by e.sort_order, e.created_at, e.id) as list
        from public.essays e
        where e.student_id = any ((select list from ids)::uuid[])
        group by e.student_id
      ) g),
    'recommendations', (
      select json_object_agg(g.student_id, g.list)
      from (
        select d.student_id, json_agg(d.status) as list
        from public.deliverables d
        where d.student_id = any ((select list from ids)::uuid[]) and d.kind = 'recommendation'
        group by d.student_id
      ) g),
    -- The one read per student: only their next meeting, so a weekly series is one row checked, not a year of them.
    -- (The policies on meetings are two, joined by "or", so no list is sorted for each lookup here.)
    'meetings', (
      select json_object_agg(r.id, n)
      from roster r
      cross join lateral (
        select m.id, m.title, m.starts_at, m.mode
        from public.meetings m
        where m.student_id = r.id and m.status = 'scheduled' and m.starts_at >= now()
        order by m.starts_at
        limit 1
      ) n),
    'colleges', (
      select json_object_agg(g.student_id, g.list)
      from (
        select c.student_id, json_agg(json_build_array(c.name, c.status) order by c.sort_order, c.id) as list
        from public.student_colleges c
        where c.student_id = any ((select list from ids)::uuid[])
        group by c.student_id
      ) g),
    'colleges_planned', (
      select json_object_agg(pd.student_id, pd.colleges_planned)
      from public.student_personal_details pd
      where pd.student_id = any ((select list from ids)::uuid[]) and pd.colleges_planned is not null),
    'scholarships', (
      select json_object_agg(g.student_id, g.list)
      from (
        select s.student_id, json_agg(json_build_object(
          'name', s.name, 'status', s.status, 'amount_cents', s.amount_cents, 'awarded_cents', s.awarded_cents,
          'deadline', s.deadline) order by s.created_at, s.id) as list
        from public.scholarship_matches s
        where s.student_id = any ((select list from ids)::uuid[])
        group by s.student_id
      ) g),
    -- A letter's lines are looked up by letter: their policy still asks about each row, so none but these are read.
    'letters', (
      select json_object_agg(g.student_id, g.list)
      from (
        select l.student_id, json_agg(json_build_object(
          'school_name', l.school_name,
          'scholarships_cents', l.scholarships_cents,
          'award_letter_items', (
            select json_agg(json_build_object('label', i.label, 'category', i.category, 'amount_cents', i.amount_cents)
                            order by i.sort_order, i.id)
            from public.award_letter_items i
            where i.award_letter_id = l.id)) order by l.created_at, l.id) as list
        from public.award_letters l
        where l.student_id = any ((select list from ids)::uuid[])
        group by l.student_id
      ) g)
  )
$$;

comment on function public.overview_student_summaries() is
  'GET /overview/student-summaries: the caller''s active students and the raw rows their Overview cards are made of, one object per table keyed by student. SECURITY INVOKER: reads as the caller.';

-- ---------------------------------------------------------------------------
-- 2. The roster
-- ---------------------------------------------------------------------------

-- The deadlines and statuses are read once for the roster, as above. FULL joins, though every row on the right belongs
-- to a student on the left: a full join is always hashed or merged, and as a left join the planner, expecting a
-- handful of rows, is free to go through all the deadlines again for each student.
create or replace function public.counselor_roster(p_archived boolean default false)
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  with mine as materialized (
    -- Sorted here, by name alone, so students of the same name stay in the order this list always had them in.
    select row_number() over (order by p.full_name) as place, p.id, p.full_name, p.email, p.role, p.onboarding_step, p.onboarding_complete, p.counselor_id, p.avatar_url,
      p.timezone, p.title, p.headline, p.hometown, p.high_school, p.grad_year, p.profile, p.counselor_approved_at,
      p.archived_at, p.last_active_at
    from public.profiles p
    where p.counselor_id = (select auth.uid())
      and (p.archived_at is not null) = coalesce(p_archived, false)
  ),
  ids as materialized (select array(select m.id from mine m) as list),
  -- The earliest open deadline; one with no date only when none has one.
  next_open as (
    select distinct on (d.student_id) d.id, d.student_id, d.title, d.school, d.type, d.date_label, d.due_date, d.level,
      d.owner, d.description, d.reminder_sent, d.done
    from public.deadlines d
    where d.student_id = any ((select list from ids)::uuid[]) and not d.done
    order by d.student_id, d.due_date, d.id
  ),
  own_status as (
    select o.student_id, o.status, o.note, o.set_by, o.updated_at
    from public.student_status_overrides o
    where o.student_id = any ((select list from ids)::uuid[])
  )
  select coalesce(json_agg(json_build_object(
    'id', m.id, 'full_name', m.full_name, 'email', m.email, 'role', m.role,
    'onboarding_step', m.onboarding_step, 'onboarding_complete', m.onboarding_complete,
    'counselor_id', m.counselor_id, 'avatar_url', m.avatar_url, 'timezone', m.timezone, 'title', m.title,
    'headline', m.headline, 'hometown', m.hometown, 'high_school', m.high_school, 'grad_year', m.grad_year,
    'profile', m.profile, 'counselor_approved_at', m.counselor_approved_at, 'archived_at', m.archived_at,
    'last_active_at', m.last_active_at, 'next_deadline', n, 'status_override', o) order by m.place), '[]'::json)
  from mine m
  full join next_open n on n.student_id = m.id
  full join own_status o on o.student_id = m.id
$$;

comment on function public.counselor_roster(boolean) is
  'GET /students: the caller''s students by name (active, or archived), each with their next open deadline and the counselor''s own status. SECURITY INVOKER: reads as the caller.';

-- ---------------------------------------------------------------------------
-- 3. Invitations
-- ---------------------------------------------------------------------------

create or replace function public.counselor_invitations()
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  with mine as materialized (
    select i.*
    from public.invitations i
    where i.counselor_id = (select auth.uid())
    order by i.created_at desc
    limit 200
  )
  select coalesce(json_agg(json_build_object(
    'id', i.id, 'email', i.email, 'status', i.status, 'created_at', i.created_at, 'expires_at', i.expires_at,
    'accepted_at', i.accepted_at, 'accepted_by', i.accepted_by, 'full_name', i.full_name,
    'grade_level', i.grade_level, 'grad_year', i.grad_year, 'timezone', i.timezone, 'note', i.note,
    'audience', i.audience, 'source', i.source, 'intake_requests', i.intake_requests,
    'requested_at', i.requested_at, 'dismissed_at', i.dismissed_at, 'submitted_at', i.submitted_at,
    'confirmed_at', i.confirmed_at,
    'accepted_by_profile', (
      select json_build_object('full_name', p.full_name) from public.profiles p where p.id = i.accepted_by),
    'referral', (
      select json_build_object(
        'id', f.id, 'invitation_id', f.invitation_id, 'from_student_id', f.from_student_id,
        'from_student', (
          select json_build_object('full_name', s.full_name) from public.profiles s where s.id = f.from_student_id))
      from public.referrals f
      where f.invitation_id = i.id and f.counselor_id = (select auth.uid())
      limit 1),
    'delivery', (
      select json_build_object(
        'invitation_id', d.invitation_id, 'status', d.status, 'channel', d.channel, 'error', d.error,
        'sent_at', d.sent_at, 'delivered_at', d.delivered_at, 'created_at', d.created_at)
      from public.message_deliveries d
      where d.invitation_id = i.id
      order by d.created_at desc
      limit 1)
  ) order by i.created_at desc), '[]'::json)
  from mine i
$$;

comment on function public.counselor_invitations() is
  'GET /invites: the caller''s newest 200 invitations, each with who accepted, the referral behind it and its latest email. SECURITY INVOKER: reads as the caller.';

create or replace function public.building_invitations()
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  with mine as materialized (
    select i.*, (i.status = 'accepted' and i.staged_held_at is not null) as held
    from public.invitations i
    where i.counselor_id = (select auth.uid())
      and i.source in ('intake', 'single', 'mass')
      and i.audience = 'student'
      and i.dismissed_at is null
      and i.confirmed_at is null
      and i.status in ('pending', 'accepted')
    order by i.created_at desc
    limit 100
  )
  select coalesce(json_agg(json_build_object(
    'id', i.id, 'email', i.email, 'status', i.status, 'created_at', i.created_at, 'expires_at', i.expires_at,
    'accepted_at', i.accepted_at, 'accepted_by', i.accepted_by, 'full_name', i.full_name,
    'grade_level', i.grade_level, 'grad_year', i.grad_year, 'timezone', i.timezone, 'note', i.note,
    'audience', i.audience, 'source', i.source, 'intake_requests', i.intake_requests,
    'requested_at', i.requested_at, 'dismissed_at', i.dismissed_at, 'submitted_at', i.submitted_at,
    'confirmed_at', i.confirmed_at,
    'import_data', i.import_data,
    -- How many things the counselor has drafted for them, never the draft itself.
    'info_count', case when jsonb_typeof(i.info) = 'object' then (
      select count(*) from jsonb_object_keys(i.info)) else 0 end,
    'held', i.held,
    'accepted_profile', (
      select json_build_object(
        'id', p.id, 'full_name', p.full_name, 'email', p.email,
        'skipped', p.profile -> 'profileSkipped', 'answers', p.profile -> 'intakeAnswers')
      from public.profiles p
      where p.id = i.accepted_by),
    'delivery', (
      select json_build_object(
        'invitation_id', d.invitation_id, 'status', d.status, 'channel', d.channel, 'error', d.error,
        'sent_at', d.sent_at, 'delivered_at', d.delivered_at, 'created_at', d.created_at)
      from public.message_deliveries d
      where d.invitation_id = i.id
      order by d.created_at desc
      limit 1),
    -- Staged files: counted while they wait for the student (or are held), named only while held.
    'document_count', case when i.status = 'pending' or i.held then (
      select count(*) from public.invitation_documents n where n.invitation_id = i.id) else 0 end,
    'held_files', case when i.held then (
      select json_agg(json_build_object('filename', n.filename, 'title', n.title) order by n.created_at)
      from public.invitation_documents n
      where n.invitation_id = i.id and n.counselor_id = (select auth.uid())) end,
    -- What the counselor asked for, once they have joined: each task with its files and AxIS's latest read.
    'tasks', case when i.status = 'accepted' then (
      select json_agg(json_build_object(
        'id', t.id, 'status', t.status, 'intake_invitation_id', t.intake_invitation_id,
        'intake_request_id', t.intake_request_id, 'intake_answer', t.intake_answer,
        'sent_back_note', t.sent_back_note,
        'documents', (
          select json_agg(json_build_object(
            'deliverable_id', dd.deliverable_id, 'document_id', dd.document_id,
            'document', (
              select json_build_object('filename', o.filename, 'title', o.title, 'bucket', o.bucket,
                'storage_path', o.storage_path, 'external_web_url', o.external_web_url)
              from public.documents o
              where o.id = dd.document_id)) order by dd.created_at, dd.document_id)
          from public.deliverable_documents dd
          where dd.deliverable_id = t.id and dd.role = 'submission'),
        'check', (
          select row_to_json(k) from public.deliverable_tracker_latest k where k.deliverable_id = t.id)))
      from public.deliverables t
      where t.intake_invitation_id = i.id) end,
    'academics', case when i.status = 'accepted' then (
      select row_to_json(a) from public.student_academics a where a.student_id = i.accepted_by) end
  ) order by i.created_at desc), '[]'::json)
  from mine i
$$;

comment on function public.building_invitations() is
  'GET /invites/building: the caller''s invited students not yet confirmed, each with their profile step, staged files, latest email and the tasks behind each request. SECURITY INVOKER: reads as the caller.';

-- ---------------------------------------------------------------------------
-- 4. Past students
-- ---------------------------------------------------------------------------

create or replace function public.past_student_sources(p_limit integer default 501)
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  -- The caller's caseload (`caseloadStudentIds` in the API): their students, those shared with them, themselves.
  with caseload as materialized (
    select p.id from public.profiles p where p.counselor_id = (select auth.uid())
    union
    select s.student_id from public.student_collaborators s where s.counselor_id = (select auth.uid())
    union
    select (select auth.uid())
  ),
  alumni as materialized (
    select r.student_id, r.cycle, r.college_id, r.institution_name
    from public.alumni_records r
    where r.student_id = any (array(select c.id from caseload c))
    order by r.cycle desc, r.student_id
    limit least(greatest(coalesce(p_limit, 501), 1), 2000)
  ),
  ids as materialized (select array(select a.student_id from alumni a) as list)
  select json_build_object(
    'alumni', (select coalesce(json_agg(row_to_json(a) order by a.cycle desc, a.student_id), '[]'::json) from alumni a),
    'profiles', (
      select coalesce(json_agg(json_build_object(
        'id', p.id, 'full_name', p.full_name, 'email', p.email, 'grad_year', p.grad_year,
        'high_school', p.high_school)), '[]'::json)
      from public.profiles p
      where p.id = any ((select list from ids)::uuid[])),
    'academics', (
      select coalesce(json_agg(json_build_object(
        'student_id', m.student_id, 'gpa_unweighted', m.gpa_unweighted, 'gpa_weighted', m.gpa_weighted,
        'gpa_scale', m.gpa_scale, 'sat_superscore', m.sat_superscore, 'act_composite', m.act_composite)), '[]'::json)
      from public.student_academics m
      where m.student_id = any ((select list from ids)::uuid[])),
    'activities', (
      select coalesce(json_agg(json_build_object(
        'id', v.id, 'student_id', v.student_id, 'name', v.name, 'position', v.position,
        'organization', v.organization, 'sort_order', v.sort_order) order by v.id), '[]'::json)
      from public.activities v
      where v.student_id = any ((select list from ids)::uuid[])),
    'colleges', (
      select coalesce(json_agg(json_build_object(
        'id', c.id, 'student_id', c.student_id, 'college_id', c.college_id, 'name', c.name, 'status', c.status,
        'round', c.round, 'decision_date', c.decision_date) order by c.id), '[]'::json)
      from public.student_colleges c
      where c.student_id = any ((select list from ids)::uuid[])),
    'outcomes', (
      select coalesce(json_agg(json_build_object(
        'id', o.id, 'student_id', o.student_id, 'college_id', o.college_id, 'college_name', o.college_name,
        'round', o.round, 'result', o.result, 'enrolled', o.enrolled) order by o.id), '[]'::json)
      from public.admission_outcomes o
      where o.student_id = any ((select list from ids)::uuid[]))
  )
$$;

comment on function public.past_student_sources(integer) is
  'GET /alumni/analysis: the alumni on the caller''s caseload and the rows their page is built from. SECURITY INVOKER: reads as the caller.';

-- ---------------------------------------------------------------------------
-- 5. Who may call them: a signed-in caller, who gets their own rows
-- ---------------------------------------------------------------------------

revoke all on function public.overview_student_summaries() from public, anon;
revoke all on function public.counselor_roster(boolean) from public, anon;
revoke all on function public.counselor_invitations() from public, anon;
revoke all on function public.building_invitations() from public, anon;
revoke all on function public.past_student_sources(integer) from public, anon;
grant execute on function public.overview_student_summaries() to authenticated;
grant execute on function public.counselor_roster(boolean) to authenticated;
grant execute on function public.counselor_invitations() to authenticated;
grant execute on function public.building_invitations() to authenticated;
grant execute on function public.past_student_sources(integer) to authenticated;
