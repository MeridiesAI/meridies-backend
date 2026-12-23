-- The people, rows and readers the row-level security proofs share. Included (\ir) inside their rolled-back transaction by
-- rls-helpers-equivalence.sql and rls-once-per-query.sql; not run on its own.
--   who / which_firm / which_meeting / which_contact   every id a rule can be asked about, unknown ones and NULL too
--   pg_temp.look(pass)     reads every table as each reader and keeps the row count and a digest of the rows
--   pg_temp.unchanged()    stops with an error if the 'old' and 'new' passes differ anywhere

-- ---- the people -------------------------------------------------------------------------------------------------
-- Triggers and foreign keys off for this transaction: these are rows, not sign-ups.
set local session_replication_role = replica;

create temp table person (n int primary key, id uuid, what text, role text, approved boolean, revoked boolean, counselor int, archived boolean, firm int) on commit drop;
insert into person (n, what, role, approved, revoked, counselor, archived, firm) values
  (1,  'approved counselor',                       'counselor', true,  false, null, false, null),
  (2,  'counselor never approved',                 'counselor', false, false, null, false, null),
  (3,  'counselor whose approval was revoked',     'counselor', false, true,  null, false, null),
  (4,  'firm owner',                               'counselor', true,  false, null, false, 1),
  (5,  'firm admin',                               'counselor', true,  false, null, false, 1),
  (6,  'firm member',                              'counselor', true,  false, null, false, 1),
  (7,  'firm owner with no member row',            'counselor', true,  false, null, false, 2),
  (8,  'read collaborator',                        'counselor', true,  false, null, false, null),
  (9,  'write collaborator',                       'counselor', true,  false, null, false, null),
  (10, 'read collaborator, approval revoked',      'counselor', false, true,  null, false, null),
  (11, 'write collaborator, approval revoked',     'counselor', false, true,  null, false, null),
  (12, 'firm admin never approved',                'counselor', false, false, null, false, 1),
  (13, 'counselor of nobody',                      'counselor', true,  false, null, false, null),
  (14, 'counselor with a verified second factor',  'counselor', true,  false, null, false, null),
  (15, 'counselor with an unverified factor',      'counselor', true,  false, null, false, null),
  (16, 'counselor who has a counselor',            'counselor', true,  false, 1,    false, null),
  (17, 'firm_id set but not a member',             'counselor', true,  false, null, false, 1),
  (20, 'student',                                  'student',   false, false, 1,    false, null),
  (21, 'archived student',                         'student',   false, false, 1,    true,  null),
  (22, 'student shared with every collaborator',   'student',   false, false, 1,    false, null),
  (23, 'student of the revoked counselor',         'student',   false, false, 3,    false, null),
  (24, 'student of the unapproved counselor',      'student',   false, false, 2,    false, null),
  (25, 'student with no counselor',                'student',   false, false, null, false, null),
  (26, 'student of the firm member',               'student',   false, false, 6,    false, null),
  (27, 'student with a verified second factor',    'student',   false, false, 14,   false, null),
  (28, 'archived student shared for writing',      'student',   false, false, 3,    true,  null),
  (29, 'student listed as a collaborator',         'student',   false, false, 1,    false, null),
  (30, 'parent',                                   'parent',    false, false, null, false, null),
  (31, 'parent listed as a collaborator',          'parent',    false, false, null, false, null),
  (32, 'parent with a counselor',                  'parent',    false, false, 1,    false, null);
update person set id = ('00000000-0000-4000-a000-' || lpad(n::text, 12, '0'))::uuid;

