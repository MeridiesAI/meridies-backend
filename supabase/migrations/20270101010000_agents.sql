-- Agents: the nightly Follow-up agent (AGENTS.md, "Agents"; rules in src/lib/agents/).
--
-- The agent writes drafts at night. A Consultant reads each one and presses send; nothing here sends. Four generic
-- tables (a later agent is a new `kind`, not a new table):
--   agent_access    which Consultants may use agents at all (the Meridies team's list; no client grants)
--   agent_settings  a Consultant's own on/off per agent
--   agent_runs      one row per Consultant, agent and night: when, how it ended, what the AI cost
--   agent_drafts    one row per message waiting for a Consultant, and what became of it
--
-- Clients only ever read: their own settings and runs, and drafts about students who are theirs right now. Every write
-- is the API's service role. Nothing changes for anyone until AGENTS_ENABLED=true and a Consultant is on agent_access.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.agent_access (
  counselor_id uuid primary key references public.profiles(id) on delete cascade,
  enabled      boolean not null default false,
  changed_by   text not null check (char_length(changed_by) between 3 and 320),
  changed_at   timestamptz not null default now()
);

create table public.agent_settings (
  counselor_id uuid not null references public.profiles(id) on delete cascade,
  kind         text not null check (kind ~ '^[a-z][a-z_]{1,39}$'),
  enabled      boolean not null default false,
  updated_at   timestamptz not null default now(),
  primary key (counselor_id, kind)
);

create table public.agent_runs (
  id            uuid primary key default gen_random_uuid(),
  counselor_id  uuid not null references public.profiles(id) on delete cascade,
  kind          text not null check (kind ~ '^[a-z][a-z_]{1,39}$'),
  -- The night this run is for, in the Consultant's own time zone. One run a night, whatever calls it.
  night         date not null,
  status        text not null default 'running' check (status in ('running', 'done', 'partial', 'failed')),
  message       text check (char_length(message) <= 500),
  attempts      integer not null default 1,
  students      integer not null default 0,
  drafts        integer not null default 0,
  ai_calls      integer not null default 0,
  input_tokens  integer not null default 0,
  output_tokens integer not null default 0,
  ai_cost_usd   numeric(12, 6) not null default 0,
  started_at    timestamptz not null default now(),
  -- Moved on as the run works, so a run that died can be told from a slow one.
  beat_at       timestamptz not null default now(),
  finished_at   timestamptz,
  unique (counselor_id, kind, night)
);
create index agent_runs_latest_idx on public.agent_runs (counselor_id, kind, started_at desc);

create table public.agent_drafts (
  id            uuid primary key default gen_random_uuid(),
  run_id        uuid references public.agent_runs(id) on delete set null,
  counselor_id  uuid not null references public.profiles(id) on delete cascade,
  student_id    uuid not null references public.profiles(id) on delete cascade,
  kind          text not null check (kind ~ '^[a-z][a-z_]{1,39}$'),
  audience      text not null check (audience in ('student', 'parents')),
  -- What it is about, as facts (key, kind, label, date), checked again before it is sent.
  issues        jsonb not null default '[]'::jsonb check (jsonb_typeof(issues) = 'array'),
  recipients    jsonb not null default '[]'::jsonb check (jsonb_typeof(recipients) = 'array'),
  subject       text not null default '' check (char_length(subject) <= 200),
  body          text not null default '' check (char_length(body) <= 5000),
  written_by    text not null default 'standard' check (written_by in ('ai', 'standard')),
  edited_at     timestamptz,
  -- Words for something that is no longer true and that the edited text may still say.
  stale_terms   jsonb not null default '[]'::jsonb check (jsonb_typeof(stale_terms) = 'array'),
  status        text not null default 'waiting' check (status in ('waiting', 'approved', 'dismissed', 'resolved', 'withdrawn')),
  message_id    uuid references public.student_messages(id) on delete set null,
  decided_by    uuid references public.profiles(id) on delete set null,
  decided_at    timestamptz,
  model         text check (char_length(model) <= 100),
  input_tokens  integer not null default 0,
  output_tokens integer not null default 0,
  ai_cost_usd   numeric(12, 6) not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint agent_drafts_waiting_has_text check (status <> 'waiting' or (char_length(btrim(subject)) > 0 and char_length(btrim(body)) > 0))
);
-- Two runs at the same moment can never leave two waiting drafts for the same person.
create unique index agent_drafts_one_waiting on public.agent_drafts (student_id, kind, audience) where status = 'waiting';
create index agent_drafts_counselor_idx on public.agent_drafts (counselor_id, kind, status, created_at);
create index agent_drafts_student_idx on public.agent_drafts (student_id, decided_at);
create index agent_drafts_run_idx on public.agent_drafts (run_id);
create unique index agent_drafts_message_idx on public.agent_drafts (message_id) where message_id is not null;

