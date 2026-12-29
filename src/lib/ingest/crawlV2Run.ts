/**
 * Wiring for crawl v2 (lib/ingest/crawlV2.ts), used by `npm run ingest:crawl-v2` (scripts/ingest/crawl-v2.ts) and the
 * by-hand GitHub Actions workflow (.github/workflows/crawl-v2-refresh.yml): the real fetchers (lib/links.ts, through
 * siteCrawl.ts's robots.txt and per-host throttle), the in-process embedder, Haiku on the "college-features" system
 * budget (the same 1,500 calls a month as the v1 crawl), and the service-role store.
 *
 * A system job acting for no one: it reads public catalog rows, which colleges students list (ids only), and the
 * colleges' public pages, and writes only catalog tables no client can write (college_feature_values 'scraped_v2'
 * rows, college_opportunities rows with crawler 'v2', college_major_aliases except a counselor-corrected code,
 * college_crawl_pages, college_crawl_status) and the run's ai_runs summary row. It never writes or reads v1's rows:
 * college_core_features, college_source_pages, the 'scraped' feature rows, crawler 'v1' programs (review of PR #276).
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hasAnthropic } from "../../env.js";
import { FAST_MODEL } from "../anthropic.js";
import { embed } from "../embeddings.js";
import { fetchCrawlFile, fetchSitePageConditional } from "../links.js";
import { topRosterColleges } from "../rosterColleges.js";
import { serviceClient } from "../supabase.js";
import { loadPrices, liveExtract } from "./collegeFeaturesRun.js";
import {
  runCeiling,
  runCrawlV2,
  type CollegeInput,
  type V2Options,
  type V2Report,
  type V2RunReport,
  type V2Store,
} from "./crawlV2.js";
import { aliasKey } from "./crawlV2Extract.js";
import { crawlWide } from "./crawlV2Wide.js";
import { HostThrottle } from "./siteCrawl.js";

type Row = Record<string, unknown>;
type Log = { info(o: object, m?: string): void; warn(o: object, m?: string): void; error(o: object, m?: string): void };

const LEASE = "college-crawl-v2";
/** 20 colleges at up to 300 fetches each, one a second per site, three at a time: well under this. */
const LEASE_TTL_SECONDS = 8 * 60 * 60;
const MIGRATIONS = "20261124000007_college_source_pages.sql, 20261222000001_college_feature_values.sql and 20261229100001_list_v2_crawl.sql";
/** Crawl v2's own rows: its feature source and its programs' crawler tag. */
const SOURCE = "scraped_v2";
const CRAWLER = "v2";
/** A page log row no run has reached for this long is dropped (the table stays bounded; gone pages stop being re-checked). */
const PAGE_RETENTION_DAYS = 120;
const toVector = (v: number[] | null) => (v ? `[${v.join(",")}]` : null);
const CHUNK = 100;

// ---- The store -------------------------------------------------------------------------------

