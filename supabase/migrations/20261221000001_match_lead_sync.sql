-- Meridies Match lead sync: a consultant's active Connects on Match appear as
-- cards in their Contact Pipeline.
--
-- Match (a separate product with its own database) pushes; this database never
-- reads Match. Everything here is service role only: the routes in
-- routes/matchSync.ts authenticate Match with a shared secret, and the one
-- user-facing step (starting a link) goes through the route's own guard.
--
-- Link: a counselor asks for a one-time code in Workspace, types it into Match,
-- and Match redeems it with its own consultant id. Only a SHA-256 of the code
-- is stored, and it expires in 15 minutes.
--
-- Lead: one `pipeline_contacts` card per (Match student, Match consultant),
-- in a "Match leads" stage of the counselor's workspace. `match_leads` is the
-- map, so a card the counselor deleted is not recreated by the next push.

create table if not exists public.match_links (
  profile_id           uuid primary key references public.profiles(id) on delete cascade,
  code_hash            text,
  code_expires_at      timestamptz,
  match_consultant_id  uuid unique,
  linked_at            timestamptz,
  created_at           timestamptz not null default now()
);

create table if not exists public.match_leads (
  match_student_id     uuid not null,
  match_consultant_id  uuid not null,
  contact_id           uuid,  -- no foreign key: the Axis trash test forbids set-null children of pipeline_contacts
  created_at           timestamptz not null default now(),
  primary key (match_student_id, match_consultant_id)
);

alter table public.match_links enable row level security;
alter table public.match_leads enable row level security;
-- No policies: only the service role reads or writes either table.

select private.attach_approval_gate('public.match_links');
select private.attach_approval_gate('public.match_leads');

-- Start a link: remember the hash of a fresh code for this counselor.
create or replace function public.match_link_start(p_profile uuid, p_code_hash text)
returns void
language plpgsql
security definer
set search_path to 'public', 'private'
as $$
begin
  if not private.is_counselor(p_profile) then
    raise exception 'Only counselors can link Meridies Match' using errcode = '42501';
  end if;
  insert into public.match_links (profile_id, code_hash, code_expires_at)
  values (p_profile, p_code_hash, now() + interval '15 minutes')
  on conflict (profile_id) do update
    set code_hash = excluded.code_hash, code_expires_at = excluded.code_expires_at;
end;
$$;

