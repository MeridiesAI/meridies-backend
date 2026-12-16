-- Profile Update: only the server files a "filed update" (bug sweep 2026-11-28, finding R2-1 follow-up).
--
-- `profile_updates` is the filed log the counselor reads on the student page ("what the student reported and where
-- it was filed"). Its insert policy `profile_updates_insert_self` (20261010000005) only checked that the row is the
-- caller's own and that they are a student, and authenticated held a table INSERT grant. So a student, with their own
-- login and the public anon key, could `POST /rest/v1/profile_updates {...}` and put any "filed update" in front of
-- their counselor (any summary, any details, a filed_id that points at nothing or at a row it doesn't describe),
-- skipping every check the chat and POST /profile-updates/file make (completeness, not-an-achievement, the sheet row
-- actually written). 20261216000009 closed the sibling table (profile_update_messages); this closes the log.
--
-- After this file clients have no INSERT on public.profile_updates (grant revoked and the policy dropped). The API
-- writes the log row with the service role (src/lib/profileUpdates.ts fileDraft, same PR), only for the caller's own
-- id, after the route's checks and after the sheet row went in on the caller's own client. Clients never had UPDATE
-- or DELETE (no grant, no policy; 20261010000005 revoked all first); they are revoked again here so the table's
-- client rights are exactly SELECT. Reading is unchanged (profile_updates_select, can_view_student).
--
-- Deploy order: CODE FIRST. The previous build inserts the log row with the student's own login, so if this file
-- applies before the new build is live, filing (the chat's final "Shall I add it?" yes, and POST
-- /profile-updates/file) writes the activity/honor sheet row and then answers 403 instead of logging it: the sheet
-- has the entry, the counselor's Profile Updates list misses it, and the student sees an error. The new build works
-- with or without this file. Not in REQUIRED_SCHEMA (the new code needs no new schema; nothing to detect).
-- Re-runnable.

drop policy if exists profile_updates_insert_self on public.profile_updates;

revoke insert, update, delete, truncate on table public.profile_updates from anon, authenticated;

comment on table public.profile_updates is
  'SV Demo v2: what a student reported through Profile Update and where it was filed (activities/awards). Append-only; '
  'the counselor reads it on the student page. Written only by the API with the service role (sweep R2-1 follow-up, '
  '20261218000002); clients may only SELECT.';
