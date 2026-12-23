-- Are the row-level security helpers still the rules they were? Read-only: everything happens in one transaction that
-- is rolled back. It stops with an error on the first difference, NULL against false included.
--
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f test/integration/rls-helpers-equivalence.sql
--
-- 20261223600001 rewrote these helpers so Postgres can keep their plans. The bodies they had before it are below,
-- word for word from pg_get_functiondef, as private.<name>_old (calling each other, never the new ones).
--   Part 1 calls every helper, old and new, on every pair (or triple) of the people, firms, meetings and pipeline
--          contacts made here, plus ids that don't exist and NULL; then on the accounts already in the database.
--   Part 2 reads every table as each kind of person with the new helpers in place, puts the old bodies back under
--          their real names, reads every table again, and compares the row count and the rows themselves.
-- Needs a local database (it makes accounts with triggers off). Part 2 takes a few minutes with the old bodies on a
-- seeded one; `-v part2=off` skips it.
\set ON_ERROR_STOP 1
\pset pager off
\if :{?part2} \else \set part2 on \endif
-- One snapshot, so another session's writes can't look like a difference.
begin isolation level repeatable read;
set local statement_timeout = 0;

\ir rls-proof-setup.sql

-- ---- the bodies before 20261223600001 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_counselor_old(user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select coalesce(
    (select role = 'counselor' and counselor_approved_at is not null
       from public.profiles where id = user_id),
    false);
$function$;

CREATE OR REPLACE FUNCTION private.user_role_old(user_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select role from public.profiles where id = user_id;
$function$;

CREATE OR REPLACE FUNCTION private.get_user_counselor_id_old(user_id uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select counselor_id from public.profiles where id = user_id;
$function$;

CREATE OR REPLACE FUNCTION private.is_counselor_of_old(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor_old(viewer) and (
    exists (
      select 1 from public.profiles p
      where p.id = student and p.counselor_id = viewer
    ) or exists (
      select 1 from public.student_collaborators c
      where c.student_id = student and c.counselor_id = viewer
    )
  );
$function$;

CREATE OR REPLACE FUNCTION private.can_view_student_old(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select student = viewer or private.is_counselor_of_old(student, viewer);
$function$;

CREATE OR REPLACE FUNCTION private.can_edit_student_old(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select student = viewer
      or (private.is_counselor_old(viewer) and (
            exists (select 1 from public.profiles p
                    where p.id = student and p.counselor_id = viewer)
         or exists (select 1 from public.student_collaborators c
                    where c.student_id = student and c.counselor_id = viewer and c.access = 'write')));
$function$;

CREATE OR REPLACE FUNCTION private.counselor_can_edit_student_old(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select viewer is not null
     and student <> viewer
     and private.can_edit_student_old(student, viewer);
$function$;

CREATE OR REPLACE FUNCTION private.can_manage_guardians_old(p_student uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_student <> p_viewer and private.can_edit_student_old(p_student, p_viewer)
$function$;

CREATE OR REPLACE FUNCTION private.owns_meeting_old(p_meeting uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.meetings m
     where m.id = p_meeting and m.counselor_id = p_viewer
  );
$function$;

CREATE OR REPLACE FUNCTION private.can_view_meeting_attendee_old(p_meeting uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.meeting_attendees a
     where a.meeting_id = p_meeting
       and private.can_view_student_old(a.student_id, p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.is_firm_member_old(firm uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.firm_members m
    where m.firm_id = firm and m.profile_id = viewer
  );
$function$;

CREATE OR REPLACE FUNCTION private.is_firm_admin_old(firm uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor_old(viewer) and exists (
    select 1 from public.firm_members m
    where m.firm_id = firm and m.profile_id = viewer and m.seat_role in ('owner','admin')
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_firm_member_old(p_firm uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_firm is not null and p_viewer is not null and (
    exists (select 1 from public.firm_members m where m.firm_id = p_firm and m.profile_id = p_viewer)
    or exists (select 1 from public.firms f where f.id = p_firm and f.owner_id = p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_firm_admin_old(p_firm uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_firm is not null and p_viewer is not null and (
    exists (select 1 from public.firm_members m
            where m.firm_id = p_firm and m.profile_id = p_viewer and m.seat_role in ('owner', 'admin'))
    or exists (select 1 from public.firms f where f.id = p_firm and f.owner_id = p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_workspace_firm_old(p_viewer uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p.firm_id from public.profiles p
  where p.id = p_viewer and p.firm_id is not null and private.crm_firm_member_old(p.firm_id, p_viewer);
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_access_old(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor_old(p_viewer) and (
    case when p_firm is null then p_counselor = p_viewer
         else private.crm_firm_member_old(p_firm, p_viewer) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_admin_old(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor_old(p_viewer) and (
    case when p_firm is null then p_counselor = p_viewer
         else private.crm_firm_admin_old(p_firm, p_viewer) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_is_own_workspace_old(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor_old(p_viewer)
     and p_counselor = p_viewer
     and p_firm is not distinct from private.crm_workspace_firm_old(p_viewer);
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_bill_old(p_contact uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.pipeline_contacts c
    where c.id = p_contact
      and private.is_counselor_old(p_viewer)
      and case when c.firm_id is null then c.counselor_id = p_viewer
               else private.crm_firm_admin_old(c.firm_id, p_viewer)
                    or (c.owner_id = p_viewer and private.crm_firm_member_old(c.firm_id, p_viewer)) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.mfa_satisfied_old(viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select viewer is distinct from (select auth.uid())
      or coalesce((select auth.jwt()) ->> 'aal', 'aal1') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = viewer and f.status = 'verified'
      );
$function$;

CREATE OR REPLACE FUNCTION private.account_open_old(viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select not exists (
    select 1 from public.profiles p
    where p.id = viewer
      and ((p.role = 'counselor' and p.counselor_approved_at is null) or p.role = 'parent')
  )
  and private.mfa_satisfied_old(viewer);
$function$;

-- ---- part 1: every helper, old against new ------------------------------------------------------------------------
\o /dev/null
create function pg_temp.same(label text, helper text, args text, source text) returns void language plpgsql as $f$
declare r record;
begin
  execute format(
    'select count(*) n, count(*) filter (where o is not distinct from w) same, count(*) filter (where w::text = ''true'') yes,'
    ' count(*) filter (where w::text = ''false'') no, count(*) filter (where w is null) nul'
    ' from (select private.%1$I(%2$s) w, private.%3$I(%2$s) o from %4$s) x', helper, args, helper || '_old', source) into r;
  if r.n = 0 then raise exception '% %: nothing was compared', label, helper; end if;
  if r.same <> r.n then raise exception '% %: % of % answers differ', label, helper, r.n - r.same, r.n; end if;
  raise notice '% % same for all % inputs (true %, false %, null %)', rpad(label, 10), rpad(helper, 28), r.n, r.yes, r.no, r.nul;
end $f$;

select pg_temp.same('made here', h, 'v.id', 'who v') from unnest(array['is_counselor','user_role','get_user_counselor_id','crm_workspace_firm']) h;
select pg_temp.same('made here', h, 's.id, v.id', 'who s cross join who v')
  from unnest(array['is_counselor_of','can_view_student','can_edit_student','counselor_can_edit_student','can_manage_guardians']) h;
select pg_temp.same('made here', h, 'm.id, v.id', 'which_meeting m cross join who v') from unnest(array['owns_meeting','can_view_meeting_attendee']) h;
select pg_temp.same('made here', h, 'f.id, v.id', 'which_firm f cross join who v') from unnest(array['is_firm_member','is_firm_admin','crm_firm_member','crm_firm_admin']) h;
select pg_temp.same('made here', h, 'f.id, c.id, v.id', 'which_firm f cross join who c cross join who v') from unnest(array['crm_can_access','crm_can_admin','crm_is_own_workspace']) h;
select pg_temp.same('made here', 'crm_can_bill', 'k.id, v.id', 'which_contact k cross join who v');

-- The gate reads the token too: every person asked about themselves and about everyone else, with an aal1, an aal2, an
-- unmarked and no token at all.
do $$
declare p record; claims text;
begin
  for p in select id from who loop
    foreach claims in array array['aal1', 'aal2', 'none', 'no token'] loop
      perform set_config('request.jwt.claims', case claims
        when 'no token' then ''
        when 'none' then jsonb_build_object('sub', p.id, 'role', 'authenticated')::text
        else jsonb_build_object('sub', p.id, 'role', 'authenticated', 'aal', claims)::text end, true);
      perform 1 from who v where private.mfa_satisfied(v.id) is distinct from private.mfa_satisfied_old(v.id)
                              or private.account_open(v.id) is distinct from private.account_open_old(v.id);
      if found then raise exception 'mfa_satisfied or account_open differs for % (%)', p.id, claims; end if;
    end loop;
  end loop;
  raise notice 'made here  mfa_satisfied, account_open    same for all % inputs', (select count(*) * count(*) * 4 from who);
  perform set_config('request.jwt.claims', '', true);
end $$;

-- The accounts already here: everyone who isn't a student, and three students, asking about every account.
create temp view asker as select id from public.profiles where role <> 'student' and id not in (select id from person)
  union all (select id from public.profiles where role = 'student' and id not in (select id from person) order by id limit 3);
select pg_temp.same('in the db', h, 's.id, v.id', 'public.profiles s cross join asker v') from unnest(array['can_view_student','can_edit_student']) h;
\o

-- ---- part 2: every table, read by each kind of person --------------------------------------------------------------
\if :part2
\o /dev/null
select pg_temp.look('new');

-- The old bodies, back under their real names (until the rollback).
CREATE OR REPLACE FUNCTION private.is_counselor(user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select coalesce(
    (select role = 'counselor' and counselor_approved_at is not null
       from public.profiles where id = user_id),
    false);
$function$;

CREATE OR REPLACE FUNCTION private.user_role(user_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select role from public.profiles where id = user_id;
$function$;

CREATE OR REPLACE FUNCTION private.get_user_counselor_id(user_id uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select counselor_id from public.profiles where id = user_id;
$function$;

CREATE OR REPLACE FUNCTION private.is_counselor_of(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor(viewer) and (
    exists (
      select 1 from public.profiles p
      where p.id = student and p.counselor_id = viewer
    ) or exists (
      select 1 from public.student_collaborators c
      where c.student_id = student and c.counselor_id = viewer
    )
  );
$function$;

CREATE OR REPLACE FUNCTION private.can_view_student(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select student = viewer or private.is_counselor_of(student, viewer);
$function$;

CREATE OR REPLACE FUNCTION private.can_edit_student(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select student = viewer
      or (private.is_counselor(viewer) and (
            exists (select 1 from public.profiles p
                    where p.id = student and p.counselor_id = viewer)
         or exists (select 1 from public.student_collaborators c
                    where c.student_id = student and c.counselor_id = viewer and c.access = 'write')));
$function$;

CREATE OR REPLACE FUNCTION private.counselor_can_edit_student(student uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select viewer is not null
     and student <> viewer
     and private.can_edit_student(student, viewer);
$function$;

CREATE OR REPLACE FUNCTION private.can_manage_guardians(p_student uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_student <> p_viewer and private.can_edit_student(p_student, p_viewer)
$function$;

CREATE OR REPLACE FUNCTION private.owns_meeting(p_meeting uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.meetings m
     where m.id = p_meeting and m.counselor_id = p_viewer
  );
$function$;

CREATE OR REPLACE FUNCTION private.can_view_meeting_attendee(p_meeting uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.meeting_attendees a
     where a.meeting_id = p_meeting
       and private.can_view_student(a.student_id, p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.is_firm_member(firm uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.firm_members m
    where m.firm_id = firm and m.profile_id = viewer
  );
$function$;

CREATE OR REPLACE FUNCTION private.is_firm_admin(firm uuid, viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor(viewer) and exists (
    select 1 from public.firm_members m
    where m.firm_id = firm and m.profile_id = viewer and m.seat_role in ('owner','admin')
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_firm_member(p_firm uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_firm is not null and p_viewer is not null and (
    exists (select 1 from public.firm_members m where m.firm_id = p_firm and m.profile_id = p_viewer)
    or exists (select 1 from public.firms f where f.id = p_firm and f.owner_id = p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_firm_admin(p_firm uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p_firm is not null and p_viewer is not null and (
    exists (select 1 from public.firm_members m
            where m.firm_id = p_firm and m.profile_id = p_viewer and m.seat_role in ('owner', 'admin'))
    or exists (select 1 from public.firms f where f.id = p_firm and f.owner_id = p_viewer)
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_workspace_firm(p_viewer uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select p.firm_id from public.profiles p
  where p.id = p_viewer and p.firm_id is not null and private.crm_firm_member(p.firm_id, p_viewer);
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_access(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor(p_viewer) and (
    case when p_firm is null then p_counselor = p_viewer
         else private.crm_firm_member(p_firm, p_viewer) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_admin(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor(p_viewer) and (
    case when p_firm is null then p_counselor = p_viewer
         else private.crm_firm_admin(p_firm, p_viewer) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.crm_is_own_workspace(p_firm uuid, p_counselor uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select private.is_counselor(p_viewer)
     and p_counselor = p_viewer
     and p_firm is not distinct from private.crm_workspace_firm(p_viewer);
$function$;

CREATE OR REPLACE FUNCTION private.crm_can_bill(p_contact uuid, p_viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select exists (
    select 1 from public.pipeline_contacts c
    where c.id = p_contact
      and private.is_counselor(p_viewer)
      and case when c.firm_id is null then c.counselor_id = p_viewer
               else private.crm_firm_admin(c.firm_id, p_viewer)
                    or (c.owner_id = p_viewer and private.crm_firm_member(c.firm_id, p_viewer)) end
  );
$function$;

CREATE OR REPLACE FUNCTION private.mfa_satisfied(viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select viewer is distinct from (select auth.uid())
      or coalesce((select auth.jwt()) ->> 'aal', 'aal1') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = viewer and f.status = 'verified'
      );
$function$;

CREATE OR REPLACE FUNCTION private.account_open(viewer uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
  select not exists (
    select 1 from public.profiles p
    where p.id = viewer
      and ((p.role = 'counselor' and p.counselor_approved_at is null) or p.role = 'parent')
  )
  and private.mfa_satisfied(viewer);
$function$;

select pg_temp.look('old');
select pg_temp.unchanged();
\o
select rpad(reader, 42) as "who", count(*) as tables, count(*) filter (where n > 0) as "with rows", sum(greatest(n, 0)) as "rows seen, the same before and after"
  from seen where pass = 'new' group by reader order by 4 desc;
\endif
rollback;
\echo rls-helpers-equivalence: no difference
