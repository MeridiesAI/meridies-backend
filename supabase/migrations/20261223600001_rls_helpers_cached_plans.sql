-- The row-level security helpers, the same rules in a form Postgres can keep a plan for.
--
-- Every table's policy asks one of these functions about every row it might return. They were `language sql`
-- SECURITY DEFINER functions that call each other (can_view_student -> is_counselor_of -> is_counselor), each with its
-- own search_path, so Postgres could neither inline them nor keep their plans: a nested one was parsed and planned
-- again for EVERY ROW, about 0.12-0.33 ms each. A list of 3,500 tasks spent its whole time there.
--
-- `language plpgsql` keeps each statement's plan for the life of the connection, so a row costs about 0.015 ms and a
-- single call about 0.02 ms (0.11 before). Nothing else changes: the same names, arguments, volatility (stable),
-- security definer, search_path and grants (create or replace keeps them), and the same answer for every input,
-- NULL included. They stay nested on purpose: `private.is_counselor` is still the only place that says what an approved
-- counselor is, so a later change to it reaches every policy.
--
-- Proof: test/integration/rls-helpers-equivalence.sql (every old body against the new one over every pair of an
-- approved, unapproved and revoked counselor, firm owner/admin/member, read and write collaborators, students,
-- parents, unknown ids and NULL; rolled back). Run it after changing any function here.
--
-- Parameters are written `function_name.parameter`, because plpgsql refuses a bare name that is also a column.
--
-- Deploy order: either. No route reads anything new; not in REQUIRED_SCHEMA. Idempotent.
-- Rollback: re-create the `_old` bodies in that test file under their real names.

-- ---- who is a counselor, and whose student is this ------------------------------------------------------------

