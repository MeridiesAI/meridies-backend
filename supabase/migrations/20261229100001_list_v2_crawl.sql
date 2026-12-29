-- List builder v2, phase 5: crawl v2 (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Data pipeline";
-- code src/lib/ingest/crawlV2*.ts, `npm run ingest:crawl-v2`; route src/routes/majorAliases.ts).
--
--   college_source_pages (+ columns)  what crawl v2 needs to refresh cheaply: the page's ETag and Last-Modified (sent
--                                     back as If-None-Match / If-Modified-Since next run), its title, its relevance
--                                     score (gte-small cosine to "an academic program or opportunity students can
--                                     join"), whether it is in the college's page set (`kept`) and `extracted_hash`,
--                                     the content hash it was last sent to the model at (a page is re-extracted only
--                                     when its hash moves off it). v1's columns are unchanged.
--   college_major_aliases             spec "Majors", layer 2: a college's own name for a major (local_name) mapped to
--                                     a 4-digit CIP 2020 group (cip_code, the codes college_fields_of_study uses),
--                                     with the verbatim quote and page it came from. One row per college and folded
--                                     name (name_key). Catalog data: any signed-in user reads it through a column
--                                     grant that leaves out who corrected it; only the service role writes, except
--                                     through correct_major_alias() below.
--   college_major_alias_corrections   a counselor's one-click correction of a mapping, kept (the catalog change
--                                     proposal pattern, 20261111000011, applied at once): old and new code, a note,
--                                     who and when. Append-only; the counselor who made it and Meridies catalog
--                                     editors read it; nobody updates or deletes it.
--   correct_major_alias()             the correction in one transaction as the caller: an approved counselor
--                                     (private.is_counselor) only, the row locked, the correction recorded, the alias
--                                     re-pointed and stamped corrected. The crawl never overwrites a corrected
--                                     mapping (src/lib/ingest/crawlV2Extract.ts planAliases).
--   college_crawl_status              one line per college crawl v2 has run on: when, how it ended, pages kept and
--                                     extracted, what it found, a low-yield reason. The run's queue reads it: a
--                                     college on any student's list with no line here is crawled first (spec: "A
--                                     college a counselor adds with no data joins the queue automatically"), then
--                                     the stalest. Service role only.
--
-- Scraped attribute values go to college_feature_values (20261222000001) with source_type 'scraped'; crawl v2 never
-- writes college_core_features. Nothing here touches either table.
--
-- Deploy order: either. The serving build never reads any of these (the crawl is a script, and the routes answer
-- 503 major_aliases_unavailable without this file). Additive only; not in REQUIRED_SCHEMA. Needs 20261124000007
-- (college_source_pages) first.

-- ---------------------------------------------------------------------------
-- 1. college_source_pages: refresh columns
-- ---------------------------------------------------------------------------

alter table public.college_source_pages
  add column if not exists etag           text check (etag is null or length(etag) <= 300),
  add column if not exists last_modified  text check (last_modified is null or length(last_modified) <= 300),
  add column if not exists title          text check (title is null or length(title) <= 500),
  add column if not exists relevance      real check (relevance is null or (relevance >= -1 and relevance <= 1)),
  add column if not exists kept           boolean not null default false,
  add column if not exists extracted_hash text check (extracted_hash is null or extracted_hash ~ '^[0-9a-f]{64}$');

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
