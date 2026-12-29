-- List builder v2, phase 3: one counselor note per practice per college (spec "Changes after review", must-fix 1: "one
-- row per practice (the firm, else the solo counselor) per college"; decision table: "a short note (<= 500 characters)
-- plus one tag"). 20261222000002 allowed one note per practice, college AND tag; nothing wrote the table before this
-- phase's routes (PUT /colleges/:id/counselor-note), so it should be empty. If a practice somehow has more than one
-- note on a college, the newest is kept and the older ones are deleted, so the new unique key can be added.
--
-- Who reads and writes is unchanged (the practice only, the college_accessibility_overrides pattern; no student,
-- parent, other practice or pending counselor). Notes never reach college_feature_values; the list builder reads a
-- practice's note value for that practice's own lists only (lib/listV2Load.ts, as the caller).
--
-- Deploy order: either. With the code first, PUT writes over the practice's note (the route looks it up by college) and
-- a second tag would get its own row until this applies. Re-runnable. Not in REQUIRED_SCHEMA.

delete from public.college_counselor_notes n
 using public.college_counselor_notes newer
 where newer.scope_id = n.scope_id
   and newer.college_id = n.college_id
   and (newer.updated_at, newer.id) > (n.updated_at, n.id);

alter table public.college_counselor_notes drop constraint if exists college_counselor_notes_scope_college_tag_key;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'college_counselor_notes_scope_college_key') then
    alter table public.college_counselor_notes
      add constraint college_counselor_notes_scope_college_key unique (scope_id, college_id);
  end if;
end;
$$;
