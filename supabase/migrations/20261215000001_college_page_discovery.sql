-- The college features ingest (lib/ingest/collegeFeatures.ts, `npm run ingest:features`) asks a research model once
-- per college which pages of its own site describe what undergraduates can join (lib/ingest/pageDiscovery.ts), and
-- reads those pages first from then on. The hashes in college_source_pages still decide whether a page goes to the model.
--
--   college_page_discovery   one row per college: the pages research found (on the college's own domain, seen in that
--                            run), when, and with which model. stale_at is set when half or more of them stopped
--                            answering, so the next run asks again; a row over a year old is asked again too.
--
-- Catalog data about public web pages: no student, no user. Service-role only (RLS on, no policy and no grant for anon
-- or authenticated, plus the approval gate every table carries); only the job reads and writes it.
--
-- Deploy order: either. Nothing reads it on a request: the ingest is a script, and it refuses to start (naming this
-- file) until the table exists. With this file and the previous build nothing touches it. Not in REQUIRED_SCHEMA.

create table if not exists public.college_page_discovery (
  college_id    uuid primary key references public.colleges(id) on delete cascade,
  urls          text[] not null default '{}' check (cardinality(urls) <= 12),
  discovered_at timestamptz not null default now(),
  model         text not null check (length(model) between 1 and 100),
  stale_at      timestamptz
);

alter table public.college_page_discovery enable row level security;
revoke all on public.college_page_discovery from public, anon, authenticated;
grant all on public.college_page_discovery to service_role;
select private.attach_approval_gate('public.college_page_discovery');