create trigger agent_drafts_set_updated_at before update on public.agent_drafts
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Who may read
-- ---------------------------------------------------------------------------

-- The student is on this Consultant's own active roster now. Narrower than is_counselor_of: a collaborator is not it.
create function private.is_active_student_of(student uuid, viewer uuid)
returns boolean
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  return private.is_counselor(is_active_student_of.viewer) and exists (
    select 1 from public.profiles p
    where p.id = is_active_student_of.student
      and p.counselor_id = is_active_student_of.viewer
      and p.role = 'student'
      and p.archived_at is null
  );
end;
$$;
revoke all on function private.is_active_student_of(uuid, uuid) from public;
grant execute on function private.is_active_student_of(uuid, uuid) to authenticated, service_role;

alter table public.agent_access   enable row level security;
alter table public.agent_settings enable row level security;
alter table public.agent_runs     enable row level security;
alter table public.agent_drafts   enable row level security;

revoke all on public.agent_access, public.agent_settings, public.agent_runs, public.agent_drafts from anon, authenticated;
grant all on public.agent_access, public.agent_settings, public.agent_runs, public.agent_drafts to service_role;

grant select on public.agent_settings to authenticated;
grant select (id, counselor_id, kind, night, status, message, students, drafts, started_at, beat_at, finished_at)
  on public.agent_runs to authenticated;
grant select (id, run_id, counselor_id, student_id, kind, audience, issues, recipients, subject, body, written_by,
              edited_at, status, message_id, decided_by, decided_at, created_at, updated_at)
  on public.agent_drafts to authenticated;

create policy agent_settings_read_own on public.agent_settings for select to authenticated
  using (counselor_id = (select auth.uid()));
create policy agent_runs_read_own on public.agent_runs for select to authenticated
  using (counselor_id = (select auth.uid()));
create policy agent_drafts_read_own on public.agent_drafts for select to authenticated
  using (counselor_id = (select auth.uid()) and private.is_active_student_of(student_id, (select auth.uid())));

select private.attach_approval_gate('public.agent_access');
select private.attach_approval_gate('public.agent_settings');
select private.attach_approval_gate('public.agent_runs');
select private.attach_approval_gate('public.agent_drafts');

-- ---------------------------------------------------------------------------
-- A draft only ever belongs to the student's Consultant now
-- ---------------------------------------------------------------------------

-- Locks the student's row, so a transfer at the same moment waits and then withdraws the new draft too.
create function private.agent_drafts_guard_insert()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform 1 from public.profiles p
   where p.id = new.student_id and p.counselor_id = new.counselor_id and p.role = 'student' and p.archived_at is null
   for share;
  if not found then
    raise exception 'That student is not on this Consultant''s roster' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger agent_drafts_guard_insert before insert on public.agent_drafts
  for each row execute function private.agent_drafts_guard_insert();

-- The student changed Consultant, was archived or left: what was waiting is taken back and its text goes.
create function private.agent_drafts_withdraw_on_move()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  update public.agent_drafts
     set status = 'withdrawn', subject = '', body = '', recipients = '[]'::jsonb, issues = '[]'::jsonb,
         stale_terms = '[]'::jsonb, decided_at = now()
   where student_id = new.id and status = 'waiting';
  return new;