create or replace function private.is_counselor(user_id uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return coalesce(
    (select p.role = 'counselor' and p.counselor_approved_at is not null
       from public.profiles p where p.id = is_counselor.user_id),
    false);
end;
$$;

create or replace function private.user_role(user_id uuid)
returns text
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return (select p.role from public.profiles p where p.id = user_role.user_id);
end;
$$;

create or replace function private.get_user_counselor_id(user_id uuid)
returns uuid
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return (select p.counselor_id from public.profiles p where p.id = get_user_counselor_id.user_id);
end;
$$;

create or replace function private.is_counselor_of(student uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return private.is_counselor(is_counselor_of.viewer) and (
    exists (
      select 1 from public.profiles p
      where p.id = is_counselor_of.student and p.counselor_id = is_counselor_of.viewer
    ) or exists (
      select 1 from public.student_collaborators c
      where c.student_id = is_counselor_of.student and c.counselor_id = is_counselor_of.viewer
    )
  );
end;
$$;

create or replace function private.can_view_student(student uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return can_view_student.student = can_view_student.viewer
      or private.is_counselor_of(can_view_student.student, can_view_student.viewer);
end;
$$;

create or replace function private.can_edit_student(student uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return can_edit_student.student = can_edit_student.viewer
      or (private.is_counselor(can_edit_student.viewer) and (
            exists (select 1 from public.profiles p
                    where p.id = can_edit_student.student and p.counselor_id = can_edit_student.viewer)
         or exists (select 1 from public.student_collaborators c
                    where c.student_id = can_edit_student.student and c.counselor_id = can_edit_student.viewer
                      and c.access = 'write')));
end;
$$;

create or replace function private.counselor_can_edit_student(student uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return counselor_can_edit_student.viewer is not null
     and counselor_can_edit_student.student <> counselor_can_edit_student.viewer
     and private.can_edit_student(counselor_can_edit_student.student, counselor_can_edit_student.viewer);
end;
$$;

create or replace function private.can_manage_guardians(p_student uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return can_manage_guardians.p_student <> can_manage_guardians.p_viewer
     and private.can_edit_student(can_manage_guardians.p_student, can_manage_guardians.p_viewer);
end;
$$;

-- ---- meetings ---------------------------------------------------------------------------------------------------

create or replace function private.owns_meeting(p_meeting uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return exists (
    select 1 from public.meetings m
     where m.id = owns_meeting.p_meeting and m.counselor_id = owns_meeting.p_viewer
  );
end;
$$;

create or replace function private.can_view_meeting_attendee(p_meeting uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return exists (
    select 1 from public.meeting_attendees a
     where a.meeting_id = can_view_meeting_attendee.p_meeting
       and private.can_view_student(a.student_id, can_view_meeting_attendee.p_viewer)
  );
end;
$$;

-- ---- firms and the Contact Pipeline ------------------------------------------------------------------------------

create or replace function private.is_firm_member(firm uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return exists (
    select 1 from public.firm_members m
    where m.firm_id = is_firm_member.firm and m.profile_id = is_firm_member.viewer
  );
end;
$$;

create or replace function private.is_firm_admin(firm uuid, viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return private.is_counselor(is_firm_admin.viewer) and exists (
    select 1 from public.firm_members m
    where m.firm_id = is_firm_admin.firm and m.profile_id = is_firm_admin.viewer and m.seat_role in ('owner', 'admin')
  );
end;
$$;

create or replace function private.crm_firm_member(p_firm uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return crm_firm_member.p_firm is not null and crm_firm_member.p_viewer is not null and (
    exists (select 1 from public.firm_members m
            where m.firm_id = crm_firm_member.p_firm and m.profile_id = crm_firm_member.p_viewer)
    or exists (select 1 from public.firms f
               where f.id = crm_firm_member.p_firm and f.owner_id = crm_firm_member.p_viewer)
  );
end;
$$;

create or replace function private.crm_firm_admin(p_firm uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return crm_firm_admin.p_firm is not null and crm_firm_admin.p_viewer is not null and (
    exists (select 1 from public.firm_members m
            where m.firm_id = crm_firm_admin.p_firm and m.profile_id = crm_firm_admin.p_viewer
              and m.seat_role in ('owner', 'admin'))
    or exists (select 1 from public.firms f
               where f.id = crm_firm_admin.p_firm and f.owner_id = crm_firm_admin.p_viewer)
  );
end;
$$;

create or replace function private.crm_workspace_firm(p_viewer uuid)
returns uuid
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return (
    select p.firm_id from public.profiles p
    where p.id = crm_workspace_firm.p_viewer and p.firm_id is not null
      and private.crm_firm_member(p.firm_id, crm_workspace_firm.p_viewer)
  );
end;
$$;

create or replace function private.crm_can_access(p_firm uuid, p_counselor uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return private.is_counselor(crm_can_access.p_viewer) and (
    case when crm_can_access.p_firm is null then crm_can_access.p_counselor = crm_can_access.p_viewer
         else private.crm_firm_member(crm_can_access.p_firm, crm_can_access.p_viewer) end
  );
end;
$$;

create or replace function private.crm_can_admin(p_firm uuid, p_counselor uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return private.is_counselor(crm_can_admin.p_viewer) and (
    case when crm_can_admin.p_firm is null then crm_can_admin.p_counselor = crm_can_admin.p_viewer
         else private.crm_firm_admin(crm_can_admin.p_firm, crm_can_admin.p_viewer) end
  );
end;
$$;

create or replace function private.crm_is_own_workspace(p_firm uuid, p_counselor uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return private.is_counselor(crm_is_own_workspace.p_viewer)
     and crm_is_own_workspace.p_counselor = crm_is_own_workspace.p_viewer
     and crm_is_own_workspace.p_firm is not distinct from private.crm_workspace_firm(crm_is_own_workspace.p_viewer);
end;
$$;

create or replace function private.crm_can_bill(p_contact uuid, p_viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return exists (
    select 1 from public.pipeline_contacts c
    where c.id = crm_can_bill.p_contact
      and private.is_counselor(crm_can_bill.p_viewer)
      and case when c.firm_id is null then c.counselor_id = crm_can_bill.p_viewer
               else private.crm_firm_admin(c.firm_id, crm_can_bill.p_viewer)
                    or (c.owner_id = crm_can_bill.p_viewer
                        and private.crm_firm_member(c.firm_id, crm_can_bill.p_viewer)) end
  );
end;
$$;

-- ---- the gate on every table (approval, parent accounts, two-step login) ------------------------------------------
-- Asked once per query, not per row, but by every query: PostgREST's pre-request check calls mfa_satisfied too.

create or replace function private.mfa_satisfied(viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  return mfa_satisfied.viewer is distinct from (select auth.uid())
      or coalesce((select auth.jwt()) ->> 'aal', 'aal1') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = mfa_satisfied.viewer and f.status = 'verified'
      );
end;
$$;

create or replace function private.account_open(viewer uuid)
returns boolean
language plpgsql
stable security definer
set search_path to 'private', 'public'
as $$
begin
  return not exists (
    select 1 from public.profiles p
    where p.id = account_open.viewer
      and ((p.role = 'counselor' and p.counselor_approved_at is null) or p.role = 'parent')
  )
  and private.mfa_satisfied(account_open.viewer);
end;
$$;
