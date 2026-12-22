-- List builder v2, phase 1: log what learning will need with every list shown (spec
-- docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Changes after review", must-fix 4).
--
--   list_builder_impressions.scoring_version  which scoring produced the row (lib/listMatch.ts SCORING_VERSION_V1,
--                                             later v2 versions), so learning never mixes runs it can't compare
--   list_builder_impressions.weights          the student's weights for the run, keyed by parameter (the same object on
--                                             every row of the run). Never a form answer: lib/listPrivacy.ts refuses a
--                                             row with an income or support-services key, and the run isn't logged
--   list_builder_impressions.attributes       that school's feature values as the ranking saw them
--
-- Written only when list matching ran (LIST_MATCH_ENABLED); otherwise null, and the rows are as before. Who reads and
-- writes is unchanged: the service role only (20261119000001).
--
-- Deploy order: either. All three are nullable, so the serving build's inserts still work after this applies. Code
-- first: the insert with the new keys fails (42703/PGRST204), lib/listLearning.ts writes the row again without them
-- and doesn't try them for 5 minutes. Not in REQUIRED_SCHEMA.

alter table public.list_builder_impressions
  add column if not exists scoring_version text
    check (scoring_version is null or length(scoring_version) between 1 and 40),
  add column if not exists weights jsonb
    check (weights is null or (jsonb_typeof(weights) = 'object' and octet_length(weights::text) <= 2000)),
  add column if not exists attributes jsonb
    check (attributes is null or (jsonb_typeof(attributes) = 'object' and octet_length(attributes::text) <= 4000));