end;
$$;
create trigger profiles_withdraw_agent_drafts after update of counselor_id, archived_at, role on public.profiles
  for each row
  when (old.counselor_id is distinct from new.counselor_id or old.archived_at is distinct from new.archived_at or old.role is distinct from new.role)
  execute function private.agent_drafts_withdraw_on_move();

-- ---------------------------------------------------------------------------
-- The two writes that must be one step (service role only)
-- ---------------------------------------------------------------------------

-- Stores a new waiting draft, in place of p_replace when given. Null when it lost: another run's draft is already
-- waiting, or the one to replace was edited, approved or dismissed meanwhile.
create function public.agent_draft_put(p_draft jsonb, p_replace uuid default null)
returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_id uuid;
begin
  if p_replace is not null then
    update public.agent_drafts
       set status = 'withdrawn', subject = '', body = '', recipients = '[]'::jsonb, decided_at = now()
     where id = p_replace and status = 'waiting' and edited_at is null
       and student_id = (p_draft->>'student_id')::uuid and kind = p_draft->>'kind' and audience = p_draft->>'audience';
    if not found then
      return null;
    end if;
  end if;
  insert into public.agent_drafts
    (run_id, counselor_id, student_id, kind, audience, issues, recipients, subject, body, written_by, model, input_tokens, output_tokens, ai_cost_usd)
  values
    ((p_draft->>'run_id')::uuid, (p_draft->>'counselor_id')::uuid, (p_draft->>'student_id')::uuid, p_draft->>'kind', p_draft->>'audience',
     p_draft->'issues', p_draft->'recipients', p_draft->>'subject', p_draft->>'body', p_draft->>'written_by', p_draft->>'model',
     coalesce((p_draft->>'input_tokens')::integer, 0), coalesce((p_draft->>'output_tokens')::integer, 0), coalesce((p_draft->>'ai_cost_usd')::numeric, 0))
  on conflict (student_id, kind, audience) where status = 'waiting' do nothing
  returning id into v_id;
  return v_id;
end;
$$;

