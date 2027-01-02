-- Shared roster: a firm's Consultants can open each other's active students, view only.
--
--   practice_settings.shared_roster   the firm's switch, OFF by default. A firm owner or admin changes it (the
--                                     existing practice_settings policies); every change is kept in audit_log.
--   shared_roster()                   the list: every shared student's name, class and Consultant, plus the Consultants.
--   shared_student(id)                one student, as a fixed list of fields.
--
-- WHY FUNCTIONS AND NOT WIDER ROW RULES. About seventy tables ask private.can_view_student / viewable_student_ids /
-- is_counselor_of, private ones among them (notes, messages, meeting notes, guardians), and many screens, jobs and
-- AxIS read "every row I may see" as "my students". Widening those rules, or adding a student_collaborators row per
-- pair, would open the private tables and fill every Consultant's own pages with the firm's students. So no row rule
-- changes here: a colleague still reads nothing from any table, can write nothing, and these two functions are the only
-- way in. Nothing is stored per pair, so leaving the firm, losing approval, archiving, a caseload transfer and the
-- switch itself all count on the next read.
--
-- WHAT shared_student LEAVES OUT, on purpose (add a field only after checking this list): notes of every kind, status
-- and strength scores, learning support, list preferences and private answers, financial aid, contact details, parents,
-- birthday and background answers, essay text, files and recommendation letters, messages, meetings, calendar, tasks
-- hidden from the student, intake requests, and the Reach / Target / Safety labels (20261230100001).
--
-- Deploy order: either. Before this file the API answers as it did and the app shows no switch. Not in
-- REQUIRED_SCHEMA. Adds a column with a default, functions and a trigger; no existing function or policy changes.
-- Rollback: update practice_settings set shared_roster = false; then drop the functions, the trigger and the column.

alter table public.practice_settings add column if not exists shared_roster boolean not null default false;

-- A firm's setting only, like caseload_default_receiver.
alter table public.practice_settings drop constraint if exists practice_settings_shared_roster_firm;
alter table public.practice_settings add constraint practice_settings_shared_roster_firm
  check (not shared_roster or firm_id is not null);

comment on column public.practice_settings.shared_roster is
  'The firm''s Consultants may open each other''s active students, view only (shared_roster(), shared_student()).';

grant update (shared_roster) on public.practice_settings to authenticated;

-- ---- who turned it on or off, and when ------------------------------------------------------------------------

create or replace function private.practice_settings_log_shared_roster()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
begin
  if new.shared_roster is distinct from (case when tg_op = 'UPDATE' then old.shared_roster else false end) then
    insert into public.audit_log (actor_id, action, entity_type, entity_id, metadata)
    values ((select auth.uid()), case when new.shared_roster then 'firm.shared_roster_on' else 'firm.shared_roster_off' end,
            'firm', new.firm_id, '{}'::jsonb);
  end if;
  return null;
end;
$$;
revoke all on function private.practice_settings_log_shared_roster() from public, anon, authenticated;

drop trigger if exists practice_settings_log_shared_roster on public.practice_settings;
create trigger practice_settings_log_shared_roster
  after insert or update of shared_roster on public.practice_settings
  for each row execute function private.practice_settings_log_shared_roster();

-- ---- the rule, in one place ------------------------------------------------------------------------------------

-- The firm whose shared roster this person may use, or null: an approved Consultant, in the firm now, not on an
-- Assistant seat, with the switch on.
create or replace function private.shared_roster_firm(p_viewer uuid)
returns uuid
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
declare
  v_firm uuid;
begin
  if p_viewer is null or not private.is_counselor(p_viewer) then
    return null;
  end if;
  v_firm := private.crm_workspace_firm(p_viewer);
  if v_firm is null
     or exists (select 1 from public.firm_members m
                 where m.firm_id = v_firm and m.profile_id = p_viewer and m.seat_role = 'assistant')
     or not exists (select 1 from public.practice_settings s where s.firm_id = v_firm and s.shared_roster) then
    return null;
  end if;
  return v_firm;
end;
$$;

-- The firm's Consultants whose students are shared: approved, and in the firm now.
create or replace function private.shared_roster_consultants(p_firm uuid)
returns uuid[]
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return array(
    select x.id from (
      select m.profile_id as id from public.firm_members m where m.firm_id = p_firm
      union
      select f.owner_id from public.firms f where f.id = p_firm
    ) x
    where private.is_counselor(x.id) and private.crm_workspace_firm(x.id) = p_firm
  );
end;
$$;

revoke all on function private.shared_roster_firm(uuid) from public, anon, authenticated;
revoke all on function private.shared_roster_consultants(uuid) from public, anon, authenticated;

-- ---- the list --------------------------------------------------------------------------------------------------

-- { on: false } for anyone who may not use it; never an error, so the answer says nothing about the firm.
create or replace function public.shared_roster()
returns json
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
declare
  v_firm        uuid := private.shared_roster_firm((select auth.uid()));
  v_consultants uuid[];
