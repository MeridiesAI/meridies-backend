-- Speed: GET /tasks, GET /files/folders and GET /files/documents each read in one trip.
--
--   private.list_caseload_ids()   the caller, their roster (archived included) and the students shared with them:
--                                 the set private.can_view_student lets a counselor through for (lib/guards.ts
--                                 caseloadStudentIds, without its 250 cap)
--   public.task_list_read()       tasks with their steps, files, latest check, academics and Research links
--   public.folder_list_read()     the caller's drive, plus folders about students they can see
--   public.document_list_read()   the caller's files, plus files about students they can see
--
-- Why: a counselor's list with no student named (or over 250 students) made Postgres read every practice's rows and
-- run the RLS helper on each one. These name the students first, so other practices' rows are never read. They also
-- replace a chain of requests, and PostgREST's max_rows (1,000) no longer cuts the steps of a long task list.
--
-- Security: every function is SECURITY INVOKER. RLS applies to each table exactly as it does to a direct read, so
-- naming students can only narrow what comes back. Nobody signed out may run them.
--
-- Deploy order: either. Until this is applied the routes read as before (lib/listReads.ts). Not in REQUIRED_SCHEMA.

create or replace function private.list_caseload_ids()
returns uuid[]
language plpgsql -- keeps its plan for the life of the connection; a SQL function is planned on every call
stable
security invoker
set search_path = ''
as $$
declare
  v_me uuid := (select auth.uid());
begin
  return array(
    select p.id from public.profiles p where p.counselor_id = v_me
    union
    select c.student_id from public.student_collaborators c where c.counselor_id = v_me
    union
    select v_me
  );
end;
$$;

revoke all on function private.list_caseload_ids() from public, anon;
grant execute on function private.list_caseload_ids() to authenticated;

create or replace function public.task_list_read(
  p_student uuid default null,
  p_status text default null,
  p_include_complete boolean default false,
  p_source text default null
)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_students  uuid[] := case when p_student is null then private.list_caseload_ids() else array[p_student] end;
  v_ids       uuid[];
  v_checked   uuid[];
  v_tasks     json;
  v_stages    json;
  v_documents json;
  v_checks    json;
  v_academics json;
  v_research  json;
begin
  select json_agg(t), array_agg(t.id)
    into v_tasks, v_ids
    from (
      select d.*
        from public.deliverables d
       where d.student_id = any (v_students)
         and (p_source is null or d.source = p_source)
         and (case when p_status is not null then d.status = p_status
                   when p_include_complete then true
                   else d.status <> 'complete' end)
       -- Tasks due the same day oldest first, so which 500 a long list shows doesn't change from read to read.
       order by d.due_date asc nulls last, d.created_at, d.id
       limit 500
    ) t;

  if v_ids is null then
    return json_build_object('tasks', '[]'::json);
  end if;

  select json_agg(s order by s.sequence) into v_stages
    from (
      select x.id, x.deliverable_id, x.name, x.detail, x.due_date, x.sequence, x.done, x.done_at, x.deadline_id
        from public.deliverable_stages x
       where x.deliverable_id = any (v_ids)
    ) s;

  select json_agg(x order by x.created_at, x.document_id) into v_documents
    from (
      select dd.deliverable_id, dd.document_id, dd.role, dd.note, dd.created_at,
             (select row_to_json(f)
                from (select doc.id, doc.filename, doc.title, doc.mime_type, doc.size_bytes, doc.kind, doc.available_to_llm,
                             doc.ai_access, doc.ferpa_waived, doc.external_provider, doc.bucket, doc.storage_path
                        from public.documents doc
                       where doc.id = dd.document_id) f) as document
        from public.deliverable_documents dd
       where dd.deliverable_id = any (v_ids)
    ) x;

  select json_agg(c) into v_checks
    from public.deliverable_tracker_latest c
   where c.deliverable_id = any (v_ids);

  -- Only a check that holds values copied off a file is shown beside the profile's own. The students go in as an
  -- array: joined to a subquery, the planner reads the whole table and runs the RLS check on every row of it.
  v_checked := array(
    select distinct (c ->> 'student_id')::uuid from json_array_elements(v_checks) c
     where json_typeof(c -> 'extracted_values') = 'array'
  );
  if cardinality(v_checked) > 0 then
    select json_agg(a) into v_academics
      from (
        select sa.student_id, sa.gpa_weighted, sa.gpa_unweighted, sa.class_rank, sa.sat_superscore, sa.act_composite
          from public.student_academics sa
         where sa.student_id = any (v_checked)
      ) a;
  end if;

  -- The tasks accepted from a Research suggestion (lib/research/origin.ts). RLS gives a student none of these rows.
  select json_agg(r.accepted_as ->> 'id') into v_research
    from public.recommendations r
   where r.student_id = any (v_students)
     and r.feature = 'activities'
     and r.accepted_as is not null
     and r.accepted_as ->> 'type' = 'task';

  return json_build_object(
    'tasks', v_tasks,
    'stages', coalesce(v_stages, '[]'::json),
    'documents', coalesce(v_documents, '[]'::json),
    'checks', coalesce(v_checks, '[]'::json),
    'academics', coalesce(v_academics, '[]'::json),
    'researchTaskIds', coalesce(v_research, '[]'::json)
  );
end;
$$;

revoke all on function public.task_list_read(uuid, text, boolean, text) from public, anon;
grant execute on function public.task_list_read(uuid, text, boolean, text) to authenticated;

create or replace function public.folder_list_read()
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_me       uuid := (select auth.uid());
  v_students uuid[] := private.list_caseload_ids();
  v_out      json;
begin
  select json_agg(f) into v_out
    from (
      select fo.*
        from public.folders fo
       where fo.owner_id = v_me or fo.student_id = any (v_students)
       order by fo.kind asc, fo.sort_order asc, fo.name asc
    ) f;
  return coalesce(v_out, '[]'::json);
end;
$$;

revoke all on function public.folder_list_read() from public, anon;
grant execute on function public.folder_list_read() to authenticated;

create or replace function public.document_list_read(p_folder uuid default null, p_unfiled boolean default false)
returns json
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_me       uuid := (select auth.uid());
  v_students uuid[] := private.list_caseload_ids();
  v_out      json;
begin
  select json_agg(x) into v_out
    from (
      select d.*
        from public.documents d
       where (d.owner_id = v_me or d.student_id = any (v_students))
         and (p_folder is null or d.folder_id = p_folder)
         and (not p_unfiled or d.folder_id is null)
       order by d.created_at desc
       limit 500
    ) x;
  return coalesce(v_out, '[]'::json);
end;
$$;

revoke all on function public.document_list_read(uuid, boolean) from public, anon;
grant execute on function public.document_list_read(uuid, boolean) to authenticated;

-- Both sides of folder_list_read's and document_list_read's "mine, or about my students". Without them the planner
-- reads the whole table; with 20,000 folders and 100,000 files on file it uses both (bitmap or) and reads only these.
-- Writes to the two tables wait while these build (under half a second on the test copies). If a long transaction holds
-- a table, this gives up after three seconds with nothing changed, rather than queue everyone behind it: run it again.
do $$ begin perform set_config('lock_timeout', '3s', true); end $$;
create index if not exists folders_student_idx on public.folders (student_id) where student_id is not null;
create index if not exists documents_owner_idx on public.documents (owner_id, created_at desc);