create temp table firm (n int primary key, id uuid) on commit drop;
insert into firm select n, ('00000000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 3) n;

insert into public.profiles (id, full_name, email, role, counselor_approved_at, counselor_revoked_at, counselor_id, archived_at, firm_id)
select p.id, p.what, 'rls-' || p.n || '@test.local', p.role, case when p.approved then now() end, case when p.revoked then now() end,
       c.id, case when p.archived then now() end, f.id
  from person p left join person c on c.n = p.counselor left join firm f on f.n = p.firm;

insert into public.firms (id, name, owner_id)
select f.id, 'RLS firm ' || f.n, p.id from firm f join person p on p.n = case f.n when 1 then 4 when 2 then 7 else 3 end;
insert into public.firm_members (firm_id, profile_id, seat_role)
select f.id, p.id, m.seat from (values (1,4,'owner'),(1,5,'admin'),(1,6,'counselor'),(1,12,'admin'),(3,3,'owner'),(3,1,'counselor')) m(firm, person, seat)
  join firm f on f.n = m.firm join person p on p.n = m.person;

insert into public.student_collaborators (student_id, counselor_id, access)
select s.id, c.id, k.access from (values
  (22,8,'read'),(22,9,'write'),(22,10,'read'),(22,11,'write'),(28,9,'write'),(28,11,'write'),(26,8,'read'),(25,9,'write'),
  (22,29,'write'),(22,31,'read'),(24,2,'write')) k(student, counselor, access)
  join person s on s.n = k.student join person c on c.n = k.counselor;

insert into auth.mfa_factors (id, user_id, status, factor_type, friendly_name, created_at, updated_at)
select gen_random_uuid(), p.id, (case p.n when 15 then 'unverified' else 'verified' end)::auth.factor_status, 'totp', 'rls ' || p.n, now(), now()
  from person p where p.n in (14, 15, 27);

create temp table meeting (id uuid) on commit drop;
with made as (
  insert into public.meetings (id, counselor_id, student_id, title, starts_at)
  select ('00000000-0000-4000-c000-' || lpad(m.n::text, 12, '0'))::uuid, c.id, s.id, 'RLS meeting ' || m.n, now()
    from (values (1,1,20),(2,3,23),(3,9,22),(4,6,26),(5,1,25)) m(n, counselor, student)
    join person c on c.n = m.counselor join person s on s.n = m.student
  returning id)
insert into meeting select id from made;
insert into public.meeting_attendees (meeting_id, student_id)
select ('00000000-0000-4000-c000-' || lpad(a.meeting::text, 12, '0'))::uuid, s.id
  from (values (1,20),(1,22),(2,23),(3,22),(4,26),(4,28)) a(meeting, student) join person s on s.n = a.student;

create temp table contact (id uuid) on commit drop;
with made as (
  insert into public.pipeline_contacts (id, firm_id, counselor_id, owner_id, stage_id, student_name)
  select ('00000000-0000-4000-d000-' || lpad(k.n::text, 12, '0'))::uuid, f.id, c.id, o.id, gen_random_uuid(), 'RLS contact ' || k.n
    from (values (1,null,1,null),(2,null,3,null),(3,1,4,6),(4,1,6,null),(5,1,4,13),(6,1,4,12),(7,2,7,1),(8,3,3,1),(9,3,3,3)) k(n, firm, counselor, owner)
    left join firm f on f.n = k.firm join person c on c.n = k.counselor left join person o on o.n = k.owner
  returning id)
insert into contact select id from made;

-- Every id a helper can be asked about: the rows above, one of each that doesn't exist, and NULL.
create temp view who as select id from person union all select 'ffffffff-ffff-4fff-8fff-ffffffffffff'::uuid union all select null;
create temp view which_firm as select id from firm union all select 'ffffffff-ffff-4fff-8fff-ffffffffffff'::uuid union all select null;
create temp view which_meeting as select id from meeting union all select 'ffffffff-ffff-4fff-8fff-ffffffffffff'::uuid union all select null;
create temp view which_contact as select id from contact union all select 'ffffffff-ffff-4fff-8fff-ffffffffffff'::uuid union all select null;
analyze public.profiles, public.student_collaborators, public.firm_members;

-- ---- reading as each of them ---------------------------------------------------------------------------------------
-- Give the students made here some rows of every table that has a student (copies of rows already there).
do $$
declare t record; s record; v_ok int := 0; v_no text[] := '{}';
begin
  for t in select c.table_name from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
            where c.table_schema = 'public' and c.column_name = 'student_id' and b.table_type = 'BASE TABLE'
              and c.table_name not in ('student_collaborators', 'meeting_attendees') loop
    for s in select id from person where role = 'student' loop
      begin
        execute format('insert into public.%1$I select (jsonb_populate_record(null::public.%1$I, to_jsonb(x) || jsonb_build_object(''student_id'', $1)'
          ' || case when to_jsonb(x) ? ''id'' and jsonb_typeof(to_jsonb(x) -> ''id'') = ''string'' then jsonb_build_object(''id'', gen_random_uuid()) else ''{}'' end)).*'
          ' from (select * from public.%1$I limit 2) x on conflict do nothing', t.table_name) using s.id;
        if found then v_ok := v_ok + 1; end if;
      exception when others then v_no := v_no || (t.table_name || ' (' || sqlstate || ')'); -- its own rule about such a copy; it keeps the rows it has
      end;
    end loop;
  end loop;
  raise notice 'copied rows to the students made here % times; not copied: %', v_ok, (select string_agg(distinct x, ', ') from unnest(v_no) x);
end $$;
-- Files, which have an owner as well as a student: each student's, one owned by them, one by the approved counselor and one
-- by a collaborator, an IEP a student may not see among them; and files of no student.
insert into public.documents (id, owner_id, student_id, storage_path, filename, kind)
select gen_random_uuid(), o.id, s.id, 'rls/' || s.n || '/' || o.n || '/' || k.kind, 'rls.pdf', k.kind
  from person s join person o on o.n in (1, 9, s.n) cross join (values ('essay'), ('iep-504')) k(kind) where s.role = 'student';
insert into public.documents (id, owner_id, storage_path, filename) select gen_random_uuid(), o.id, 'rls/own/' || o.n, 'rls.pdf' from person o;
insert into public.document_links (id, owner_id, student_id, url)
select gen_random_uuid(), o.id, s.id, 'https://example.test/' || s.n || '/' || o.n from person s join person o on o.n in (1, 9, s.n) where s.role = 'student';
insert into public.document_links (id, owner_id, url) select gen_random_uuid(), o.id, 'https://example.test/own/' || o.n from person o;
insert into public.folders (id, owner_id, student_id, kind, name)
select gen_random_uuid(), c.id, s.id, 'student', 'RLS ' || s.what from person s join person c on c.n = coalesce(s.counselor, 1) where s.role = 'student';
set local session_replication_role = origin;

create temp table reader (label text, id uuid, as_role text not null default 'authenticated') on commit drop;
insert into reader select what, id from person where n in (1,2,3,5,6,8,9,10,11,14,20,21,22,27,30);
insert into reader select 'in the db: ' || p.role || ' ' || left(p.id::text, 8), p.id from (
  (select id, role from public.profiles x where role = 'counselor' and id not in (select id from person)
    order by (select count(*) from public.profiles s where s.counselor_id = x.id) desc limit 2)
  union all (select c.id, c.role from public.student_collaborators k join public.profiles c on c.id = k.counselor_id where c.id not in (select id from person) limit 1)
  union all (select id, role from public.profiles where role = 'student' and id not in (select id from person) order by id limit 1)) p;
insert into reader values ('a token with no user', null, 'authenticated'), ('signed out', null, 'anon');

create temp table seen (pass text, reader text, relation text, n bigint, digest text) on commit drop;
create function pg_temp.look(p_pass text) returns void language plpgsql as $f$
declare p record; t record; v_n bigint; v_digest text; v_ids uuid[]; v_out jsonb := '[]';
begin
  -- The people made here read the rows of the students made here and of twenty real ones (a leak would show there);
  -- the accounts already in the database read every row.
  select array_agg(id) into v_ids from ((select id from person) union all (select id from public.profiles where role = 'student' and id not in (select id from person) order by id limit 20)) i;
  for p in select r.*, exists (select 1 from person x where x.id = r.id) as made from reader r loop
    perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p.id, 'role', p.as_role, 'aal', 'aal1'))::text, true);
    perform set_config('role', p.as_role, true);
    for t in select c.oid::regclass::text rel,
                    exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'student_id' and a.atttypid = 'uuid'::regtype) as by_student
                from pg_class c join pg_namespace s on s.oid = c.relnamespace
              where s.nspname in ('public') and c.relkind in ('r','p') and has_table_privilege(p.as_role, c.oid, 'select') order by 1 loop
      begin
        execute format('select count(*), md5(coalesce(string_agg(h, '''' order by h), '''')) from (select md5(x::text) h from %s x %s) y', t.rel,
          case when p.made and t.by_student then 'where x.student_id = any($1)' else '' end) into v_n, v_digest using v_ids;
      exception when insufficient_privilege then v_n := -1; v_digest := 'refused'; -- a refusal must stay a refusal
      end;
      v_out := v_out || jsonb_build_object('r', p.label, 't', t.rel, 'n', v_n, 'd', v_digest);
    end loop;
    perform set_config('role', 'none', true);
  end loop;
  insert into seen select p_pass, e ->> 'r', e ->> 't', (e ->> 'n')::bigint, e ->> 'd' from jsonb_array_elements(v_out) e;
end $f$;

create function pg_temp.unchanged() returns void language plpgsql as $f$
declare r record;
begin
  for r in select reader, relation, a.n old_n, b.n new_n from (select * from seen where pass = 'old') a full join (select * from seen where pass = 'new') b using (reader, relation)
            where a.n is distinct from b.n or a.digest is distinct from b.digest loop
    raise warning '% sees % rows of %, and saw %', r.reader, r.new_n, r.relation, r.old_n;
  end loop;
  if found then raise exception 'row-level security changed'; end if;
  -- The comparison means nothing if nobody saw anything.
  if (select count(distinct relation) from seen where n > 0) < 30 then raise exception 'too few tables with rows to compare; seed the database first'; end if;
end $f$;
