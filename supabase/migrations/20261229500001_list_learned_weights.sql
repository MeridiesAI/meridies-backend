-- List builder v2 learning (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Learning" and the review's
-- "Learning gate"; lib/listLearnedWeights.ts): the weights the offline job (scripts/learn/list-weights.ts) learned from
-- list_builder_choices, for v2 scoring to read.
--
--   list_learned_weights   one row per level whose gate is met: scope 'global' (counselor_id null; at least 10
--                          counselors with at least 50 usable choices each) or 'counselor' (that counselor alone has at
--                          least 50). `weights` holds ONLY the parameters that moved from the hand-set prior, keyed by
--                          parameter name (never a form answer: the job refuses a sensitive key). Every run inserts a
--                          new batch, then deletes every other batch, so a gate no longer met loses its row.
--
-- Service role only, like list_builder_impressions: RLS on, no grants or policies for anon or authenticated, approval
-- gate attached. Ids and numbers only. Deleting a counselor's account deletes their row (cascade).
--
-- Deploy order: either. Before this file the job's insert fails (it stores nothing) and the list builder's read, which
-- happens only with LIST_LEARNED_WEIGHTS=true, warns once and uses the priors for 5 minutes. With the file and no job
-- run the table is empty and nothing changes. Not in REQUIRED_SCHEMA.

create table if not exists public.list_learned_weights (
  id             uuid primary key default gen_random_uuid(),
  -- The job run that wrote the row; readers take the newest row per scope.
  batch_id       uuid not null,
  scope          text not null check (scope in ('global', 'counselor')),
  counselor_id   uuid references public.profiles(id) on delete cascade,
  -- Parameter -> learned weight, only the ones that moved from the prior.
  weights        jsonb not null check (jsonb_typeof(weights) = 'object' and octet_length(weights::text) <= 2000),
  -- Parameter -> how many usable choices had a value for it.
  evidence       jsonb not null check (jsonb_typeof(evidence) = 'object' and octet_length(evidence::text) <= 2000),
  -- Qualifying counselors (global) or that counselor's usable choices.
  n              integer not null check (n >= 0),
  -- The learned share n / (n + k) at that level.
  share          numeric(5, 4) not null check (share between 0 and 1),
  -- LEARNING_CONFIG.version: a reader ignores rows of another version.
  config_version text not null check (length(config_version) between 1 and 40),
  computed_at    timestamptz not null default now(),
  constraint list_learned_weights_scope_counselor check ((scope = 'global') = (counselor_id is null))
);

create index if not exists list_learned_weights_counselor_idx on public.list_learned_weights (counselor_id, computed_at desc);
create index if not exists list_learned_weights_scope_idx on public.list_learned_weights (scope, computed_at desc);
create index if not exists list_learned_weights_batch_idx on public.list_learned_weights (batch_id);

alter table public.list_learned_weights enable row level security;
revoke all on public.list_learned_weights from public, anon, authenticated;
grant all on public.list_learned_weights to service_role;
select private.attach_approval_gate('public.list_learned_weights');
