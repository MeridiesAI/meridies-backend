-- The API reads match_consented_at through the caller's own row-level read (routes/matchLinks.ts COLUMNS), but
-- 20261229600001 left it out of the column grant, so every list, confirm and end answered 500
-- ("permission denied for table match_student_links"). It is a yes/no time, shown to both sides of the link.
-- match_student_ref stays service-role only. Additive and safe to run twice.
grant select (match_consented_at) on public.match_student_links to authenticated;
