-- Application stories (the applicant profile library, phase 3). College students share their application story on
-- Meridies Match; the Match team de-identifies it and Match sends the de-identified version here, keyed by a random
-- id (workspace_id) that means nothing outside Match. Consultants the Meridies team switches on read them in Workspace.
--
-- Only additions. Every table has RLS on and no grant to anon or authenticated: the API reads and writes them with
-- the service role, behind its own checks (routes/stories.ts), and answers a fixed list of fields.
-- Nothing here holds a name, email, high school or raw answer. Not on the AI allowlist, and no AxIS, search,
-- embedding or list-matching loader reads them (test/unit/stories.test.ts checks).

create table public.story_profiles (
  workspace_id uuid primary key,
  profile      jsonb not null check (jsonb_typeof(profile) = 'object' and pg_column_size(profile) <= 65536),
  -- Copies of three profile fields, for the filters.
  major_area   text not null default '',
  categories   text[] not null default '{}',
  results      text[] not null default '{}',
  published_at timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index story_profiles_categories_idx on public.story_profiles using gin (categories);
create index story_profiles_results_idx on public.story_profiles using gin (results);

-- Which consultants see the library. Off unless the team turns it on (a row with enabled = true).
create table public.story_access (
  counselor_id uuid primary key references public.profiles(id) on delete cascade,
  enabled      boolean not null default false,
  changed_by   text not null check (char_length(changed_by) between 3 and 320),
  changed_at   timestamptz not null default now()
);

create table public.story_agreements (
  counselor_id uuid not null references public.profiles(id) on delete cascade,
  version      text not null check (char_length(version) between 1 and 40),
  agreed_at    timestamptz not null default now(),
  primary key (counselor_id, version)
);

-- One row per consultant, story and day it was opened. Removed with the story.
create table public.story_opens (
  counselor_id uuid not null references public.profiles(id) on delete cascade,
  workspace_id uuid not null references public.story_profiles(workspace_id) on delete cascade,
  day          date not null default current_date,
  primary key (counselor_id, workspace_id, day)
);
create index story_opens_workspace_idx on public.story_opens (workspace_id);

-- "Was this useful?": one answer per consultant and story (a new answer replaces it). Removed with the story.
create table public.story_feedback (
  counselor_id uuid not null references public.profiles(id) on delete cascade,
  workspace_id uuid not null references public.story_profiles(workspace_id) on delete cascade,
  useful       boolean not null,
  note         text not null default '' check (char_length(note) <= 600),
  created_at   timestamptz not null default now(),
  primary key (counselor_id, workspace_id)
);
create index story_feedback_workspace_idx on public.story_feedback (workspace_id);

alter table public.story_profiles   enable row level security;
alter table public.story_access     enable row level security;
alter table public.story_agreements enable row level security;
alter table public.story_opens      enable row level security;
alter table public.story_feedback   enable row level security;

revoke all on public.story_profiles, public.story_access, public.story_agreements, public.story_opens, public.story_feedback
  from anon, authenticated;

-- The restrictive approval gate every public table carries (scripts/migrations/problems.sql). Only the service role
-- reaches these tables, so it changes nothing today; it keeps a future grant from leaking to pending or parent logins.
select private.attach_approval_gate('public.story_profiles');
select private.attach_approval_gate('public.story_access');
select private.attach_approval_gate('public.story_agreements');
select private.attach_approval_gate('public.story_opens');
select private.attach_approval_gate('public.story_feedback');
