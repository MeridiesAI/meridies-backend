-- List builder v2, phase 1: a practice's own notes on a college (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
-- "Changes after review", must-fix 1).
--
--   college_counselor_notes  a short note (1-500 characters) and ONE tag a practice keeps about a college, optionally with
--                            a 0-1 value for one attribute (feature_key + value, both or neither) that the list builder
--                            uses for that practice only, between official data and licensed data
--                            (src/lib/featurePrecedence.ts). One note per practice, college and tag.
--
-- Who reads and writes: the practice only, exactly like college_accessibility_overrides (20261127000003). A firm's
-- practice carries firm_id; a solo Consultant's carries only their own id; scope_id = coalesce(firm_id, counselor_id).
-- An approved counselor of the practice reads, writes and deletes (private.crm_can_access); an insert must name the
-- caller's own current workspace (private.crm_is_own_workspace). Nobody else: no student, parent, collaborator from
-- another practice, or pending counselor (approval gate). A solo Consultant who later joins a firm keeps their old
-- notes under their own id; the firm doesn't see them. Notes are about colleges, not students: they are in no student's
-- data export and not on the AI allowlist (lib/context/ai-allowlist.ts).
--
-- Deploy order: either. Nothing reads this table until phase 2 (scoring, read on the caller's own client, so RLS scopes
-- it to the practice) and phase 3 (routes). Additive only; not in REQUIRED_SCHEMA.

create table if not exists public.college_counselor_notes (
  id           uuid primary key default gen_random_uuid(),
  firm_id      uuid references public.firms(id) on delete cascade,
  counselor_id uuid not null references public.profiles(id) on delete cascade,
  scope_id     uuid generated always as (coalesce(firm_id, counselor_id)) stored,
  college_id   uuid not null references public.colleges(id) on delete cascade,
  tag          text not null check (tag in ('strong_program', 'weak_program', 'great_aid', 'poor_aid', 'good_support',
                                            'culture_fit', 'culture_mismatch', 'other')),
  note         text not null check (length(btrim(note)) between 1 and 500),
  feature_key  text check (feature_key is null or feature_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  value        numeric check (value is null or (value >= 0 and value <= 1)),
  updated_by   uuid references public.profiles(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint college_counselor_notes_value_pair check ((feature_key is null) = (value is null)),
  constraint college_counselor_notes_scope_college_tag_key unique (scope_id, college_id, tag)
);

create index if not exists college_counselor_notes_college_idx on public.college_counselor_notes (college_id);

-- Who last wrote it is the writer's own id, never a client value (shared with 20261222000003).
create or replace function private.stamp_updated_by()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if (select auth.uid()) is not null then
    new.updated_by := (select auth.uid());
  end if;
  return new;
end;
$$;
revoke all on function private.stamp_updated_by() from public;

drop trigger if exists college_counselor_notes_stamp_updated_by on public.college_counselor_notes;
create trigger college_counselor_notes_stamp_updated_by before insert or update on public.college_counselor_notes
  for each row execute function private.stamp_updated_by();

drop trigger if exists college_counselor_notes_set_updated_at on public.college_counselor_notes;
create trigger college_counselor_notes_set_updated_at before update on public.college_counselor_notes
  for each row execute function public.set_updated_at();

alter table public.college_counselor_notes enable row level security;
revoke all on public.college_counselor_notes from public, anon, authenticated;
grant select, delete on public.college_counselor_notes to authenticated;
grant insert (firm_id, counselor_id, college_id, tag, note, feature_key, value) on public.college_counselor_notes to authenticated;
grant update (tag, note, feature_key, value) on public.college_counselor_notes to authenticated;
grant all on public.college_counselor_notes to service_role;

drop policy if exists college_counselor_notes_select on public.college_counselor_notes;
create policy college_counselor_notes_select on public.college_counselor_notes
  for select to authenticated
  using (private.crm_can_access(firm_id, counselor_id, (select auth.uid())));

drop policy if exists college_counselor_notes_insert on public.college_counselor_notes;
create policy college_counselor_notes_insert on public.college_counselor_notes
  for insert to authenticated
  with check (private.crm_is_own_workspace(firm_id, counselor_id, (select auth.uid())));

drop policy if exists college_counselor_notes_update on public.college_counselor_notes;
create policy college_counselor_notes_update on public.college_counselor_notes
  for update to authenticated
  using (private.crm_can_access(firm_id, counselor_id, (select auth.uid())))
  with check (private.crm_can_access(firm_id, counselor_id, (select auth.uid())));

drop policy if exists college_counselor_notes_delete on public.college_counselor_notes;
create policy college_counselor_notes_delete on public.college_counselor_notes
  for delete to authenticated
  using (private.crm_can_access(firm_id, counselor_id, (select auth.uid())));

select private.attach_approval_gate('public.college_counselor_notes');