-- A Consultant's approval, as one step: the draft stops waiting and its message is written down to go out
-- (`scheduled`; the ordinary dispatch claims and sends it). Whatever presses twice, only the first gets a message.
-- result: approved | already | changed | closed | not_allowed
create function public.agent_draft_approve(
  p_draft uuid, p_actor uuid, p_updated_at timestamptz, p_recipients jsonb, p_scheduled_for timestamptz, p_hold text default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_student uuid;
  d         public.agent_drafts%rowtype;
  v_message uuid;
begin
  select student_id into v_student from public.agent_drafts where id = p_draft and counselor_id = p_actor;
  if v_student is null then
    return jsonb_build_object('result', 'closed');
  end if;
  -- The student first, then the draft: the order a transfer takes them in, so the two can't deadlock.
  perform 1 from public.profiles p
   where p.id = v_student and p.counselor_id = p_actor and p.role = 'student' and p.archived_at is null
   for share;
  if not found then
    return jsonb_build_object('result', 'not_allowed');
  end if;
  select * into d from public.agent_drafts where id = p_draft for update;
  if d.status = 'approved' then
    return jsonb_build_object('result', 'already', 'message_id', d.message_id);
  end if;
  if d.status is distinct from 'waiting' then
    return jsonb_build_object('result', 'closed');
  end if;
  if d.updated_at is distinct from p_updated_at then
    return jsonb_build_object('result', 'changed');
  end if;
  if not private.is_counselor(p_actor)
     or not exists (select 1 from public.profiles where id = p_actor and counselor_approved_at is not null)
     or not exists (select 1 from public.agent_access where counselor_id = p_actor and enabled)
     or not exists (select 1 from public.agent_settings where counselor_id = p_actor and kind = d.kind and enabled) then
    return jsonb_build_object('result', 'not_allowed');
  end if;

  insert into public.student_messages
    (student_id, counselor_id, audience, channel, kind, recipients, subject, body, status, scheduled_for, hold_reason, ai_drafted)
  values
    (d.student_id, p_actor, case d.audience when 'parents' then 'parent' else 'student' end, 'email',
     case d.audience when 'parents' then 'alert' else 'message' end, p_recipients, d.subject, d.body, 'scheduled', p_scheduled_for, p_hold, true)
  returning id into v_message;
  update public.agent_drafts
     set status = 'approved', message_id = v_message, decided_by = p_actor, decided_at = now(), recipients = p_recipients
   where id = p_draft;
  return jsonb_build_object('result', 'approved', 'message_id', v_message);
end;
$$;

revoke all on function public.agent_draft_put(jsonb, uuid) from public, anon, authenticated;
revoke all on function public.agent_draft_approve(uuid, uuid, timestamptz, jsonb, timestamptz, text) from public, anon, authenticated;
grant execute on function public.agent_draft_put(jsonb, uuid) to service_role;
grant execute on function public.agent_draft_approve(uuid, uuid, timestamptz, jsonb, timestamptz, text) to service_role;

-- ---------------------------------------------------------------------------
-- The AI budget and the AI record
-- ---------------------------------------------------------------------------

-- An agent's own line in the AI budget: `user:<Consultant>:agent`, beside the Consultant's own `user:<Consultant>`.
alter table private.ai_budget drop constraint if exists ai_budget_subject_check;
alter table private.ai_budget add constraint ai_budget_subject_check
  check (subject ~ '^(user:[0-9a-f-]{36}(:agent)?|company|system:[a-z-]+)$');

-- The nightly agents count against `user:<id>:agent`, apart from the Consultant's own daily allowance. Deleting the
-- account forgets both.
create or replace function public.ai_budget_forget(p_user uuid)
returns void
language sql
security definer
set search_path to ''
as $$
  delete from private.ai_budget where subject in ('user:' || p_user::text, 'user:' || p_user::text || ':agent');
$$;

-- ai_runs.module: 'agent-follow-up', added without dropping another label.
do $$
declare
  v_def    text;
  v_values text[];
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.ai_runs'::regclass and c.conname = 'ai_runs_module_check';

  select coalesce(array_agg(distinct btrim(v)), '{}') into v_values
  from regexp_matches(coalesce(v_def, ''), '''([^'']+)''', 'g') as m,
       lateral unnest(
         case when left(m[1], 1) = '{' then string_to_array(btrim(m[1], '{}'), ',') else array[m[1]] end
       ) as v;

  if not ('agent-follow-up' = any(v_values)) then
    v_values := array_append(v_values, 'agent-follow-up'::text);
    alter table public.ai_runs drop constraint if exists ai_runs_module_check;
    execute format('alter table public.ai_runs add constraint ai_runs_module_check check (module = any (%L::text[]))', v_values);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- The heartbeat
-- ---------------------------------------------------------------------------

-- job_heartbeats.job: 'agent-follow-up' becomes an allowed name. No row is added: one is part of switching the agent on
-- (AGENTS.md, "Agents"), because a job with a row that isn't running is reported as overdue.
do $$
declare
  v_def    text;
  v_values text[];
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.job_heartbeats'::regclass and c.conname = 'job_heartbeats_job_check';

  select coalesce(array_agg(distinct btrim(v)), '{}') into v_values
  from regexp_matches(coalesce(v_def, ''), '''([^'']+)''', 'g') as m,
       lateral unnest(
         case when left(m[1], 1) = '{' then string_to_array(btrim(m[1], '{}'), ',') else array[m[1]] end
       ) as v;

  if not ('agent-follow-up' = any(v_values)) then
    v_values := array_append(v_values, 'agent-follow-up'::text);
    alter table public.job_heartbeats drop constraint if exists job_heartbeats_job_check;
    execute format('alter table public.job_heartbeats add constraint job_heartbeats_job_check check (job = any (%L::text[]))', v_values);
  end if;
end;
$$;