export function supabaseV2Store(svc: SupabaseClient): V2Store {
  const fail = (table: string, message: string): never => {
    throw new Error(`${table}: ${message}`);
  };
  return {
    async sourcePages(collegeId) {
      const { data, error } = await svc
        .from("college_crawl_pages")
        .select("url, content_hash, extracted_hash, etag, last_modified, relevance, kept")
        .eq("college_id", collegeId)
        .limit(5000);
      if (error) fail("college_crawl_pages", error.message);
      return ((data ?? []) as Row[]).map((r) => ({
        url: String(r.url),
        content_hash: String(r.content_hash),
        extracted_hash: (r.extracted_hash as string | null) ?? null,
        etag: (r.etag as string | null) ?? null,
        last_modified: (r.last_modified as string | null) ?? null,
        relevance: r.relevance === null || r.relevance === undefined ? null : Number(r.relevance),
        kept: r.kept === true,
      }));
    },

    async opportunities(collegeId) {
      const { data, error } = await svc
        .from("college_opportunities")
        .select("id, name, source_url, content_hash, missed_runs, active")
        .eq("college_id", collegeId)
        .eq("crawler", CRAWLER)
        .limit(5000);
      if (error) fail("college_opportunities", error.message);
      return ((data ?? []) as Row[]).map((r) => ({
        id: String(r.id),
        name: String(r.name),
        source_url: (r.source_url as string | null) ?? null,
        content_hash: (r.content_hash as string | null) ?? null,
        missed_runs: Number(r.missed_runs ?? 0),
        active: r.active !== false,
      }));
    },

    async scrapedFeatures(collegeId) {
      const { data, error } = await svc
        .from("college_feature_values")
        .select("feature_key, source_url")
        .eq("college_id", collegeId)
        .eq("source_type", SOURCE)
        .limit(500);
      if (error) fail("college_feature_values", error.message);
      return ((data ?? []) as Row[]).map((r) => ({ feature_key: String(r.feature_key), source_url: (r.source_url as string | null) ?? null }));
    },

    async aliases(collegeId) {
      const { data, error } = await svc
        .from("college_major_aliases")
        .select("id, name_key, cip_code, corrected_at, source_url, active")
        .eq("college_id", collegeId)
        .limit(5000);
      if (error) fail("college_major_aliases", error.message);
      return ((data ?? []) as Row[]).map((r) => ({
        id: String(r.id),
        name_key: String(r.name_key),
        cip_code: String(r.cip_code),
        corrected_at: (r.corrected_at as string | null) ?? null,
        source_url: (r.source_url as string | null) ?? null,
        active: r.active !== false,
      }));
    },

    async save(collegeId, w) {
      // Crawl v2's own rows only: official rows (ipeds, scorecard, clery, cds) and v1's 'scraped' mirror are other
      // rows of the same table and are never touched; lib/featurePrecedence.ts ranks official data above these.
      if (w.features.length) {
        const { error } = await svc.from("college_feature_values").upsert(
          w.features.map((f) => ({
            college_id: collegeId,
            feature_key: f.key,
            source_type: SOURCE,
            source_year: null,
            value: f.value,
            raw: null,
            quote: f.quote,
            source_url: f.sourceUrl,
            extracted_at: w.at,
          })),
          { onConflict: "college_id,feature_key,source_type" }
        );
        if (error) fail("college_feature_values", error.message);
      }
      if (w.clearedFeatures.length) {
        const { error } = await svc
          .from("college_feature_values")
          .delete()
          .eq("college_id", collegeId)
          .eq("source_type", SOURCE)
          .in("feature_key", w.clearedFeatures);
        if (error) fail("college_feature_values", error.message);
      }
      if (w.inserts.length) {
        const { error } = await svc.from("college_opportunities").insert(
          w.inserts.map((o) => ({
            college_id: collegeId,
            name: o.name,
            category: o.category,
            description: o.description,
            quote: o.quote,
            source_url: o.sourceUrl,
            embedding: toVector(o.embedding),
            content_hash: o.contentHash,
            first_seen_at: w.at,
            last_seen_at: w.at,
            active: true,
            missed_runs: 0,
            crawler: CRAWLER,
          }))
        );
        if (error) fail("college_opportunities", error.message);
      }
      for (const s of w.seen) {
        const o = s.found;
        const vector = s.reembedded ? { embedding: toVector(o.embedding), content_hash: o.contentHash } : s.stale ? { content_hash: null } : {};
        const { error } = await svc
          .from("college_opportunities")
          .update({ name: o.name, category: o.category, description: o.description, quote: o.quote, source_url: o.sourceUrl, last_seen_at: w.at, active: true, missed_runs: 0, ...vector })
          .eq("id", s.id)
          .eq("college_id", collegeId)
          .eq("crawler", CRAWLER);
        if (error) fail("college_opportunities", error.message);
      }
      for (const m of w.missed) {
        const { error } = await svc
          .from("college_opportunities")
          .update({ missed_runs: m.missedRuns, ...(m.deactivate ? { active: false } : {}) })
          .eq("id", m.id)
          .eq("college_id", collegeId)
          .eq("crawler", CRAWLER);
        if (error) fail("college_opportunities", error.message);
      }
      if (w.aliases.inserts.length) {
        const { error } = await svc.from("college_major_aliases").upsert(
          w.aliases.inserts.map((a) => ({
            college_id: collegeId,
            local_name: a.localName,
            name_key: aliasKey(a.localName),
            cip_code: a.cipCode,
            quote: a.quote,
            source_url: a.sourceUrl,
            active: true,
            first_seen_at: w.at,
            last_seen_at: w.at,
          })),
          // A row written between the read and this insert keeps its code (ignoreDuplicates): never a correction lost.
          { onConflict: "college_id,name_key", ignoreDuplicates: true }
        );
        if (error) fail("college_major_aliases", error.message);
      }
      for (const u of w.aliases.updates) {
        const fields: Row = { local_name: u.found.localName, quote: u.found.quote, source_url: u.found.sourceUrl, last_seen_at: w.at, active: true };
        let q = svc.from("college_major_aliases").update(u.keepCip ? fields : { ...fields, cip_code: u.found.cipCode }).eq("id", u.id).eq("college_id", collegeId);
        // A counselor may correct the row while the run is going: the code is written only where none is recorded.
        if (!u.keepCip) q = q.is("corrected_at", null);
        const { error } = await q;
        if (error) fail("college_major_aliases", error.message);
      }
      for (let i = 0; i < w.pages.length; i += CHUNK) {
        const rows = w.pages.slice(i, i + CHUNK).map((p) => ({
          college_id: collegeId,
          url: p.url,
          content_hash: p.hash,
          text_chars: p.chars,
          fetched_at: w.at,
          etag: p.etag,
          last_modified: p.lastModified,
          title: p.title ? p.title.slice(0, 500) : null,
          relevance: p.relevance,
          kept: p.kept,
          ...(p.extracted ? { extracted_hash: p.hash } : {}),
        }));
        // Rows with and without extracted_hash go separately: an upsert's columns are the union, and a missing key
        // would be written as null, losing the hash a page was last extracted at.
        for (const part of [rows.filter((r) => "extracted_hash" in r), rows.filter((r) => !("extracted_hash" in r))]) {
          if (!part.length) continue;
          const { error } = await svc.from("college_crawl_pages").upsert(part, { onConflict: "college_id,url", defaultToNull: false });
          if (error) fail("college_crawl_pages", error.message);
        }
      }
      for (let i = 0; i < w.notModified.length; i += CHUNK) {
        const { error } = await svc.from("college_crawl_pages").update({ fetched_at: w.at }).eq("college_id", collegeId).in("url", w.notModified.slice(i, i + CHUNK));
        if (error) fail("college_crawl_pages", error.message);
      }
      const cutoff = new Date(Date.parse(w.at) - PAGE_RETENTION_DAYS * 86_400_000).toISOString();
      const pruned = await svc.from("college_crawl_pages").delete().eq("college_id", collegeId).lt("fetched_at", cutoff);
      if (pruned.error) fail("college_crawl_pages", pruned.error.message);
    },

    async recordStatus(collegeId, s) {
      if (s.status === "stopped" || s.status === "dry-run") return;
      const { error } = await svc.from("college_crawl_status").upsert(
        {
          college_id: collegeId,
          last_crawled_at: s.at,
          last_status: s.status,
          pages_kept: s.pagesKept,
          pages_extracted: s.pagesExtracted,
          opportunities_found: s.opportunitiesFound,
          aliases_found: s.aliasesFound,
          low_yield: s.lowYield ? s.lowYield.slice(0, 300) : null,
        },
        { onConflict: "college_id" }
      );
      if (error) fail("college_crawl_status", error.message);
    },
  };
}

