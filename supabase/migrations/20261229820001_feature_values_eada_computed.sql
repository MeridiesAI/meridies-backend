-- List builder v2: two more source types for college_feature_values (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Changes after review", must-fix 2; the official-data ingest, scripts/ingest/official-features.ts).
--
--   eada      the Equity in Athletics Disclosure Act institution file (Department of Education, OPE): athletics division.
--             IPEDS only says whether a school is an NCAA member, so the division comes from here.
--   computed  a value worked out in code only from official numbers and a fixed public list, never from a model or a
--             college's page: miles from the Scorecard coordinates to the nearest commercial airport.
--
-- Both rank with the official sources (src/lib/featurePrecedence.ts: ipeds, scorecard, clery, eada, cds, computed >
-- the practice's counselor note > licensed > scraped).
--
-- Only the CHECK changes: no new table, no policy change (college_feature_values keeps its select policy for
-- authenticated, its approval gate and its service-role-only writes).
--
-- Deploy order: either. The serving build skips a row whose source it doesn't know (isSourceType), and nothing writes
-- these sources until a person runs the ingest after this file is applied. Not in REQUIRED_SCHEMA.

alter table public.college_feature_values drop constraint if exists college_feature_values_source_type_check;
alter table public.college_feature_values add constraint college_feature_values_source_type_check
  check (source_type in ('ipeds', 'scorecard', 'clery', 'eada', 'cds', 'computed', 'licensed', 'scraped'));
