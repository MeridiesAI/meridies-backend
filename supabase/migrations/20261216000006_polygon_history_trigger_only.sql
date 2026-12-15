-- Strength-profile growth history: only the axes trigger writes it, never a client
-- (bug sweep 2026-11-28, finding D5).
--
-- polygon_axis_history is the "recorded growth" chart families see. AGENTS.md calls it append-only and
-- trigger-written: `private.polygon_axes_record_history()` (SECURITY DEFINER, 20260918000001) adds a row each time a
-- counselor's change moves a score on student_polygon_axes, stamped now() and auth.uid(). But the table still had a
-- client INSERT policy (`polygon_axis_history_insert`, narrowed by 20261010000002 to counselors/write collaborators)
-- and `authenticated` held INSERT/UPDATE/DELETE on every column. So a counselor or write collaborator could
-- `POST /rest/v1/polygon_axis_history {student_id, axis_key, score, recorded_at: "<a year ago>", recorded_by: <anyone>}`
-- and invent past growth, attributed to anyone.
--
-- After this file:
--   * the client INSERT policy is gone, and `anon` / `authenticated` hold no INSERT, UPDATE, DELETE, TRUNCATE,
--     REFERENCES or TRIGGER on the table (a direct POST answers 403 "permission denied");
--   * SELECT is unchanged (`polygon_axis_history_select`, private.can_view_student), so the student, their
--     counselors and collaborators still read the chart;
--   * the trigger still writes: it is SECURITY DEFINER, owned by postgres, and needs no client grant or policy.
--     No API route inserts into this table (the API only reads it: GET /polygon/history, the student page, the
--     record export); the service role keeps its grants.
--
-- Deploy order: either. No build, current or previous, writes this table as the user, so nothing a real screen uses
-- is lost whichever lands first. Re-runnable. Not in REQUIRED_SCHEMA (it adds no table or column). No new table, so
-- no approval_gate change (the table's restrictive approval_gate stays as it was).

drop policy if exists polygon_axis_history_insert on public.polygon_axis_history;

revoke insert, update, delete, truncate, references, trigger on public.polygon_axis_history from anon, authenticated;

comment on table public.polygon_axis_history is
  'Append-only time series of polygon axis scores, written only by private.polygon_axes_record_history() (the student_polygon_axes trigger). Clients hold SELECT only (20261216000006): no insert, update or delete path.';