// ---- Which colleges --------------------------------------------------------------------------

/**
 * How old a college's last crawl must be before it is due again: weekly in spring and summer (March-August, when
 * programs and deadlines change), monthly otherwise (spec "Refresh"). A day less than the cron's period, so a
 * college crawled late in one run is due in the next.
 */
export function dueAfterDays(now: Date): number {
  const m = now.getUTCMonth();
  return m >= 2 && m <= 7 ? 6 : 27;
}

/**
 * The queue, in order: (1) colleges on any student's list that crawl v2 has never run on (no college_crawl_status
 * line; spec: a college a counselor adds with no data joins the queue), most-listed first; (2) colleges whose last
 * crawl is older than `dueAfterDays`, oldest first. Pure: handed the lists and the status lines.
 */
export function pickQueue(
  listed: CollegeInput[],
  status: Array<{ college_id: string; last_crawled_at: string }>,
  catalog: Map<string, CollegeInput>,
  o: { max: number; now: Date }
): { colleges: CollegeInput[]; queued: number; due: number } {
  const crawled = new Map(status.map((s) => [s.college_id, Date.parse(s.last_crawled_at)]));
  const queued = listed.filter((c) => !crawled.has(c.id));
  const cutoff = o.now.getTime() - dueAfterDays(o.now) * 86_400_000;
  const dueIds = status
    .filter((s) => Date.parse(s.last_crawled_at) < cutoff)
    .sort((a, b) => Date.parse(a.last_crawled_at) - Date.parse(b.last_crawled_at))
    .map((s) => s.college_id);
  const out: CollegeInput[] = [];
  const seen = new Set<string>();
  for (const c of queued) {
    if (out.length >= o.max) break;
    seen.add(c.id);
    out.push(c);
  }
  const queuedCount = out.length;
  for (const id of dueIds) {
    if (out.length >= o.max) break;
    const c = catalog.get(id);
    if (!c || seen.has(id)) continue;
    seen.add(id);
    out.push(c);
  }
  return { colleges: out, queued: queuedCount, due: out.length - queuedCount };
}

