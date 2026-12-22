-- List builder v2, phase 1: where the student's list form answers live (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Changes after review", must-fix 6). Two tables on purpose:
--
--   student_list_preferences      the ordinary answers (importance and follow-ups per parameter, ranked majors, the
--                                 optional free text) as one jsonb object, plus home_state (two capital letters), which
--                                 decides whether a public college's net price applies (federal net price is in-state
--                                 only). The standard student shape (private.attach_student_policies): the student,
--                                 their counselor and write collaborators edit; read collaborators read.
--   student_list_private_answers  SENSITIVE: the household income range and the support services asked for
--                                 (first_gen, disability, tutoring, mental_health, career_coaching). Readable and
--                                 writable ONLY by the student themselves and their primary counselor
--                                 (profiles.counselor_id, while an approved counselor: the student_learning_support rule
--                                 of 20261216000005). No collaborator, firm colleague, parent or other student. Not on
--                                 the AI allowlist (lib/context/ai-allowlist.ts; test/unit/context-allowlist.test.ts
--                                 asserts it). Never in a prompt, a log row or a written reason (lib/listPrivacy.ts);
--                                 the learning logs keep only the weights these answers produced. After a caseload
--                                 transfer the new primary counselor reads them and the old one doesn't.
--
-- Deploy order: after 20261222000002 (its private.stamp_updated_by). Either order with the code. Nothing writes these until phase 3 (the form and its routes). Additive only; not in
-- REQUIRED_SCHEMA.

-- ---------------------------------------------------------------------------
-- The ordinary answers
-- ---------------------------------------------------------------------------

create table if not exists public.student_list_preferences (
  student_id uuid primary key references public.profiles(id) on delete cascade,
  answers    jsonb not null default '{}'::jsonb
               check (jsonb_typeof(answers) = 'object' and octet_length(answers::text) <= 16000),
  home_state text check (home_state is null or home_state ~ '^[A-Z]{2}$'),
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- updated_by is the writer's own id (private.stamp_updated_by, 20261222000002), never a client value.
drop trigger if exists student_list_preferences_stamp_updated_by on public.student_list_preferences;
create trigger student_list_preferences_stamp_updated_by before insert or update on public.student_list_preferences
  for each row execute function private.stamp_updated_by();

drop trigger if exists student_list_preferences_set_updated_at on public.student_list_preferences;
create trigger student_list_preferences_set_updated_at before update on public.student_list_preferences
  for each row execute function public.set_updated_at();

revoke all on public.student_list_preferences from public, anon, authenticated;
grant select, delete on public.student_list_preferences to authenticated;
grant insert (student_id, answers, home_state) on public.student_list_preferences to authenticated;
-- No student_id: a row can't be moved to another student.
grant update (answers, home_state) on public.student_list_preferences to authenticated;
grant all on public.student_list_preferences to service_role;

select private.attach_student_policies('student_list_preferences');
select private.attach_approval_gate('public.student_list_preferences');

-- ---------------------------------------------------------------------------
-- The sensitive answers
-- ---------------------------------------------------------------------------

create table if not exists public.student_list_private_answers (
  student_id       uuid primary key references public.profiles(id) on delete cascade,
  income_band      text check (income_band is null or income_band in ('0-30k', '30-48k', '48-75k', '75-110k', '110k+', 'prefer_not')),
  support_services text[] not null default '{}'
                     check (support_services <@ array['first_gen', 'disability', 'tutoring', 'mental_health', 'career_coaching']::text[]),
  updated_by       uuid references public.profiles(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- updated_by is the writer's own id (private.stamp_updated_by, 20261222000002), never a client value.
drop trigger if exists student_list_private_answers_stamp_updated_by on public.student_list_private_answers;
create trigger student_list_private_answers_stamp_updated_by before insert or update on public.student_list_private_answers
  for each row execute function private.stamp_updated_by();

drop trigger if exists student_list_private_answers_set_updated_at on public.student_list_private_answers;
create trigger student_list_private_answers_set_updated_at before update on public.student_list_private_answers
  for each row execute function public.set_updated_at();

alter table public.student_list_private_answers enable row level security;
revoke all on public.student_list_private_answers from public, anon, authenticated;
grant select, delete on public.student_list_private_answers to authenticated;
grant insert (student_id, income_band, support_services) on public.student_list_private_answers to authenticated;
grant update (income_band, support_services) on public.student_list_private_answers to authenticated;
grant all on public.student_list_private_answers to service_role;

drop policy if exists student_list_private_answers_owner on public.student_list_private_answers;
create policy student_list_private_answers_owner on public.student_list_private_answers
  for all to authenticated
  using (
    student_id = (select auth.uid())
    or (private.get_user_counselor_id(student_id) = (select auth.uid()) and private.is_counselor((select auth.uid())))
  )
  with check (
    student_id = (select auth.uid())
    or (private.get_user_counselor_id(student_id) = (select auth.uid()) and private.is_counselor((select auth.uid())))
  );

select private.attach_approval_gate('public.student_list_private_answers');
