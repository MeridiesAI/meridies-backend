-- Invitations: a student's staged files and pre-filled details go only to the invited address's own account
-- (bug sweep 2026-11-28, finding A2).
--
-- What was wrong: an invitation link is a bearer link by design (anyone holding it can join the counselor), and
-- `accept_invitation` never compares the accepting account's email with `invitations.email`. Since 20261124000008
-- and 20261127000001 an invitation also carries what the counselor staged for the student before they joined: their
-- files (transcripts, financial, IEP/504) and the info card's details (GPA, scores, birthday, parent contact, the
-- private note). The two accept triggers filed all of it into whichever account accepted. A link that reached
-- someone else (a shared family inbox, a forwarded email, a classmate) handed that person the invited student's files
-- and details in their own record, through POST /invites/accept or straight through `rpc/accept_invitation` with
-- their own login and the public anon key.
--
-- After this file:
--   1. `invitations.staged_held_at` (new, nullable). A BEFORE INSERT OR UPDATE trigger,
--      private.invitations_hold_staged, is the only thing that sets it: a client never can (no column grant, and the
--      trigger overwrites whatever a write carries). When an invitation turns accepted it checks the accepting
--      account: confirmed sign-in email (auth.users.email with email_confirmed_at set) equal to the invited address,
--      ignoring case and spaces (the rule GET/POST /me/invitations already use). Match: nothing is held. No match and
--      something is staged (an `invitation_documents` row or a non-empty `info`): staged_held_at = now(). The
--      student still joins (the link stays a bearer link, AGENTS.md); only the staged files and details wait.
--   2. The accept triggers private.invitation_documents_on_accepted and private.invitation_info_on_accepted file on
--      accept only when nothing is held. Held files stay in `invitation_documents` (counselor-only RLS) and held
--      details stay in `invitations.info` (a student can't read it), so the account that joined sees neither.
--   3. The counselor releases them by confirming the student (PATCH /invites/:id { confirmed: true }, the New student
--      card's Confirm, which shows the name the student signed up with): confirmed_at null -> set clears
--      staged_held_at, but only while the accepting account is still the counselor's own student, and the two accept
--      triggers then file exactly as they would have at accept. A held invitation that is dismissed or never confirmed
--      keeps its files staged (Storage untouched), like a revoked one.
--
-- Redefines: private.invitation_documents_on_accepted() (body as 20261216000004, fix/b2-c1, plus the hold),
-- private.invitation_info_on_accepted() (body as 20261127000001, plus the hold). Adds: column
-- public.invitations.staged_held_at, private.invitation_accepted_by_invitee(uuid, text),
-- private.invitations_hold_staged() and trigger invitations_hold_staged on public.invitations. Both accept triggers
-- are dropped and re-created with the same definitions. No policy or grant change; no new table.
--
-- Must apply AFTER 20261216000004 (C1, branch fix/b2-c1): the documents trigger calls
-- private.invitation_documents_path_fileable, which that file adds. The check below refuses to run without it.
--
-- Deploy order: either; migration first recommended. Old build + this file: accepts by the invited address behave
-- as before; a different account's accept leaves the files and details staged until the counselor presses Confirm,
-- which the old build already sends. New build + no file: GET /invites/building reads `stagedHeld` false (the column
-- is missing, the read falls back quietly). Not in REQUIRED_SCHEMA (nothing a request needs). Re-runnable.

do $$
begin
  if to_regprocedure('private.invitation_documents_path_fileable(uuid,text,text)') is null then
    raise exception 'Apply 20261216000004_invitation_documents_path_guard.sql (C1) before this file';
  end if;
end $$;

alter table public.invitations add column if not exists staged_held_at timestamptz;

comment on column public.invitations.staged_held_at is
  'Set when an account other than the invited address''s accepted while files or details were staged; they wait '
  'for the counselor''s Confirm (20261216000007). Written only by private.invitations_hold_staged.';

-- ---------------------------------------------------------------------------
-- Is the accepting account the invited address's own? Confirmed sign-in email only.
-- ---------------------------------------------------------------------------

create or replace function private.invitation_accepted_by_invitee(p_student uuid, p_email text)
returns boolean
language sql
stable
security definer
set search_path to 'pg_catalog', 'pg_temp'
as $$
  select coalesce((
    select u.email_confirmed_at is not null
       and nullif(lower(btrim(u.email)), '') is not null
       and lower(btrim(u.email)) = lower(btrim(coalesce(p_email, '')))
      from auth.users u
     where u.id = p_student
  ), false);
$$;

revoke all on function private.invitation_accepted_by_invitee(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The hold. BEFORE, so the AFTER accept triggers see the decision on NEW.
-- ---------------------------------------------------------------------------

create or replace function private.invitations_hold_staged()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public', 'pg_temp'
as $$
begin
  if tg_op = 'INSERT' then
    new.staged_held_at := null;
    return new;
  end if;

  -- Only this trigger moves the column, whoever writes the row.
  new.staged_held_at := old.staged_held_at;

  if new.status = 'accepted' and new.accepted_by is not null
     and (old.status is distinct from 'accepted' or old.accepted_by is distinct from new.accepted_by) then
    if private.invitation_accepted_by_invitee(new.accepted_by, new.email) then
      new.staged_held_at := null;
    elsif coalesce(new.info, '{}'::jsonb) <> '{}'::jsonb
          or exists (select 1 from public.invitation_documents d where d.invitation_id = new.id) then
      new.staged_held_at := now();
    else
      new.staged_held_at := null;
    end if;
  elsif old.staged_held_at is not null
        and new.status = 'accepted' and new.accepted_by is not null
        and old.confirmed_at is null and new.confirmed_at is not null
        and exists (select 1 from public.profiles p
                     where p.id = new.accepted_by and p.counselor_id = new.counselor_id) then
    -- The counselor confirmed the student who joined: release.
    new.staged_held_at := null;
  end if;
  return new;
end;
$$;

revoke all on function private.invitations_hold_staged() from public, anon, authenticated;

drop trigger if exists invitations_hold_staged on public.invitations;
create trigger invitations_hold_staged
  before insert or update on public.invitations
  for each row execute function private.invitations_hold_staged();

-- ---------------------------------------------------------------------------
-- Staged files: filed on an unheld accept, or on release. Otherwise as 20261216000004.
-- ---------------------------------------------------------------------------

create or replace function private.invitation_documents_on_accepted()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_folder uuid;
begin
  if new.status = 'accepted' and new.accepted_by is not null
     and new.staged_held_at is null
     and (old.status is distinct from 'accepted' or old.accepted_by is distinct from new.accepted_by
          or old.staged_held_at is not null)
     and exists (select 1 from public.invitation_documents where invitation_id = new.id) then

    -- Idempotent; does not depend on whether profiles_student_folder has already fired.
    v_folder := private.ensure_student_folder(new.accepted_by, new.counselor_id);

    -- Files kept out of AI by default (the sort's keepOut kinds) are not queued for text extraction.
    -- Only `<counselor id>/<one of their invitations>/<file>` paths, never over another user's object (C1).
    insert into public.documents
      (owner_id, student_id, folder_id, bucket, storage_path, filename, title, mime_type, size_bytes,
       kind, source, available_to_llm, uploaded_by, extraction_requested_at)
    select d.counselor_id, new.accepted_by, v_folder, d.bucket, d.storage_path, d.filename, d.title, d.mime_type,
           d.size_bytes, d.kind, 'upload',
           d.kind not in ('financial', 'iep-504', 'counselor-only'),
           d.counselor_id,
           case when d.kind not in ('financial', 'iep-504', 'counselor-only') then now() end
      from public.invitation_documents d
     where d.invitation_id = new.id
       and private.invitation_documents_path_fileable(d.counselor_id, d.bucket, d.storage_path)
    on conflict (bucket, storage_path) do nothing;

    delete from public.invitation_documents where invitation_id = new.id;
  end if;
  return new;
end;
$$;

revoke all on function private.invitation_documents_on_accepted() from public, anon, authenticated;

drop trigger if exists invitation_documents_on_accepted on public.invitations;
create trigger invitation_documents_on_accepted
  after update on public.invitations
  for each row execute function private.invitation_documents_on_accepted();

-- ---------------------------------------------------------------------------
-- Staged details: filed on an unheld accept, or on release. Otherwise as 20261127000001.
-- ---------------------------------------------------------------------------

create or replace function private.invitation_info_on_accepted()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  i         jsonb := new.info;
  v_student uuid  := new.accepted_by;
  v_restore text;
begin
  -- Filed on an unheld accept, or when the counselor's Confirm releases a hold (20261216000007).
  if not (new.status = 'accepted' and new.accepted_by is not null
          and new.staged_held_at is null
          and (old.status is distinct from 'accepted' or old.accepted_by is distinct from new.accepted_by
               or old.staged_held_at is not null)
          and new.info <> '{}'::jsonb) then
    return new;
  end if;

  -- profiles: phone, high school (its catalog id only when the school name also came from here).
  if i ?| array['phone', 'highSchool', 'highSchoolId'] then
    begin
      update public.profiles p
         set phone          = case when nullif(btrim(p.phone), '') is null
                                   then coalesce(nullif(btrim(i->>'phone'), ''), p.phone) else p.phone end,
             high_school    = case when nullif(btrim(p.high_school), '') is null
                                   then coalesce(nullif(btrim(i->>'highSchool'), ''), p.high_school) else p.high_school end,
             high_school_id = case when p.high_school_id is null and nullif(btrim(p.high_school), '') is null
                                   then (nullif(btrim(i->>'highSchoolId'), ''))::uuid else p.high_school_id end
       where p.id = v_student;
    exception when others then
      raise warning 'invitation info: profiles not filled for invitation % (sqlstate %)', new.id, sqlstate;
    end;
  end if;

  -- student_personal_details.
  if i ?| array['email', 'address', 'gender', 'birthday', 'citizenship', 'firstGen', 'livingWithParent',
                'maritalStatus', 'collegesPlanned', 'intendedMajors'] then
    begin
      insert into public.student_personal_details as t
        (student_id, contact_email, address, gender, birthday, citizenship, first_gen, living_with_parent,
         marital_status, colleges_planned, intended_majors, updated_by)
      values (
        v_student,
        nullif(btrim(i->>'email'), ''),
        nullif(btrim(i->>'address'), ''),
        nullif(btrim(i->>'gender'), ''),
        (nullif(btrim(i->>'birthday'), ''))::date,
        nullif(btrim(i->>'citizenship'), ''),
        (i->>'firstGen')::boolean,
        (i->>'livingWithParent')::boolean,
        nullif(btrim(i->>'maritalStatus'), ''),
        (i->>'collegesPlanned')::smallint,
        case when jsonb_typeof(i->'intendedMajors') = 'array'
             then array(select btrim(x) from jsonb_array_elements_text(i->'intendedMajors') x where btrim(x) <> '')
             else '{}'::text[] end,
        new.counselor_id)
      on conflict (student_id) do update set
        contact_email      = case when nullif(btrim(t.contact_email), '') is null then coalesce(excluded.contact_email, t.contact_email) else t.contact_email end,
        address            = case when nullif(btrim(t.address), '') is null then coalesce(excluded.address, t.address) else t.address end,
        gender             = coalesce(t.gender, excluded.gender),
        birthday           = coalesce(t.birthday, excluded.birthday),
        citizenship        = coalesce(t.citizenship, excluded.citizenship),
        first_gen          = coalesce(t.first_gen, excluded.first_gen),
        living_with_parent = coalesce(t.living_with_parent, excluded.living_with_parent),
        marital_status     = coalesce(t.marital_status, excluded.marital_status),
        colleges_planned   = coalesce(t.colleges_planned, excluded.colleges_planned),
        intended_majors    = case when cardinality(t.intended_majors) = 0 then excluded.intended_majors else t.intended_majors end;
    exception when others then
      raise warning 'invitation info: student_personal_details not filled for invitation % (sqlstate %)', new.id, sqlstate;
    end;
  end if;

  -- student_academics.
  if i ?| array['gpaWeighted', 'gpaUnweighted', 'gpaScale', 'classRank', 'sat', 'act', 'rigor'] then
    begin
      insert into public.student_academics as t
        (student_id, gpa_weighted, gpa_unweighted, gpa_scale, class_rank, sat_superscore, act_composite, rigor_context)
      values (
        v_student,
        (i->>'gpaWeighted')::numeric,
        (i->>'gpaUnweighted')::numeric,
        nullif(btrim(i->>'gpaScale'), ''),
        nullif(btrim(i->>'classRank'), ''),
        (i->>'sat')::integer,
        (i->>'act')::integer,
        nullif(btrim(i->>'rigor'), ''))
      on conflict (student_id) do update set
        -- The GPA group moves together (the questionnaire sync's rule): all three only when all three are blank,
        -- so a GPA is never read on a scale that wasn't its own. The other columns fill one by one.
        gpa_weighted   = case when t.gpa_weighted is null and t.gpa_unweighted is null and nullif(btrim(t.gpa_scale), '') is null
                              then excluded.gpa_weighted else t.gpa_weighted end,
        gpa_unweighted = case when t.gpa_weighted is null and t.gpa_unweighted is null and nullif(btrim(t.gpa_scale), '') is null
                              then excluded.gpa_unweighted else t.gpa_unweighted end,
        gpa_scale      = case when t.gpa_weighted is null and t.gpa_unweighted is null and nullif(btrim(t.gpa_scale), '') is null
                              then excluded.gpa_scale else t.gpa_scale end,
        class_rank     = case when nullif(btrim(t.class_rank), '') is null then coalesce(excluded.class_rank, t.class_rank) else t.class_rank end,
        sat_superscore = coalesce(t.sat_superscore, excluded.sat_superscore),
        act_composite  = coalesce(t.act_composite, excluded.act_composite),
        rigor_context  = case when nullif(btrim(t.rigor_context), '') is null then coalesce(excluded.rigor_context, t.rigor_context) else t.rigor_context end;
    exception when others then
      raise warning 'invitation info: student_academics not filled for invitation % (sqlstate %)', new.id, sqlstate;
    end;
  end if;

  -- guardians: the primary parent, only when the student has none and there is a way to reach them.
  if (nullif(btrim(i->>'parentEmail'), '') is not null or nullif(btrim(i->>'parentPhone'), '') is not null)
     and not exists (select 1 from public.guardians g where g.student_id = v_student) then
    begin
      -- auth.uid() is the accepting student here; the insert guard would record the student as the one who
      -- added this parent and switch alerts off. The counselor drafted it, so keep the row as written.
      v_restore := current_setting('meridies.axis_restore', true);
      perform set_config('meridies.axis_restore', 'on', true);
      insert into public.guardians (student_id, full_name, email, phone, is_primary, added_by)
      values (v_student,
              coalesce(nullif(btrim(i->>'parentName'), ''), 'Parent or guardian'),
              nullif(btrim(i->>'parentEmail'), ''),
              nullif(btrim(i->>'parentPhone'), ''),
              true,
              new.counselor_id);
      perform set_config('meridies.axis_restore', coalesce(v_restore, ''), true);
    exception when others then
      raise warning 'invitation info: guardians not filled for invitation % (sqlstate %)', new.id, sqlstate;
    end;
  end if;

  -- student_private_notes: only when there is no note yet.
  if nullif(btrim(i->>'privateNote'), '') is not null then
    begin
      insert into public.student_private_notes as t (student_id, body, updated_by)
      values (v_student, btrim(i->>'privateNote'), new.counselor_id)
      on conflict (student_id) do update set body = excluded.body, updated_by = excluded.updated_by
        where nullif(btrim(t.body), '') is null;
    exception when others then
      raise warning 'invitation info: student_private_notes not filled for invitation % (sqlstate %)', new.id, sqlstate;
    end;
  end if;

  return new;
end;
$$;

revoke all on function private.invitation_info_on_accepted() from public, anon, authenticated;

drop trigger if exists invitation_info_on_accepted on public.invitations;
create trigger invitation_info_on_accepted
  after update on public.invitations
  for each row execute function private.invitation_info_on_accepted();
