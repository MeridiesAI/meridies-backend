-- List builder v2: Reach / Target / Safety is served by the API only (spec decision table, "Labels switch, database";
-- AGENTS.md "List builder v2: the labels gap in the database").
--
-- A student whose counselor keeps labels hidden (profiles.list_labels_for_students false, lib/listV2Labels.ts
-- studentHidesFit) gets `fit` null from every API answer, but the list tables are the student's own under RLS, so
-- their own login could read the stored band straight from PostgREST (`/rest/v1/student_colleges?select=fit`).
-- Postgres can't hide a column for some rows only, and a counselor and a student are the same database role
-- (`authenticated`), so this takes the band columns away from every client and the API puts them back (service role,
-- by the ids of rows the caller's own RLS read just returned; lib/fitColumns.ts), deciding per caller as before.
--
--   student_colleges, student_college_recommendations, college_list_items: `fit`
--   student_college_fit: `fit` and the three admit probabilities (the odds say the band as plainly)
--
-- `authenticated` keeps SELECT on every other column (a column grant, like forum_posts and agreement_signatures);
-- `anon` has no policy on these tables and gets nothing back. INSERT / UPDATE / DELETE grants are unchanged: a counselor
-- still sets fit through the API on their own client, and private.student_colleges_counselor_columns still refuses a
-- student. Triggers and SECURITY DEFINER functions (axis trash, notifications) don't need column privileges.
--
-- A client `select=*` on these tables is now refused (42501) for everyone: name the columns (CLIENT_COLUMNS in
-- lib/fitColumns.ts). A column added to one of these tables later needs its own `grant select (col) ... to
-- authenticated` (test/integration/list-fit-db.test.mjs fails otherwise).
--
-- Deploy order: CODE FIRST. The build before this one reads these tables with `select *` as the caller, and that
-- answers 42501 once this applies (the college list board would fail for everyone). The code of this change reads only
-- granted columns, so it runs the same with or without this file. Approve the migration job only after the Railway
-- deploy of the same commit is live. Not in REQUIRED_SCHEMA.
-- Rollback: `grant select on public.<table> to authenticated;` for the four tables (the code keeps working).

revoke select on public.student_colleges from anon, authenticated;
grant select (
  id, student_id, college_id, name, initials, brand_color, round, status, binding, deadline, notes, added_by,
  sort_order, created_at, updated_at, custom_deadline, intended_major, recs_required, recs_in_hand, testing,
  application_fee_cents, decision_date
) on public.student_colleges to authenticated;
-- The row's physical place, read as the caller by public.roster_college_lists() (20261223400001) to break ties between
-- rows added at the same moment; a system column needs its own grant once the table-level one is gone. It says nothing.
grant select (ctid) on public.student_colleges to authenticated;

revoke select on public.student_college_recommendations from anon, authenticated;
grant select (
  id, student_id, college_id, name, suggested_by, why, status, recommended_by, ai_run_id, created_at, updated_at
) on public.student_college_recommendations to authenticated;

revoke select on public.college_list_items from anon, authenticated;
grant select (
  id, variant_id, student_id, college_id, name, round, note, sort_order
) on public.college_list_items to authenticated;

revoke select on public.student_college_fit from anon, authenticated;
grant select (
  id, student_id, college_id, student_college_id, combined_program_id, sample_size, why_fit, factors, citations,
  ai_run_id, computed_at
) on public.student_college_fit to authenticated;

comment on column public.student_colleges.fit is
  'Reach / Target / Safety. No client reads it (20261230100001): the API serves it, null for a v2 student whose counselor keeps labels hidden (lib/fitColumns.ts).';
comment on column public.student_college_recommendations.fit is
  'Reach / Target / Safety. No client reads it (20261230100001); the API serves it (lib/fitColumns.ts).';
