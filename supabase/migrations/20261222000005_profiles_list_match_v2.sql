-- List builder v2, phase 1: who gets v2, one counselor at a time (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Changes after review", must-fix 5). Every production counselor is solo, so a per-firm switch could reach nobody.
--
--   profiles.list_match_v2  on: this counselor's students' lists use list builder v2 (lib/listMatchLoad.ts
--                           listMatchV2For), while LIST_MATCH_ENABLED stays the kill switch for all matching and the
--                           counselor is approved. Default off.
--
-- Set by hand, as postgres, for a counselor we are trying v2 with:
--   update public.profiles set list_match_v2 = true where id = '<counselor id>';
-- Clients can't set it: profiles' UPDATE grant is per column (this column gets none) and 20261115000001 took away
-- client INSERT, the same as exclude_from_learning (20261120000001).
--
-- Deploy order: either. With the code first, the switch reads the column, finds it missing, answers v1 for everyone and
-- warns once every five minutes. With this file first, the previous build ignores it. Not in REQUIRED_SCHEMA.

alter table public.profiles add column if not exists list_match_v2 boolean not null default false;