-- Finish a link: the code is single use. Returns the Workspace profile id.
create or replace function public.match_link_redeem(p_code_hash text, p_match_consultant uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'private'
as $$
declare
  v_profile uuid;
begin
  update public.match_links
     set match_consultant_id = p_match_consultant,
         linked_at = now(),
         code_hash = null,
         code_expires_at = null
   where code_hash = p_code_hash and code_expires_at > now()
  returning profile_id into v_profile;
  if v_profile is null then
    raise exception 'That code is wrong or has expired' using errcode = 'P0002';
  end if;
  return v_profile;
exception when unique_violation then
  raise exception 'That Match account is already linked to another Workspace account' using errcode = 'P0001';
end;
$$;

-- Unlink from the Match side (or when the counselor asks): leads stay as cards.
create or replace function public.match_unlink(p_match_consultant uuid)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.match_links
     set match_consultant_id = null, linked_at = null
   where match_consultant_id = p_match_consultant;
$$;

-- Create or refresh the lead for one Connect. Returns the contact id, or null
-- when the counselor already deleted the card (their choice stands).
create or replace function public.match_upsert_lead(
  p_match_consultant uuid,
  p_match_student    uuid,
  p_name             text,
  p_grad_year        integer,
  p_parent_email     text,
  p_next_step        text,
  p_gpa_unweighted   text,
  p_gpa_weighted     text
)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'private'
as $$
declare
  v_profile  uuid;
  v_firm     uuid;
  v_stage    uuid;
  v_map      public.match_leads;
  v_contact  uuid;
  v_info     jsonb := '{}'::jsonb;
begin
  select profile_id into v_profile from public.match_links where match_consultant_id = p_match_consultant;
  if v_profile is null then
    raise exception 'This Match account is not linked to Workspace' using errcode = 'P0002';
  end if;

  select * into v_map from public.match_leads
   where match_student_id = p_match_student and match_consultant_id = p_match_consultant;

  if found then
    if not exists (select 1 from public.pipeline_contacts where id = v_map.contact_id) then return null; end if;
    update public.pipeline_contacts
       set parent_email = lower(left(coalesce(p_parent_email, ''), 320)),
           next_step    = left(coalesce(p_next_step, ''), 300),
           info         = info || jsonb_strip_nulls(jsonb_build_object(
                            'gpaUnweighted', nullif(p_gpa_unweighted, ''),
                            'gpaWeighted',   nullif(p_gpa_weighted, '')))
     where id = v_map.contact_id;
    return v_map.contact_id;
  end if;

  v_firm := private.crm_workspace_firm(v_profile);
  perform pg_advisory_xact_lock(hashtext('pipeline-stages:' || coalesce(v_firm, v_profile)::text));

  -- The default stages are seeded the first time a pipeline opens. If the
  -- counselor has not opened theirs yet, seed them here too, so adding
  -- "Match leads" does not stop the defaults from appearing later.
  if not exists (
    select 1 from public.pipeline_stages s
    where (v_firm is not null and s.firm_id = v_firm)
       or (v_firm is null and s.firm_id is null and s.counselor_id = v_profile)
  ) then
    insert into public.pipeline_stages (firm_id, counselor_id, name, position, lifecycle_group)
    select v_firm, v_profile, d.name, d.position, d.grp
    from (values
      ('Inquiry received', 0, 'prospect'), ('Consultant assigned', 1, 'prospect'),
      ('Consult scheduled', 2, 'lead'), ('Follow-up', 3, 'lead'), ('Booked', 4, 'lead'),
      ('Contract signed', 5, 'client'), ('Payment confirmed', 6, 'client'),
      ('Officially onboarded', 7, 'client'), ('Active student', 8, 'current')
    ) as d(name, position, grp);
  end if;

  select s.id into v_stage from public.pipeline_stages s
   where s.name = 'Match leads'
     and ((v_firm is not null and s.firm_id = v_firm)
          or (v_firm is null and s.firm_id is null and s.counselor_id = v_profile))
   limit 1;

  if v_stage is null then
    insert into public.pipeline_stages (firm_id, counselor_id, name, position, lifecycle_group)
    select v_firm, v_profile, 'Match leads', coalesce(max(s.position), -1) + 1, 'prospect'
      from public.pipeline_stages s
     where (v_firm is not null and s.firm_id = v_firm)
        or (v_firm is null and s.firm_id is null and s.counselor_id = v_profile)
    returning id into v_stage;
  end if;

  v_info := jsonb_strip_nulls(jsonb_build_object(
    'gpaUnweighted', nullif(p_gpa_unweighted, ''),
    'gpaWeighted',   nullif(p_gpa_weighted, '')));

  insert into public.pipeline_contacts
    (firm_id, counselor_id, stage_id, position, student_name, grad_year, parent_email, next_step, info)
  values
    (v_firm, v_profile, v_stage,
     (select coalesce(max(c.position), -1) + 1 from public.pipeline_contacts c where c.stage_id = v_stage),
     left(coalesce(p_name, ''), 200), p_grad_year, lower(left(coalesce(p_parent_email, ''), 320)),
     left(coalesce(p_next_step, ''), 300), v_info)
  returning id into v_contact;

  insert into public.match_leads (match_student_id, match_consultant_id, contact_id)
  values (p_match_student, p_match_consultant, v_contact);
  return v_contact;
end;
$$;

-- A Connect ended, or a student deleted their card.
--   connection_ended: the parent's address goes (Match takes the counselor's
--                     access back), the card stays with a note.
--   card_deleted:     the card is deleted. A null consultant means every
--                     counselor who had a lead for that student.
create or replace function public.match_remove_lead(p_match_student uuid, p_match_consultant uuid, p_reason text)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  n integer := 0;
begin
  if p_reason = 'card_deleted' then
    delete from public.pipeline_contacts c using public.match_leads l
     where l.contact_id = c.id and l.match_student_id = p_match_student
       and (p_match_consultant is null or l.match_consultant_id = p_match_consultant);
    get diagnostics n = row_count;
    delete from public.match_leads
     where match_student_id = p_match_student
       and (p_match_consultant is null or match_consultant_id = p_match_consultant);
  elsif p_reason = 'connection_ended' and p_match_consultant is not null then
    update public.pipeline_contacts c
       set parent_email = '', next_step = 'Connection ended on Match'
      from public.match_leads l
     where l.contact_id = c.id and l.match_student_id = p_match_student
       and l.match_consultant_id = p_match_consultant;
    get diagnostics n = row_count;
  else
    raise exception 'Unknown reason' using errcode = '22023';
  end if;
  return n;
end;
$$;

revoke all on function public.match_link_start(uuid, text) from public, anon, authenticated;
revoke all on function public.match_link_redeem(text, uuid) from public, anon, authenticated;
revoke all on function public.match_unlink(uuid) from public, anon, authenticated;
revoke all on function public.match_upsert_lead(uuid, uuid, text, integer, text, text, text, text) from public, anon, authenticated;
revoke all on function public.match_remove_lead(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.match_link_start(uuid, text) to service_role;
grant execute on function public.match_link_redeem(text, uuid) to service_role;
grant execute on function public.match_unlink(uuid) to service_role;
grant execute on function public.match_upsert_lead(uuid, uuid, text, integer, text, text, text, text) to service_role;
grant execute on function public.match_remove_lead(uuid, uuid, text) to service_role;
