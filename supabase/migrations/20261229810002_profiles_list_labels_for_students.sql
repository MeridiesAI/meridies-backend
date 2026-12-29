-- List builder v2, phase 3: may this counselor's students see the reach / target / likely labels? (spec decision
-- table: "Each counselor decides", Elvin 2026-12-22, a per-counselor switch, default hidden; counselors always see them.)
--
--   profiles.list_labels_for_students  on: the counselor's students see the labels on their own list-builder answers and
--                                      college list. Default off (hidden). Read from the student's primary counselor
--                                      (lib/listV2Labels.ts, service role after the route's access check); enforced on
--                                      list builder v2 only (students of a counselor with list_match_v2).
--
-- Written by the counselor on their own row (PUT /colleges/list-builder/settings, on the caller's client): profiles'
-- UPDATE grant is per column (20260828000014), so this column joins it, and profiles_update_self keeps a user to their
-- own row. A student setting it on their own row changes nothing (only a counselor's value is read).
--
-- Deploy order: either. With the code first, the switch reads as off (labels hidden for v2 students; nobody has v2 on)
-- and the settings route answers 503 list_form_unavailable. Not in REQUIRED_SCHEMA. No table is created.

alter table public.profiles add column if not exists list_labels_for_students boolean not null default false;

grant update (list_labels_for_students) on public.profiles to authenticated;