begin
  if v_firm is null then
    return json_build_object('on', false);
  end if;
  v_consultants := private.shared_roster_consultants(v_firm);
  return json_build_object(
    'on', true,
    'students', coalesce((
      select json_agg(json_build_object('id', s.id, 'full_name', s.full_name, 'grad_year', s.grad_year,
                                        'counselor_id', s.counselor_id) order by s.full_name, s.id)
        from public.profiles s
       where s.counselor_id = any (v_consultants) and s.role = 'student' and s.archived_at is null
         and not exists (select 1 from public.alumni_records a where a.student_id = s.id)
    ), '[]'::json),
    'consultants', coalesce((
      select json_agg(json_build_object('id', c.id, 'full_name', c.full_name) order by c.full_name, c.id)
        from public.profiles c where c.id = any (v_consultants)
    ), '[]'::json)
  );
end;
$$;

-- ---- one student -----------------------------------------------------------------------------------------------

-- null for a student the caller may not open, whatever the reason.
create or replace function public.shared_student(p_student uuid)
returns json
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
declare
  v_firm    uuid := private.shared_roster_firm((select auth.uid()));
  v_student public.profiles%rowtype;
begin
  if v_firm is null or p_student is null then
    return null;
  end if;
  select * into v_student from public.profiles s
   where s.id = p_student and s.role = 'student' and s.archived_at is null
     and s.counselor_id = any (private.shared_roster_consultants(v_firm))
     and not exists (select 1 from public.alumni_records a where a.student_id = s.id);
  if not found then
    return null;
  end if;

  return json_build_object(
    'id', v_student.id,
    'full_name', v_student.full_name,
    'grad_year', v_student.grad_year,
    'high_school', v_student.high_school,
    'consultant', (select json_build_object('id', c.id, 'full_name', c.full_name, 'email', c.email)
                     from public.profiles c where c.id = v_student.counselor_id),
    'intended_majors', (select d.intended_majors from public.student_personal_details d where d.student_id = p_student),
    'academics', (
      select json_build_object('gpa_unweighted', a.gpa_unweighted, 'gpa_weighted', a.gpa_weighted, 'gpa_scale', a.gpa_scale,
                               'class_rank', coalesce(a.class_rank_value, a.class_rank),
                               'sat_superscore', a.sat_superscore, 'act_composite', a.act_composite)
        from public.student_academics a where a.student_id = p_student),
    'test_scores', coalesce((
      select json_agg(json_build_object('id', t.id, 'exam', t.exam, 'score', t.score, 'taken_on', t.taken_on)
                      order by t.sort_order, t.created_at, t.id)
        from public.test_scores t where t.student_id = p_student), '[]'::json),
    'courses', coalesce((
      select json_agg(json_build_object('id', c.id, 'name', c.name, 'type', c.type, 'grade', c.grade, 'school_year', c.school_year)
                      order by c.sort_order, c.created_at, c.id)
        from public.courses c where c.student_id = p_student), '[]'::json),
    'activities', coalesce((
      select json_agg(json_build_object('id', x.id, 'name', x.name, 'position', x.position, 'organization', x.organization,
                                        'grade_levels', x.grade_levels, 'hours_per_week', x.hours_per_week,
                                        'weeks_per_year', x.weeks_per_year, 'description', x.description)
                      order by x.sort_order, x.created_at, x.id)
        from public.activities x where x.student_id = p_student), '[]'::json),
    'awards', coalesce((
      select json_agg(json_build_object('id', w.id, 'name', w.name, 'level', w.level, 'year', w.year)
                      order by w.sort_order, w.created_at, w.id)
        from public.awards w where w.student_id = p_student), '[]'::json),
    'colleges', coalesce((
      select json_agg(json_build_object('id', k.id, 'name', k.name, 'round', k.round, 'status', k.status,
                                        'deadline', coalesce(k.custom_deadline, k.deadline))
                      order by k.sort_order, k.created_at, k.id)
        from public.student_colleges k where k.student_id = p_student), '[]'::json),
    'essays', coalesce((
      select json_agg(json_build_object('id', e.id, 'title', e.title, 'school', e.school, 'status', e.status,
                                        'word_count', e.word_count, 'word_limit', e.word_limit, 'due_date', e.due_date)
                      order by e.sort_order, e.created_at, e.id)
        from public.essays e where e.student_id = p_student), '[]'::json),
    -- Open tasks the student sees too. Never an intake request or an aid form, and never a title that names learning
    -- support or family finances: those stay with the student's own Consultant.
    'tasks', coalesce((
      select json_agg(json_build_object('id', d.id, 'title', d.title, 'status', d.status, 'due_date', d.due_date)
                      order by d.due_date nulls last, d.created_at, d.id)
        from public.deliverables d
       where d.student_id = p_student and d.visible_to_student and d.status <> 'complete'
         and d.intake_request_id is null and d.kind <> 'aid-form'
         and d.title !~* '\m(ieps?|504|accommodations?|disabilit(y|ies)|learning (support|differences?)|neuropsych\w*|adhd|dyslexi\w*|fafsa|css|financial|tax(es)?|w-?2s?|1040|income|aid)\M'
    ), '[]'::json)
  );
end;
$$;

revoke all on function public.shared_roster() from public, anon;
revoke all on function public.shared_student(uuid) from public, anon;
grant execute on function public.shared_roster() to authenticated;
grant execute on function public.shared_student(uuid) to authenticated;

notify pgrst, 'reload schema';