async function collegesByIds(svc: SupabaseClient, ids: string[]): Promise<Map<string, CollegeInput>> {
  const out = new Map<string, CollegeInput>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await svc.from("colleges").select("id, name, website").in("id", ids.slice(i, i + CHUNK));
    if (error) throw new Error(`colleges: ${error.message}`);
    for (const r of (data ?? []) as Row[]) out.set(String(r.id), { id: String(r.id), name: String(r.name), website: (r.website as string | null) ?? null });
  }
  return out;
}

async function crawlStatus(svc: SupabaseClient): Promise<Array<{ college_id: string; last_crawled_at: string }>> {
  const out: Array<{ college_id: string; last_crawled_at: string }> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await svc.from("college_crawl_status").select("college_id, last_crawled_at").order("college_id").range(from, from + 999);
    if (error) throw new Error(`college_crawl_status: ${error.message}`);
    out.push(...((data ?? []) as Row[]).map((r) => ({ college_id: String(r.college_id), last_crawled_at: String(r.last_crawled_at) })));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function missingSchema(svc: SupabaseClient): Promise<string | null> {
  const checks = await Promise.all([
    svc.from("college_crawl_pages").select("extracted_hash").limit(0),
    svc.from("college_feature_values").select("college_id").limit(0),
    svc.from("college_major_aliases").select("id").limit(0),
    svc.from("college_crawl_status").select("college_id").limit(0),
    svc.from("college_opportunities").select("missed_runs, crawler").limit(0),
  ]);
  return checks.some((c) => c.error) ? `Apply ${MIGRATIONS} first.` : null;
}

// ---- The job ---------------------------------------------------------------------------------

export type CrawlV2JobOptions = V2Options & {
  /** These catalog ids, in this order; else the queue (`pickQueue`). */
  collegeIds?: string[];
  maxColleges: number;
  concurrency?: number;
};

export type CrawlV2JobOutcome =
  | { ok: true; report: V2RunReport; missing: string[]; picked: { queued: number; due: number; byId: number } }
  | { ok: false; reason: "no-service-role" | "no-key" | "migration-missing" | "locked" | "lease-error" | "no-colleges"; message: string };

export async function runCrawlV2Job(
  opts: CrawlV2JobOptions,
  log: Log,
  hooks: { onCeiling?: (c: ReturnType<typeof runCeiling> & { colleges: number }) => void; onCollege?: (r: V2Report) => void } = {}
): Promise<CrawlV2JobOutcome> {
  const svc = serviceClient();
  if (!svc) return { ok: false, reason: "no-service-role", message: "SUPABASE_SERVICE_ROLE_KEY is required." };
  // A dry run makes no model call, so it runs without a key.
  if (!opts.dryRun && !hasAnthropic) return { ok: false, reason: "no-key", message: "ANTHROPIC_API_KEY is required to extract (or use --dry-run)." };
  const schema = await missingSchema(svc);
  if (schema) return { ok: false, reason: "migration-missing", message: schema };

  const holder = `${hostname()}:${process.pid}:${randomUUID()}`;
  if (!opts.dryRun) {
    const { data: acquired, error } = await svc.rpc("acquire_job_lease", { p_name: LEASE, p_holder: holder, p_ttl_seconds: LEASE_TTL_SECONDS });
    if (error) return { ok: false, reason: "lease-error", message: `The job lease couldn't be taken (${error.code ?? "error"}).` };
    if (!acquired) return { ok: false, reason: "locked", message: "Another crawl v2 run is in progress." };
  }
  try {
    let colleges: CollegeInput[];
    let missing: string[] = [];
    let picked = { queued: 0, due: 0, byId: 0 };
    if (opts.collegeIds?.length) {
      const found = await collegesByIds(svc, opts.collegeIds);
      colleges = opts.collegeIds.map((id) => found.get(id)).filter((c): c is CollegeInput => Boolean(c)).slice(0, opts.maxColleges);
      missing = opts.collegeIds.filter((id) => !found.has(id));
      picked = { queued: 0, due: 0, byId: colleges.length };
    } else {
      const listed = await topRosterColleges(svc, 2_000);
      const status = await crawlStatus(svc);
      const catalog = await collegesByIds(svc, [...new Set([...listed.map((c) => c.id), ...status.map((s) => s.college_id)])]);
      const q = pickQueue(listed, status, catalog, { max: opts.maxColleges, now: new Date() });
      colleges = q.colleges;
      picked = { queued: q.queued, due: q.due, byId: 0 };
    }
    if (!colleges.length) return { ok: false, reason: "no-colleges", message: opts.collegeIds?.length ? "None of those ids is in the catalog." : "Nothing is queued or due." };

    const price = await loadPrices(svc, log);
    hooks.onCeiling?.({ ...runCeiling(colleges.length, opts, price, FAST_MODEL), colleges: colleges.length });

    const throttle = new HostThrottle();
    const report = await runCrawlV2(
      colleges,
      {
        store: supabaseV2Store(svc),
        crawl: (college, o) =>
          crawlWide(
            college.website,
            {
              throttle,
              fetchFile: (url, kind, f) => fetchCrawlFile(url, kind, f),
              fetchPage: (url, f) => fetchSitePageConditional(url, { ...f, mainContent: true }),
              // render: the headless tier goes here when a browser is added (crawlV2Wide.ts WideFetchers.render).
            },
            o
          ),
        embed,
        extract: liveExtract(log),
        model: FAST_MODEL,
        price,
        log,
      },
      { ...opts, onCollege: hooks.onCollege }
    );
    // A dry run writes nothing at all, not even its summary.
    if (!opts.dryRun) await writeSummary(svc, report, picked, log);
    return { ok: true, report, missing, picked };
  } finally {
    if (!opts.dryRun) await svc.rpc("release_job_lease", { p_name: LEASE, p_holder: holder });
  }
}

/** The run as one ai_runs row (module college-features, input.kind "crawl-v2-summary"): catalog facts only. */
async function writeSummary(svc: SupabaseClient, report: V2RunReport, picked: { queued: number; due: number; byId: number }, log: Log): Promise<void> {
  const { error } = await svc.from("ai_runs").insert({
    actor_id: null,
    student_id: null,
    module: "college-features",
    model: report.model,
    status: report.stoppedBy ? "failed" : "succeeded",
    input: { kind: "crawl-v2-summary", dryRun: report.dryRun, options: report.options, colleges: report.colleges.length, picked },
    output: {
      totals: report.totals,
      lowYield: report.lowYield,
      stoppedBy: report.stoppedBy,
      colleges: report.colleges.map((c) => ({ ...c, relevanceSamples: undefined })),
    },
    input_tokens: report.totals.inputTokens,
    output_tokens: report.totals.outputTokens,
    latency_ms: Math.max(0, Date.parse(report.finishedAt) - Date.parse(report.startedAt)),
    error: report.stoppedBy ? report.stoppedBy.slice(0, 500) : null,
    completed_at: report.finishedAt,
  });
  if (error) log.warn({ code: error.code }, "crawl v2: summary row not written");
}
