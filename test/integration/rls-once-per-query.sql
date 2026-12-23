-- Did 20261223600002 change who can see what? Read-only: one transaction, rolled back. Run it with that migration applied:
--
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f test/integration/rls-once-per-query.sql
--
--   Part 1  the lists the policies compare against, against the per-row functions they replaced, for every pair of the
--           people in rls-proof-setup.sql (NULL and unknown ids too) and for the accounts already in the database.
--   Part 2  every table read as each kind of person (and files changed and deleted by them), with the new expressions
--           and then with the ones they replaced, put back until the rollback.
\set ON_ERROR_STOP 1
\pset pager off
begin isolation level repeatable read;
set local statement_timeout = 0;
\ir rls-proof-setup.sql

-- ---- part 1 -------------------------------------------------------------------------------------------------------
do $$
declare v record; n bigint; v_yes bigint := 0; v_all bigint := 0; bad bigint;
begin
  for v in select id from who union (select id from public.profiles where role <> 'student') union (select id from (select id from public.profiles where role = 'student' order by id limit 25) x) loop
    perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', v.id, 'role', 'authenticated'))::text, true);
    -- A policy treats NULL as no.
    select count(*), count(*) filter (where o is distinct from w or oe is distinct from we) into n, bad from (
      select coalesce(private.can_view_student(s.id, v.id), false) o, coalesce(s.id = any (private.viewable_student_ids()), false) w,
             coalesce(private.can_edit_student(s.id, v.id), false) oe, coalesce(s.id = any (private.editable_student_ids()), false) we
        from (select id from who union select id from public.profiles) s) x;
    if bad > 0 then raise exception 'the list and the function differ for viewer %', v.id; end if;
    if exists (select 1 from (select id from which_meeting union select id from public.meetings) m
                where coalesce(private.can_view_meeting_attendee(m.id, v.id), false) is distinct from coalesce(m.id = any (private.viewable_meeting_ids()), false)) then
      raise exception 'the list of meetings and the function differ for viewer %', v.id;
    end if;
    v_all := v_all + n;
    select v_yes + cardinality(private.viewable_student_ids()) into v_yes;
  end loop;
  perform set_config('request.jwt.claims', '', true);
  raise notice 'the lists answer as the functions do for % pairs (% of them yes)', v_all, v_yes;
end $$;

-- ---- part 2 -------------------------------------------------------------------------------------------------------
-- What each reader could change and delete among the files, whose FOR ALL policies changed too.
create function pg_temp.touch(p_pass text) returns void language plpgsql as $f$
declare p record; q text; v_n bigint; v_why text; v_out jsonb := '[]';
begin
  -- Triggers off: the question is which rows the policies let a person reach, not what else a change sets off.
  execute 'set local session_replication_role = replica';
  for p in select * from reader loop
    foreach q in array array['update public.documents set owner_id = owner_id', 'delete from public.documents',
                             'update public.document_links set owner_id = owner_id', 'delete from public.document_links',
                             'update public.folders set owner_id = owner_id', 'update public.profiles set full_name = full_name'] loop
      perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p.id, 'role', p.as_role, 'aal', 'aal1'))::text, true);
      perform set_config('role', p.as_role, true);
      v_why := '';
      begin
        execute q;
        get diagnostics v_n = row_count;
        raise exception using errcode = 'P0777', message = v_n::text; -- take it back
      exception
        when sqlstate 'P0777' then v_n := sqlerrm::bigint;
        when others then v_n := -1; v_why := sqlstate; -- the message names whichever function was refused first
      end;
      perform set_config('role', 'none', true);
      v_out := v_out || jsonb_build_object('r', p.label, 't', q, 'n', v_n, 'd', v_why);
    end loop;
  end loop;
  execute 'set local session_replication_role = origin';
  insert into seen select p_pass, e ->> 'r', e ->> 't', (e ->> 'n')::bigint, e ->> 'd' from jsonb_array_elements(v_out) e;
end $f$;

\o /dev/null
select pg_temp.look('new');
select pg_temp.touch('new');

-- before: the expressions 20261223600002 replaced
do $$
declare t text;
begin
  foreach t in array array['activities', 'award_letters', 'awards', 'deadlines', 'deliverable_documents', 'deliverable_stages',
    'deliverable_tracker_checks', 'deliverables', 'essays', 'guardians', 'meetings', 'red_flags', 'scholarship_matches',
    'student_academics', 'student_aid_profiles', 'student_colleges', 'student_personal_details', 'student_polygon_axes'] loop
    execute format('alter policy %I on public.%I using (private.can_view_student(student_id, (select auth.uid())))', t || '_select', t);
  end loop;
end $$;
alter policy meetings_select_attendee on public.meetings using (private.can_view_meeting_attendee(id, (select auth.uid())));
alter policy documents_select on public.documents using (owner_id = (select auth.uid()) or (student_id is not null and private.can_view_student(student_id, (select auth.uid()))));
alter policy documents_write on public.documents using (owner_id = (select auth.uid()) or (student_id is not null and private.can_edit_student(student_id, (select auth.uid()))));
alter policy document_links_select on public.document_links using (owner_id = (select auth.uid()) or (student_id is not null and private.can_view_student(student_id, (select auth.uid()))));
alter policy document_links_write on public.document_links using (owner_id = (select auth.uid()) or (student_id is not null and private.can_edit_student(student_id, (select auth.uid()))));
alter policy folders_select on public.folders using (owner_id = (select auth.uid()) or (student_id is not null and private.can_view_student(student_id, (select auth.uid()))));
alter policy profiles_select_self on public.profiles using (auth.uid() = id);
alter policy profiles_select_own_counselor on public.profiles using (id = private.get_user_counselor_id(auth.uid()));
alter policy profiles_select_counselor_of_student on public.profiles using ((select auth.uid()) = counselor_id and private.is_counselor((select auth.uid())));

select pg_temp.look('old');
select pg_temp.touch('old');
select pg_temp.unchanged();
\o
select rpad(reader, 42) as "who", count(*) as tables, count(*) filter (where n > 0) as "with rows", sum(greatest(n, 0)) as "rows seen, the same before and after"
  from seen where pass = 'new' group by reader order by 4 desc;
select rpad(reader, 42) as "who", regexp_replace(relation, ' set.*', '') as "could change", n as "rows, the same before and after" from seen
 where pass = 'new' and relation ~ '^(update|delete) ' and n <> 0 order by 1, 2;
rollback;
\echo rls-once-per-query: no difference
