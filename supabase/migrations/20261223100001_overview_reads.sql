-- The counselor Overview's reads, one round trip each.
--
-- Each function answers one route with the raw rows it needs, as one JSON value. The route kept asking PostgREST
-- for the same rows table by table, naming every student in the URL: past a few hundred students the URL was
-- refused (GET /overview/student-summaries answered 500 at 400), past 1,000 rows a table was cut short without a
-- word (`max_rows`), and each read that needed another's ids was one more round trip.
--
--   overview_student_summaries(part)  GET /overview/student-summaries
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

-- In three parts the API asks for at once. Nearly all the time goes to the policies, which are asked about every row,
-- and one call runs on one core: each part is about a third of the rows, so they share the work out side by side.
--   record    class year, academics, visible polygon axes
--   work      activities, awards, essays, recommendation tasks, the next meeting
--   schools   the college list, the number planned, scholarships, award letters
create or replace function public.overview_student_summaries(p_part text)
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
  )
  select coalesce(json_agg(case p_part
    when 'record' then json_build_object(
      'id', r.id,
      'grad_year', r.grad_year,
      'academics', (
        select json_build_object(
          'gpa_weighted', a.gpa_weighted, 'gpa_unweighted', a.gpa_unweighted, 'gpa_scale', a.gpa_scale,
          'sat_superscore', a.sat_superscore, 'act_composite', a.act_composite, 'rigor_context', a.rigor_context,
          'rigor_count', a.rigor_count, 'class_rank', a.class_rank, 'class_rank_value', a.class_rank_value)
        from public.student_academics a
        where a.student_id = r.id),
      'axes', (
        select json_agg(json_build_object(
          'id', x.id, 'key', x.key, 'label', x.label, 'description', x.description, 'max_score', x.max_score,
          'auto_score', x.auto_score, 'manual_score', x.manual_score, 'ai_score', x.ai_score, 'score', x.score,
          'note', x.note, 'source', x.source, 'sort_order', x.sort_order) order by x.sort_order, x.key)
        from public.student_polygon_axes x
        where x.student_id = r.id and not x.hidden))
    when 'work' then json_build_object(
      'id', r.id,
      'activities', (select count(*) from public.activities v where v.student_id = r.id),
      'awards', (select count(*) from public.awards w where w.student_id = r.id),
      'essays', (
        select json_agg(e.status order by e.sort_order, e.created_at, e.id)
        from public.essays e
        where e.student_id = r.id),
      'recommendations', (
        select json_agg(d.status)
        from public.deliverables d
        where d.student_id = r.id and d.kind = 'recommendation'),
      -- Only the next one, so a weekly series is one row checked, not a year of them.
      'meeting', (
        select json_build_object('id', m.id, 'title', m.title, 'starts_at', m.starts_at, 'mode', m.mode)
        from public.meetings m
        where m.student_id = r.id and m.status = 'scheduled' and m.starts_at >= now()
        order by m.starts_at
        limit 1))
    when 'schools' then json_build_object(
      'id', r.id,
      'colleges', (
        select json_agg(json_build_object('name', c.name, 'status', c.status) order by c.sort_order, c.id)
        from public.student_colleges c
        where c.student_id = r.id),
      'colleges_planned', (
        select pd.colleges_planned from public.student_personal_details pd where pd.student_id = r.id),
      'scholarships', (
        select json_agg(json_build_object(
          'name', s.name, 'status', s.status, 'amount_cents', s.amount_cents, 'awarded_cents', s.awarded_cents,
          'deadline', s.deadline) order by s.created_at, s.id)
        from public.scholarship_matches s
        where s.student_id = r.id),
      'letters', (
        select json_agg(json_build_object(
          'school_name', l.school_name,
          'scholarships_cents', l.scholarships_cents,
          'award_letter_items', (
            select json_agg(json_build_object('label', i.label, 'category', i.category, 'amount_cents', i.amount_cents)
                            order by i.sort_order, i.id)
            from public.award_letter_items i
            where i.award_letter_id = l.id)) order by l.created_at, l.id)
        from public.award_letters l
        where l.student_id = r.id))
  end), '[]'::json)
  from roster r
$$;

comment on function public.overview_student_summaries(text) is
  'GET /overview/student-summaries: the caller''s active students, each with a third of the raw rows its Overview card is made of (record, work or schools). SECURITY INVOKER: reads as the caller.';

-- ---------------------------------------------------------------------------
-- 2. The roster
-- ---------------------------------------------------------------------------

-- No bitmap scans here: they lose the index's order, so every open deadline would be fetched, asked about by the
-- policy and sorted to keep one. Walking (student_id, due_date) stops at the first.
create or replace function public.counselor_roster(p_archived boolean default false)
returns json
language sql
stable
security invoker
set search_path = ''
set enable_bitmapscan = off
as $$
  select coalesce(json_agg(json_build_object(
    'id', p.id, 'full_name', p.full_name, 'email', p.email, 'role', p.role,
    'onboarding_step', p.onboarding_step, 'onboarding_complete', p.onboarding_complete,
    'counselor_id', p.counselor_id, 'avatar_url', p.avatar_url, 'timezone', p.timezone, 'title', p.title,
    'headline', p.headline, 'hometown', p.hometown, 'high_school', p.high_school, 'grad_year', p.grad_year,
    'profile', p.profile, 'counselor_approved_at', p.counselor_approved_at, 'archived_at', p.archived_at,
    'last_active_at', p.last_active_at,
    -- The earliest open deadline; one with no date only when none has one.
    'next_deadline', (
      select json_build_object(
        'id', d.id, 'student_id', d.student_id, 'title', d.title, 'school', d.school, 'type', d.type,
        'date_label', d.date_label, 'due_date', d.due_date, 'level', d.level, 'owner', d.owner,
        'description', d.description, 'reminder_sent', d.reminder_sent, 'done', d.done)
      from public.deadlines d
      where d.student_id = p.id and not d.done
      order by d.due_date
      limit 1),
    'status_override', (
      select json_build_object(
        'student_id', o.student_id, 'status', o.status, 'note', o.note, 'set_by', o.set_by, 'updated_at', o.updated_at)
      from public.student_status_overrides o
      where o.student_id = p.id)
  ) order by p.full_name), '[]'::json)
  from public.profiles p
  where p.counselor_id = (select auth.uid())
    and (p.archived_at is not null) = coalesce(p_archived, false)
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

revoke all on function public.overview_student_summaries(text) from public, anon;
revoke all on function public.counselor_roster(boolean) from public, anon;
revoke all on function public.counselor_invitations() from public, anon;
revoke all on function public.building_invitations() from public, anon;
revoke all on function public.past_student_sources(integer) from public, anon;
grant execute on function public.overview_student_summaries(text) to authenticated;
grant execute on function public.counselor_roster(boolean) to authenticated;
grant execute on function public.counselor_invitations() to authenticated;
grant execute on function public.building_invitations() to authenticated;
grant execute on function public.past_student_sources(integer) to authenticated;
