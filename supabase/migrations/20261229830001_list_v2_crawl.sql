-- List builder v2, phase 5: crawl v2 (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Data pipeline";
-- code src/lib/ingest/crawlV2*.ts, `npm run ingest:crawl-v2`; route src/routes/majorAliases.ts).
--
-- Crawl v2 shares NO row with the v1 crawl (`npm run ingest:features`; review of PR #276): each crawler owns its own
-- rows, so neither can fool the other's change detection, overwrite the other's values or switch off the other's
-- programs, and v1 lists read nothing crawl v2 writes until a counselor has list builder v2 (profiles.list_match_v2).
--
--   college_crawl_pages               crawl v2's own page log (v1 keeps college_source_pages, untouched): each page's
--                                     content hash, ETag and Last-Modified (sent back as If-None-Match /
--                                     If-Modified-Since next run), title, relevance score (gte-small cosine to "an
--                                     academic program or opportunity students can join"), whether it is in the
--                                     college's page set (`kept`), and `extracted_hash`, the hash it was last sent to
--                                     the model at. Service role only.
--   college_opportunities.crawler     'v1' (every existing row, and every row v1 writes: the default) or 'v2'. Each
--                                     crawler reads, matches and switches off only its own rows.
--   college_feature_values            source_type 'scraped_v2' added: crawl v2's values. v1's 'scraped' row (the
--                                     college_core_features mirror) is never written by v2. lib/featurePrecedence.ts
--                                     ranks 'scraped_v2' just above 'scraped' and below licensed, counselor and
--                                     official data; v1 lists skip 'scraped_v2' rows (lib/listMatchLoad.ts).
--   match_college_opportunities()     one more argument, p_crawl_v2 (default false). False (v1 lists, and the previous
--                                     build, which doesn't send it): v1 rows only, exactly as before. True (list builder
--                                     v2): a college's v2 rows once crawl v2 has found any active program there, else
--                                     its v1 rows, so the two crawlers' copies of one program never both count.
--   college_major_aliases             spec "Majors", layer 2: a college's own name for a major (local_name) mapped to
--                                     a 4-digit CIP 2020 group (cip_code, the codes college_fields_of_study uses),
--                                     with the verbatim quote and page it came from. One row per college and folded
--                                     name (name_key). Catalog data: any signed-in user reads it through a column
--                                     grant that leaves out who corrected it; only the service role writes, except
--                                     through correct_major_alias() and revert_major_alias() below.
--   college_major_alias_corrections   a counselor's one-click correction of a mapping, kept: old and new code, a note,
--                                     who and when. Append-only; the counselor who made it and Meridies catalog
--                                     editors read it; nobody updates or deletes it.
--   correct_major_alias()             the correction in one transaction as the caller: an approved counselor
--                                     (private.is_counselor) only, the row locked, the correction recorded, the alias
--                                     re-pointed and stamped corrected. Immediate (decision in the spec's table); the
--                                     crawl never overwrites a corrected mapping (crawlV2Extract.ts planAliases).
--   revert_major_alias()              the undo: a Meridies catalog editor (public.catalog_editors) puts the code back
--                                     to what it was before the latest correction, recorded like a correction. When
--                                     that undoes the only correction, the row is the crawl's again (corrected_at
--                                     cleared).
--   college_crawl_status              one line per college crawl v2 has run on: when, how it ended, pages kept and
--                                     extracted, what it found, a low-yield reason. The run's queue reads it: a
--                                     college on any student's list with no line here is crawled first (spec: "A
--                                     college a counselor adds with no data joins the queue automatically"), then
--                                     the stalest. Service role only.
--
-- Crawl v2 never writes college_core_features, college_source_pages, or college_feature_values rows other than
-- 'scraped_v2'.
--
-- Deploy order: either. The previous build calls match_college_opportunities with four named arguments, which this
-- function still answers (p_crawl_v2 defaults to false: v1 rows only, the same rows as before, since every existing
-- row is 'v1'). The previous build skips the unknown 'scraped_v2' source type. The crawl is a script, and the alias
-- routes answer 503 major_aliases_unavailable without this file. Not in REQUIRED_SCHEMA. Needs 20261124000006
-- (match_college_opportunities), 20261124000007 (missed_runs) and 20261222000001 (college_feature_values) first.

-- ---------------------------------------------------------------------------
-- 1. college_crawl_pages: crawl v2's page log
-- ---------------------------------------------------------------------------

create table if not exists public.college_crawl_pages (
  college_id     uuid not null references public.colleges(id) on delete cascade,
  url            text not null check (url ~ '^https?://' and length(url) <= 2000),
  -- sha256 hex of the cleaned main-content text.
  content_hash   text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  text_chars     integer not null check (text_chars >= 0),
  fetched_at     timestamptz not null default now(),
  etag           text check (etag is null or length(etag) <= 300),
  last_modified  text check (last_modified is null or length(last_modified) <= 300),
  title          text check (title is null or length(title) <= 500),
  relevance      real check (relevance is null or (relevance >= -1 and relevance <= 1)),
  kept           boolean not null default false,
  extracted_hash text check (extracted_hash is null or extracted_hash ~ '^[0-9a-f]{64}$'),
  primary key (college_id, url)
);

create index if not exists college_crawl_pages_fetched_idx on public.college_crawl_pages (college_id, fetched_at);

alter table public.college_crawl_pages enable row level security;
revoke all on public.college_crawl_pages from public, anon, authenticated;
grant all on public.college_crawl_pages to service_role;
select private.attach_approval_gate('public.college_crawl_pages');

-- ---------------------------------------------------------------------------
-- 1b. college_opportunities.crawler
-- ---------------------------------------------------------------------------

alter table public.college_opportunities
  add column if not exists crawler text not null default 'v1';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.college_opportunities'::regclass and conname = 'college_opportunities_crawler_check'
  ) then
    alter table public.college_opportunities add constraint college_opportunities_crawler_check
      check (crawler in ('v1', 'v2'));
  end if;
end;
$$;

create index if not exists college_opportunities_college_crawler_idx
  on public.college_opportunities (college_id, crawler) where active;

-- ---------------------------------------------------------------------------
-- 1c. college_feature_values: the 'scraped_v2' source
-- ---------------------------------------------------------------------------

-- Keeps 20261229820001's 'eada' and 'computed' (official data, #275) and adds 'scraped_v2'.
alter table public.college_feature_values drop constraint if exists college_feature_values_source_type_check;
alter table public.college_feature_values add constraint college_feature_values_source_type_check
  check (source_type in ('ipeds', 'scorecard', 'clery', 'eada', 'cds', 'computed', 'licensed', 'scraped', 'scraped_v2'));

-- ---------------------------------------------------------------------------
-- 1d. match_college_opportunities: v1 rows for v1 lists, v2 rows (where crawled) for v2 lists
-- ---------------------------------------------------------------------------

drop function if exists public.match_college_opportunities(uuid[], text, jsonb, integer);

create or replace function public.match_college_opportunities(
  p_college_ids uuid[],
  -- The student's interest vector in pgvector's text form, "[0.1,0.2,...]", 384 numbers.
  p_embedding   text,
  -- {"<category>": <prior weight>, ...}
  p_weights     jsonb,
  p_top_k       integer,
  -- List builder v2 (profiles.list_match_v2): read crawl v2's rows where it has crawled. False: v1 rows only.
  p_crawl_v2    boolean default false
)
returns table (
  college_id     uuid,
  opportunity_id uuid,
  name           text,
  category       text,
  quote          text,
  source_url     text,
  similarity     double precision,
  weighted       double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  with q as (
    select p_embedding::extensions.vector(384) as v
  ),
  ids as (
    -- At most 200 colleges a call (the code sends 100); duplicates once.
    select distinct x.id from unnest(p_college_ids[1:200]) as x(id) where x.id is not null
  ),
  src as (
    -- Which crawler's rows each college is read from.
    select ids.id,
           case
             when coalesce(p_crawl_v2, false) and exists (
               select 1 from public.college_opportunities v
                where v.college_id = ids.id and v.crawler = 'v2' and v.active
             ) then 'v2'
             else 'v1'
           end as crawler
    from ids
  )
  select src.id, o.id, o.name, o.category, o.quote, o.source_url, o.similarity,
         o.similarity * (p_weights ->> o.category)::double precision
  from src
  cross join q
  cross join lateral (
    select op.id, op.name, op.category, op.quote, op.source_url,
           1 - (op.embedding operator(extensions.<=>) q.v) as similarity
    from public.college_opportunities op
    where op.college_id = src.id
      and op.crawler = src.crawler
      and op.active
      and op.embedding is not null
      and op.category is not null
      and jsonb_typeof(p_weights -> op.category) = 'number'
    order by op.embedding operator(extensions.<=>) q.v, op.id
    limit least(greatest(coalesce(p_top_k, 1), 1), 20)
  ) o
$$;

comment on function public.match_college_opportunities(uuid[], text, jsonb, integer, boolean) is
  'List-match scoring: each college''s top K active opportunities by cosine similarity to one vector, each times its category''s prior weight (passed in). v1 rows only, unless p_crawl_v2 (list builder v2): then crawl v2''s rows where it has found any. SECURITY INVOKER: reads as the caller.';

revoke all on function public.match_college_opportunities(uuid[], text, jsonb, integer, boolean) from public, anon;
grant execute on function public.match_college_opportunities(uuid[], text, jsonb, integer, boolean) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. college_major_aliases
-- ---------------------------------------------------------------------------

create table if not exists public.college_major_aliases (
  id            uuid primary key default gen_random_uuid(),
  college_id    uuid not null references public.colleges(id) on delete cascade,
  local_name    text not null check (length(btrim(local_name)) between 2 and 120),
  -- The folded name rows are matched on (crawlV2Extract.ts aliasKey).
  name_key      text not null check (length(name_key) between 1 and 200),
  -- A 4-digit CIP 2020 group, "1107".
  cip_code      text not null check (cip_code ~ '^[0-9]{4}$'),
  quote         text check (quote is null or length(quote) <= 2000),
  source_url    text check (source_url is null or (source_url ~ '^https?://' and length(source_url) <= 2000)),
  active        boolean not null default true,
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  corrected_by  uuid references public.profiles(id) on delete set null,
  corrected_at  timestamptz,
  constraint college_major_aliases_college_name_key unique (college_id, name_key)
);

create index if not exists college_major_aliases_cip_idx on public.college_major_aliases (cip_code);

alter table public.college_major_aliases enable row level security;
revoke all on public.college_major_aliases from public, anon, authenticated;
-- Every column but corrected_by: who corrected a mapping is not catalog data.
grant select (id, college_id, local_name, name_key, cip_code, quote, source_url, active, first_seen_at, last_seen_at, corrected_at)
  on public.college_major_aliases to authenticated;
grant all on public.college_major_aliases to service_role;

drop policy if exists college_major_aliases_select on public.college_major_aliases;
create policy college_major_aliases_select on public.college_major_aliases
  for select to authenticated using (true);

select private.attach_approval_gate('public.college_major_aliases');

-- ---------------------------------------------------------------------------
-- 3. college_major_alias_corrections
-- ---------------------------------------------------------------------------

create table if not exists public.college_major_alias_corrections (
  id            uuid primary key default gen_random_uuid(),
  alias_id      uuid not null references public.college_major_aliases(id) on delete cascade,
  college_id    uuid not null references public.colleges(id) on delete cascade,
  old_cip_code  text not null check (old_cip_code ~ '^[0-9]{4}$'),
  new_cip_code  text not null check (new_cip_code ~ '^[0-9]{4}$'),
  note          text check (note is null or length(note) <= 500),
  corrected_by  uuid references public.profiles(id) on delete set null,
  created_at    timestamptz not null default now()
);

create index if not exists college_major_alias_corrections_alias_idx on public.college_major_alias_corrections (alias_id, created_at desc);

alter table public.college_major_alias_corrections enable row level security;
revoke all on public.college_major_alias_corrections from public, anon, authenticated;
grant select on public.college_major_alias_corrections to authenticated;
grant all on public.college_major_alias_corrections to service_role;

drop policy if exists college_major_alias_corrections_select on public.college_major_alias_corrections;
create policy college_major_alias_corrections_select on public.college_major_alias_corrections
  for select to authenticated
  using (
    corrected_by = (select auth.uid())
    or exists (select 1 from public.catalog_editors e where e.profile_id = (select auth.uid()))
  );

select private.attach_approval_gate('public.college_major_alias_corrections');

-- ---------------------------------------------------------------------------
-- 4. correct_major_alias()
-- ---------------------------------------------------------------------------

create or replace function public.correct_major_alias(p_alias_id uuid, p_college_id uuid, p_cip_code text, p_note text)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid   uuid := (select auth.uid());
  v_row   public.college_major_aliases%rowtype;
  v_note  text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if v_uid is null or not private.is_counselor(v_uid) then
    raise exception 'only an approved counselor can correct a major mapping' using errcode = '42501';
  end if;
  if p_cip_code is null or p_cip_code !~ '^[0-9]{4}$' then
    raise exception 'cip_code must be a 4-digit CIP group' using errcode = '22023';
  end if;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'note is too long' using errcode = '22023';
  end if;

  select * into v_row from public.college_major_aliases
   where id = p_alias_id and college_id = p_college_id
   for update;
  if not found then
    raise exception 'no such major mapping' using errcode = 'P0002';
  end if;

  if v_row.cip_code = p_cip_code and v_row.corrected_at is not null then
    return json_build_object('id', v_row.id, 'cip_code', v_row.cip_code, 'previous', v_row.cip_code, 'changed', false);
  end if;

  insert into public.college_major_alias_corrections (alias_id, college_id, old_cip_code, new_cip_code, note, corrected_by)
  values (v_row.id, v_row.college_id, v_row.cip_code, p_cip_code, v_note, v_uid);

  update public.college_major_aliases
     set cip_code = p_cip_code, corrected_by = v_uid, corrected_at = now()
   where id = v_row.id;

  return json_build_object('id', v_row.id, 'cip_code', p_cip_code, 'previous', v_row.cip_code, 'changed', v_row.cip_code <> p_cip_code);
end;
$$;

comment on function public.correct_major_alias(uuid, uuid, text, text) is
  'Crawl v2: an approved counselor re-points a college''s major name to another 4-digit CIP group. The correction is recorded (college_major_alias_corrections) and the crawl never overwrites it.';

revoke all on function public.correct_major_alias(uuid, uuid, text, text) from public, anon;
grant execute on function public.correct_major_alias(uuid, uuid, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4b. revert_major_alias(): a catalog editor undoes the latest correction
-- ---------------------------------------------------------------------------

create or replace function public.revert_major_alias(p_alias_id uuid, p_college_id uuid, p_note text)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid    uuid := (select auth.uid());
  v_row    public.college_major_aliases%rowtype;
  v_last   public.college_major_alias_corrections%rowtype;
  v_note   text := nullif(btrim(coalesce(p_note, '')), '');
  v_count  integer;
begin
  if v_uid is null or not exists (select 1 from public.catalog_editors e where e.profile_id = v_uid) then
    raise exception 'only a catalog editor can undo a major mapping correction' using errcode = '42501';
  end if;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'note is too long' using errcode = '22023';
  end if;

  select * into v_row from public.college_major_aliases
   where id = p_alias_id and college_id = p_college_id
   for update;
  if not found then
    raise exception 'no such major mapping' using errcode = 'P0002';
  end if;
  if v_row.corrected_at is null then
    raise exception 'this mapping has no correction to undo' using errcode = '22023';
  end if;

  -- The latest correction that set the code the row has now; a revert is itself recorded as one.
  select * into v_last from public.college_major_alias_corrections
   where alias_id = v_row.id
   order by created_at desc, id desc
   limit 1;
  if not found then
    raise exception 'this mapping has no correction to undo' using errcode = '22023';
  end if;
  select count(*) into v_count from public.college_major_alias_corrections where alias_id = v_row.id;

  insert into public.college_major_alias_corrections (alias_id, college_id, old_cip_code, new_cip_code, note, corrected_by)
  values (v_row.id, v_row.college_id, v_row.cip_code, v_last.old_cip_code, coalesce(v_note, 'undo of the latest correction'), v_uid);

  -- Undoing the only correction hands the row back to the crawl (it may update the code again); otherwise the row
  -- stays corrected, by this editor.
  update public.college_major_aliases
     set cip_code = v_last.old_cip_code,
         corrected_by = case when v_count <= 1 then null else v_uid end,
         corrected_at = case when v_count <= 1 then null else now() end
   where id = v_row.id;

  return json_build_object('id', v_row.id, 'cip_code', v_last.old_cip_code, 'previous', v_row.cip_code, 'corrected', v_count > 1);
end;
$$;

comment on function public.revert_major_alias(uuid, uuid, text) is
  'Crawl v2: a catalog editor puts a major mapping back to its code before the latest correction (recorded in college_major_alias_corrections). Undoing the only correction returns the row to the crawl.';

revoke all on function public.revert_major_alias(uuid, uuid, text) from public, anon;
grant execute on function public.revert_major_alias(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. college_crawl_status
-- ---------------------------------------------------------------------------

create table if not exists public.college_crawl_status (
  college_id          uuid primary key references public.colleges(id) on delete cascade,
  last_crawled_at     timestamptz not null default now(),
  last_status         text not null check (last_status in ('extracted', 'unchanged', 'no-website', 'no-pages', 'blocked', 'failed')),
  pages_kept          integer not null default 0 check (pages_kept >= 0),
  pages_extracted     integer not null default 0 check (pages_extracted >= 0),
  opportunities_found integer not null default 0 check (opportunities_found >= 0),
  aliases_found       integer not null default 0 check (aliases_found >= 0),
  low_yield           text check (low_yield is null or length(low_yield) <= 300)
);

create index if not exists college_crawl_status_last_crawled_idx on public.college_crawl_status (last_crawled_at);

alter table public.college_crawl_status enable row level security;
revoke all on public.college_crawl_status from public, anon, authenticated;
grant all on public.college_crawl_status to service_role;
select private.attach_approval_gate('public.college_crawl_status');
