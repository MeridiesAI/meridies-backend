-- Speed: the CRM board, the Payment Tracker and Management each read in one trip.
--
--   public.pipeline_board_read()     GET /pipeline: workspace, stages, open contacts, open follow-ups, consultants
--   public.payment_tracker_read()    GET /pipeline/payments: workspace, practice header, contacts, packages, invoices,
--                                    payments, credit refunds, card issues
--   public.management_read()         GET /management: workspace, consultants, their tasks
--   public.firm_roster_read()        GET /management/firm-roster: the firm's students (names only) and consultants
--
-- Why: the Payment Tracker waited on five requests in a row, the board on three, Management on two. PostgREST's
-- max_rows (1,000) also cut contacts, invoices, payments and a firm's roster without saying so.
--
-- Security: SECURITY INVOKER, RLS on every table as for a direct read. The names and counts of colleagues still come
-- from crm_my_workspace(), firm_consultants() and firm_roster(), which decide for themselves what the caller may see.
-- Nothing is written: the route seeds a new practice's stages when the board comes back without any.
--
-- Deploy order: either; until this is applied the routes read as before (lib/listReads.ts). Not in REQUIRED_SCHEMA.

create or replace function public.pipeline_board_read()
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_firm      uuid;
  v_admin     boolean;
  v_solo      uuid;
  v_stages    json;
  v_contacts  json;
  v_followups json;
  v_people    json;
begin
  select w.firm_id, w.is_admin into v_firm, v_admin from public.crm_my_workspace() w limit 1;
  if not found then return null; end if;
  v_solo := case when v_firm is null then (select auth.uid()) end;

  select json_agg(x) into v_stages
    from (
      select s.id, s.name, s.position, s.lifecycle_group
        from public.pipeline_stages s
       where s.firm_id = v_firm or (s.firm_id is null and s.counselor_id = v_solo)
       order by s.position, s.created_at
       limit 200
    ) x;

  select json_agg(x) into v_contacts
    from (
      select c.id, c.firm_id, c.counselor_id, c.stage_id, c.position, c.student_name, c.grad_year, c.student_email,
             c.student_phone, c.parent_name, c.parent_email, c.parent_phone, c.next_step, c.owner_id, c.info,
             c.stage_entered_at, c.invitation_id, c.invited_at, c.student_id, c.created_at, c.updated_at,
             c.source, c.status, c.lost_reason, c.last_contacted_at
        from public.pipeline_contacts c
       where (c.firm_id = v_firm or (c.firm_id is null and c.counselor_id = v_solo))
         and c.status <> 'lost'
       order by c.position, c.created_at
    ) x;

  select json_agg(x) into v_followups
    from (
      select f.id, f.contact_id, f.assignee_id, f.title, f.due_on, f.done, f.done_at, f.created_by, f.created_at
        from public.pipeline_followups f
       where (f.firm_id = v_firm or (f.firm_id is null and f.counselor_id = v_solo))
         and f.done = false
       order by f.due_on asc nulls last
    ) x;

  select json_agg(json_build_object('profile_id', p.profile_id, 'full_name', p.full_name)) into v_people
    from public.firm_consultants() p;

  return json_build_object(
    'firm_id', v_firm,
    'is_admin', v_admin,
    'stages', coalesce(v_stages, '[]'::json),
    'contacts', coalesce(v_contacts, '[]'::json),
    'followups', coalesce(v_followups, '[]'::json),
    'consultants', coalesce(v_people, '[]'::json)
  );
end;
$$;

revoke all on function public.pipeline_board_read() from public, anon;
grant execute on function public.pipeline_board_read() to authenticated;

create or replace function public.payment_tracker_read()
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_firm     uuid;
  v_admin    boolean;
  v_solo     uuid;
  v_practice json;
  v_ids      uuid[];
  v_contacts json;
  v_packages json;
  v_invoices json;
  v_payments json;
  v_refunds  json;
  v_issues   json;
begin
  select w.firm_id, w.is_admin into v_firm, v_admin from public.crm_my_workspace() w limit 1;
  if not found then return null; end if;
  v_solo := case when v_firm is null then (select auth.uid()) end;

  if v_firm is not null then
    select json_build_object('name', f.name, 'logo_url', f.logo_url, 'accent_color', f.accent_color) into v_practice
      from public.firms f where f.id = v_firm;
  else
    select json_build_object('logo_url', b.logo_url, 'accent_color', b.accent_color) into v_practice
      from public.counselor_branding b where b.counselor_id = v_solo;
  end if;

  select json_agg(json_build_object('id', x.id, 'student_name', x.student_name, 'owner_id', x.owner_id)), array_agg(x.id)
    into v_contacts, v_ids
    from (
      select c.id, c.student_name, c.owner_id
        from public.pipeline_contacts c
       where c.firm_id = v_firm or (c.firm_id is null and c.counselor_id = v_solo)
    ) x;

  if v_ids is not null then
    select json_agg(p) into v_packages from public.pipeline_packages p where p.contact_id = any (v_ids);
    select json_agg(i) into v_invoices from public.pipeline_invoices i where i.contact_id = any (v_ids);
    select json_agg(p) into v_payments from public.pipeline_payments p where p.contact_id = any (v_ids);
    select json_agg(r) into v_refunds from public.pipeline_credit_refunds r where r.contact_id = any (v_ids);
    select json_agg(k) into v_issues from public.pipeline_card_issues k where k.contact_id = any (v_ids);
  end if;

  return json_build_object(
    'firm_id', v_firm,
    'is_admin', v_admin,
    'practice', v_practice,
    'contacts', coalesce(v_contacts, '[]'::json),
    'packages', coalesce(v_packages, '[]'::json),
    'invoices', coalesce(v_invoices, '[]'::json),
    'payments', coalesce(v_payments, '[]'::json),
    'refunds', coalesce(v_refunds, '[]'::json),
    'cardIssues', coalesce(v_issues, '[]'::json)
  );
end;
$$;

revoke all on function public.payment_tracker_read() from public, anon;
grant execute on function public.payment_tracker_read() to authenticated;

create or replace function public.management_read()
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_firm   uuid;
  v_admin  boolean;
  v_ids    uuid[];
  v_people json;
  v_tasks  json;
begin
  select w.firm_id, w.is_admin into v_firm, v_admin from public.crm_my_workspace() w limit 1;
  if not found then return null; end if;

  select json_agg(c), array_agg(c.profile_id) into v_people, v_ids from public.firm_consultants() c;

  select json_agg(x) into v_tasks
    from (
      select t.id, t.firm_id, t.assignee_id, t.assigned_by, t.parent_id, t.title, t.detail, t.student_id, t.student_name,
             t.due_on, t.done, t.done_at, t.position, t.created_at, t.updated_at
        from public.consultant_tasks t
       where t.assignee_id = any (v_ids) and t.firm_id is not distinct from v_firm
    ) x;

  return json_build_object(
    'firm_id', v_firm,
    'is_admin', v_admin,
    'consultants', coalesce(v_people, '[]'::json),
    'tasks', coalesce(v_tasks, '[]'::json)
  );
end;
$$;

revoke all on function public.management_read() from public, anon;
grant execute on function public.management_read() to authenticated;

create or replace function public.firm_roster_read()
returns json
language sql
stable
security invoker
set search_path = ''
as $$
  select json_build_object(
    'students', coalesce((select json_agg(s) from public.firm_roster() s), '[]'::json),
    'consultants', coalesce((select json_agg(c) from public.firm_consultants() c), '[]'::json)
  );
$$;

revoke all on function public.firm_roster_read() from public, anon;
grant execute on function public.firm_roster_read() to authenticated;
