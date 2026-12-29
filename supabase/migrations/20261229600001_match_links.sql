-- Match student link: a student and their consultant agree to let Meridies Match and this workspace talk about that
-- student. (Not `match_links`, which is the older consultant-level link by one-time code, 20261221000001.)
--
--   * `match_student_links`  one link per (student, consultant): who proposed it, when each side confirmed, whether it is
--     pending, active or ended (and by whom). `match_student_ref` is the student's id on Meridies Match, taken
--     from the Connect that brought them here (`match_leads`, never from the client); `match_consented_at` is when
--     the Match side (the student, or their parent while they are a minor) said yes. Until BOTH are set nothing
--     may flow, even on an `active` link.
--   * `match_student_snapshots`  what Match last sent about a linked student, kept as a suggestion for a person to
--     review. Nothing here is written into the student's record by the sync.
--
-- A link is active only when BOTH sides confirmed (CHECK). Either side can end it; an ended link is final (a new
-- proposal is a new row). One open (pending or active) link per student and consultant.
-- Read rule (RLS): the student reads their own links; the student's ASSIGNED counselor reads theirs
-- (`private.forum_is_assigned_counselor`: the viewer is `profiles.counselor_id` and an approved counselor, never a
-- collaborator). Clients write NOTHING: every write is the API's, with the service role, after the caller's own
-- RLS read showed they may make it. `match_student_ref` is service-role only (no client grant).
--
-- Deploy order: either. Without this file every /match-link route answers 503 `match_link_unavailable`, and the
-- feature is off anyway unless MATCH_LINK_ENABLED=true. Additive only. Not in REQUIRED_SCHEMA. Re-runnable.

create table if not exists public.match_student_links (
  id                      uuid primary key default gen_random_uuid(),
  student_id              uuid not null references public.profiles(id) on delete cascade,
  counselor_id            uuid not null references public.profiles(id) on delete cascade,
  proposed_by             text not null check (proposed_by in ('student', 'counselor')),
  status                  text not null default 'pending' check (status in ('pending', 'active', 'ended')),
  student_confirmed_at    timestamptz,
  counselor_confirmed_at  timestamptz,
  ended_at                timestamptz,
  ended_by                text check (ended_by is null or ended_by in ('student', 'counselor')),
  match_student_ref       text check (match_student_ref is null or char_length(match_student_ref) between 1 and 100),
  match_consented_at      timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint match_student_links_active_needs_both check (
    status <> 'active' or (student_confirmed_at is not null and counselor_confirmed_at is not null)
  ),
  constraint match_student_links_ended_has_who check (
    (status = 'ended') = (ended_at is not null and ended_by is not null)
  ),
  constraint match_student_links_proposer_confirmed check (
    (proposed_by = 'student' and student_confirmed_at is not null)
    or (proposed_by = 'counselor' and counselor_confirmed_at is not null)
  )
);

create unique index if not exists match_student_links_one_open_idx
  on public.match_student_links (student_id, counselor_id) where status <> 'ended';
create index if not exists match_student_links_counselor_idx on public.match_student_links (counselor_id, status);

drop trigger if exists match_student_links_set_updated_at on public.match_student_links;
create trigger match_student_links_set_updated_at before update on public.match_student_links
  for each row execute function public.set_updated_at();

alter table public.match_student_links enable row level security;

drop policy if exists match_student_links_select_student on public.match_student_links;
create policy match_student_links_select_student on public.match_student_links
  for select to authenticated using (student_id = (select auth.uid()));

drop policy if exists match_student_links_select_counselor on public.match_student_links;
create policy match_student_links_select_counselor on public.match_student_links
  for select to authenticated using (
    counselor_id = (select auth.uid()) and private.forum_is_assigned_counselor(student_id, (select auth.uid()))
  );

-- Revoking at table level also drops any column grant, so a re-run starts clean. `match_student_ref` is not listed.
revoke all on public.match_student_links from public, anon, authenticated;
grant select (id, student_id, counselor_id, proposed_by, status, student_confirmed_at, counselor_confirmed_at,
              ended_at, ended_by, created_at, updated_at)
  on public.match_student_links to authenticated;

select private.attach_approval_gate('public.match_student_links');

-- ---------------------------------------------------------------------------
-- What Match sent about a linked student: a suggestion, never written into the record by the sync
-- ---------------------------------------------------------------------------

create table if not exists public.match_student_snapshots (
  link_id     uuid primary key references public.match_student_links(id) on delete cascade,
  payload     jsonb not null check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 8000),
  received_at timestamptz not null default now()
);

alter table public.match_student_snapshots enable row level security;

-- Read: the student's assigned counselor and the student, through the link they can already read.
drop policy if exists match_student_snapshots_select on public.match_student_snapshots;
create policy match_student_snapshots_select on public.match_student_snapshots
  for select to authenticated using (
    exists (select 1 from public.match_student_links l where l.id = link_id and l.status = 'active')
  );

revoke all on public.match_student_snapshots from public, anon, authenticated;
grant select (link_id, payload, received_at) on public.match_student_snapshots to authenticated;

select private.attach_approval_gate('public.match_student_snapshots');
