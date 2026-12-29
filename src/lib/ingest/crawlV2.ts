/**
 * Crawl v2 (list builder v2, phase 5; spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Data pipeline"):
 * one college end to end, and a run over many.
 *
 *   1. crawl wide, no AI           lib/ingest/crawlV2Wide.ts `crawlWide` (sitemaps + internal links + last run's page
 *                                  set, robots.txt, one request a second per host, conditional fetch of pages whose
 *                                  stored text was already extracted)
 *   2. filter, free                the address filter during the crawl, then `scoreRelevance` (gte-small) >= the
 *                                  similarity floor; the best `maxExtractPages` by relevance are the college's page set
 *   3. extract, Haiku              only pages of the set whose text changed since they were last extracted (ETag /
 *                                  Last-Modified 304 first, then the content hash), PAGES_PER_CALL a call
 *                                  (lib/ingest/crawlV2Extract.ts), every item grounded with a verbatim quote
 *   4. store                       crawl v2 owns its rows and never touches v1's (review of PR #276): features ->
 *                                  `college_feature_values` with source_type 'scraped_v2' (never college_core_features
 *                                  or v1's 'scraped' row; lib/featurePrecedence.ts keeps official data on top);
 *                                  opportunities -> `college_opportunities` rows with crawler 'v2' (v1's plan: new /
 *                                  seen / missed, two misses in a row -> inactive, never deleted); aliases ->
 *                                  `college_major_aliases` (a counselor's correction is never overwritten); every page
 *                                  fetched -> `college_crawl_pages` (its own table, not v1's college_source_pages) with
 *                                  its validators, relevance and the hash it was last extracted at; the college's line
 *                                  -> `college_crawl_status`.
 *
 * A program counts a miss only when its own page was read this run and the model didn't find it there, or its page
 * answered 404/410. A page that simply wasn't reached, answered 304, or fell out of the top `maxExtractPages` is still
 * there: no miss (spec "Refresh"; review of PR #276).
 *
 * Handed its crawler, embedder, model call and store, so it is unit tested without network, model or database;
 * lib/ingest/crawlV2Run.ts wires the real ones.
 */

import { HttpError } from "../errors.js";
import type { Conditional } from "../links.js";
import {
  embeddingHash,
  embeddingText,
  isBudgetStop,
  MIN_PAGE_CHARS,
  PAGE_PROMPT_CHARS,
  planFeatures,
  planOpportunities,
  shownPages,
  storedVerdicts,
  type EmbeddedOpportunity,
  type ExistingFeature,
  type ExistingOpportunity,
  type ExtractCall,
  type ExtractUsage,
  type GroundedFeature,
  type GroundedOpportunity,
  type OpportunityPlan,
  type PriceOf,
  type ShownPage,
} from "./collegeFeatures.js";
import { buildV2Requests, groundCall, mergeGrounded, PAGES_PER_CALL, planAliases, type AliasPlan, type CallResult, type ExistingAlias, type Merged } from "./crawlV2Extract.js";
import { scoreRelevance, type WideOptions, type WideResult } from "./crawlV2Wide.js";
import { pageKey } from "./siteCrawl.js";

// ---- Options ---------------------------------------------------------------------------------

/** Pages extracted per college on the first pass (spec "Crawl budget": 60; the spec's ceiling is 200). */
export const DEFAULT_MAX_EXTRACT_PAGES = 60;
export const MAX_EXTRACT_PAGES_LIMIT = 200;
const EMBED_BATCH = 16;
/** Below this many opportunities from at least this many extracted pages, a site is flagged low-yield. */
const LOW_YIELD_OPPORTUNITIES = 3;
const LOW_YIELD_MIN_PAGES = 10;

export type V2Options = {
  dryRun?: boolean;
  /** Re-extract every page of the set, changed or not; no conditional requests. */
  force?: boolean;
  maxExtractPages: number;
  maxFetches: number;
  minSimilarity: number;
};

// ---- The store -------------------------------------------------------------------------------

/** A `college_crawl_pages` row as crawl v2 reads it. */
export type StoredPageV2 = {
  url: string;
  content_hash: string;
  extracted_hash: string | null;
  etag: string | null;
  last_modified: string | null;
  relevance: number | null;
  /** In the page set last run. */
  kept: boolean;
};

export type PageWriteV2 = {
  url: string;
  hash: string;
  chars: number;
  title: string | null;
  etag: string | null;
  lastModified: string | null;
  relevance: number | null;
  /** In the college's page set this run (passed both filters, within the cap). */
  kept: boolean;
  /** Sent to the model this run: extracted_hash becomes `hash`. */
  extracted: boolean;
};

export type V2Write = {
  at: string;
  features: GroundedFeature[];
  /** Scraped feature keys to delete (planFeatures): unknown again from this source. */
  clearedFeatures: string[];
  inserts: EmbeddedOpportunity[];
  seen: Array<{ id: string; found: EmbeddedOpportunity; reembedded: boolean; stale: boolean }>;
  missed: OpportunityPlan["missed"];
  aliases: AliasPlan;
  /** Written last: a failure before this extracts the pages again next run. */
  pages: PageWriteV2[];
  /** Pages that answered 304: only fetched_at moves. */
  notModified: string[];
};

export type CrawlStatusWrite = {
  at: string;
  status: V2Status;
  pagesKept: number;
  pagesExtracted: number;
  opportunitiesFound: number;
  aliasesFound: number;
  lowYield: string | null;
};

export type V2Store = {
  sourcePages(collegeId: string): Promise<StoredPageV2[]>;
  /** The college's crawl v2 rows only (crawler 'v2'). */
  opportunities(collegeId: string): Promise<ExistingOpportunity[]>;
  /** The college's `scraped_v2` rows in college_feature_values. */
  scrapedFeatures(collegeId: string): Promise<ExistingFeature[]>;
  aliases(collegeId: string): Promise<ExistingAlias[]>;
  save(collegeId: string, w: V2Write): Promise<void>;
  recordStatus(collegeId: string, s: CrawlStatusWrite): Promise<void>;
};

// ---- The college -----------------------------------------------------------------------------

export type CollegeInput = { id: string; name: string; website: string | null };
export type V2Status = "extracted" | "unchanged" | "no-website" | "no-pages" | "blocked" | "failed" | "stopped" | "dry-run";

export type V2Report = {
  collegeId: string;
  name: string;
  status: V2Status;
  /** Distinct addresses seen; how many passed the address filter; pages fetched with a body; 304s. */
  discovered: number;
  urlKept: number;
  pagesFetched: number;
  notModified: number;
  /** Pages at or over the similarity floor (with enough text), before the cap. */
  relevant: number;
  /** The page set: relevant pages within the cap (fetched or 304). */
  pagesKept: number;
  /** Pages sent to the model this run, and the calls they took. */
  pagesExtracted: number;
  calls: number;
  thin: number;
  featuresFound: number;
  featuresCleared: number;
  opportunitiesFound: number;
  inserted: number;
  seen: number;
  missed: number;
  deactivated: number;
  aliasesFound: number;
  aliasesInserted: number;
  inputTokens: number;
  outputTokens: number;
  /** Before extraction: the pages to extract times the price per page; null when unpriced. */
  estimatedUsd: number | null;
  /** After: the tokens spent, priced; null when unpriced or nothing ran. */
  extractionUsd: number | null;
  dropped: Merged["dropped"] | null;
  aliasDropped: Merged["aliasDropped"] | null;
  /** A few addresses dropped and kept by relevance, to tune the floor on a dry run. */
  relevanceSamples: { kept: Array<{ url: string; score: number }>; dropped: Array<{ url: string; score: number }> };
  lowYield: string | null;
  note: string | null;
};

export type V2Deps = {
  store: V2Store;
  crawl: (college: CollegeInput, opts: WideOptions) => Promise<WideResult>;
  embed: (texts: string[]) => Promise<number[][]>;
  extract: ExtractCall;
  model: string;
  /** Prices from private.ai_prices; null prints "unpriced". */
  price: PriceOf | null;
  now?: () => Date;
  log?: { warn: (o: object, m?: string) => void };
};

function emptyReport(c: CollegeInput, status: V2Status): V2Report {
  return {
    collegeId: c.id,
    name: c.name,
    status,
    discovered: 0,
    urlKept: 0,
    pagesFetched: 0,
    notModified: 0,
    relevant: 0,
    pagesKept: 0,
    pagesExtracted: 0,
    calls: 0,
    thin: 0,
    featuresFound: 0,
    featuresCleared: 0,
    opportunitiesFound: 0,
    inserted: 0,
    seen: 0,
    missed: 0,
    deactivated: 0,
    aliasesFound: 0,
    aliasesInserted: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedUsd: null,
    extractionUsd: null,
    dropped: null,
    aliasDropped: null,
    relevanceSamples: { kept: [], dropped: [] },
    lowYield: null,
    note: null,
  };
}

// ---- Cost ------------------------------------------------------------------------------------

/** Rough tokens for the estimate: a page is cut to PAGE_PROMPT_CHARS (~4 characters a token), plus the rules and the answer. */
export const EST_INPUT_TOKENS_PER_PAGE = Math.ceil(PAGE_PROMPT_CHARS / 4);
export const EST_SYSTEM_TOKENS_PER_CALL = 2_500;
export const EST_OUTPUT_TOKENS_PER_CALL = 4_000;

/** Estimated dollars to extract `pages` pages (calls of PAGES_PER_CALL) at the model's price; null when unpriced. */
export function estimateExtractionUsd(pages: number, price: PriceOf | null, model: string): number | null {
  if (!price) return null;
  if (pages <= 0) return 0;
  const calls = Math.ceil(pages / PAGES_PER_CALL);
  const usd = price(model, {
    input: pages * EST_INPUT_TOKENS_PER_PAGE + calls * EST_SYSTEM_TOKENS_PER_CALL,
    output: calls * EST_OUTPUT_TOKENS_PER_CALL,
    cacheRead: 0,
    cacheWrite: 0,
  });
  return usd === null ? null : Math.round(usd * 10_000) / 10_000;
}

/** The run's ceiling before anything is fetched: every college extracting its full cap. */
export function runCeiling(colleges: number, o: Pick<V2Options, "maxExtractPages">, price: PriceOf | null, model: string) {
  const pages = colleges * o.maxExtractPages;
  return { pages, calls: colleges * Math.ceil(o.maxExtractPages / PAGES_PER_CALL), usd: estimateExtractionUsd(pages, price, model) };
}

// ---- Low yield -------------------------------------------------------------------------------

/** Why a college's yield is low, if it is (spec: "flags low-yield sites"). */
export function lowYieldV2(r: V2Report): string | null {
  if (r.status === "no-pages") {
    if (r.urlKept === 0) return `no address passed the filter (${r.discovered} seen; sitemap missing or menus drawn by JavaScript?)`;
    return "no page looked like a program or opportunity (relevance floor)";
  }
  if (r.pagesFetched > 0 && r.thin / r.pagesFetched > 0.5) return "most pages have almost no text (likely drawn by JavaScript; no headless tier wired)";
  if (r.status === "extracted" && r.featuresFound + r.opportunitiesFound + r.aliasesFound === 0) return "the model found nothing the pages support";
  if (r.status === "extracted" && r.pagesExtracted >= LOW_YIELD_MIN_PAGES && r.opportunitiesFound < LOW_YIELD_OPPORTUNITIES) {
    return `only ${r.opportunitiesFound} opportunities from ${r.pagesExtracted} pages`;
  }
  return null;
}

// ---- One college -----------------------------------------------------------------------------

type Candidate = { url: string; key: string; relevance: number; fetched: WideResult["pages"][number] | null };

/** One college, end to end. A budget refusal is re-thrown so the run can stop; anything else is a failed report. */
export async function processCollegeV2(college: CollegeInput, deps: V2Deps, opts: V2Options): Promise<V2Report> {
  const report = emptyReport(college, "extracted");
  const fail = (note: string): V2Report => ({ ...report, status: "failed", note: note.slice(0, 200) });
  const at = (deps.now?.() ?? new Date()).toISOString();

  // Validators and hashes from the last run.
  let stored: StoredPageV2[];
  try {
    stored = await deps.store.sourcePages(college.id);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "store read failed");
  }
  const storedByKey = new Map(stored.map((s) => [pageKey(s.url) ?? s.url, s]));
  const known = new Map<string, Conditional>();
  if (!opts.force) {
    // Validators only for a page whose stored text is the text it was last extracted at: a page that changed while
    // outside the cap (stored hash moved, never extracted) is fetched in full, or a 304 would pin its old extraction.
    for (const [k, s] of storedByKey) {
      if ((s.etag || s.last_modified) && s.extracted_hash && s.extracted_hash === s.content_hash) known.set(k, { etag: s.etag, lastModified: s.last_modified });
    }
  }
  const seeds = stored.filter((s) => s.kept).map((s) => s.url);

  let wide: WideResult;
  try {
    wide = await deps.crawl(college, { maxFetches: opts.maxFetches, known, seeds });
  } catch (err) {
    return fail(err instanceof Error ? err.message : "crawl failed");
  }
  report.discovered = wide.discovered;
  report.urlKept = wide.urlKept;
  report.pagesFetched = wide.pages.length;
  report.notModified = wide.notModified.length;
  report.thin = wide.thin;
  if (wide.stop === "no-website") return { ...report, status: "no-website", note: "no website on file" };
  if (wide.stop) {
    return { ...report, status: "blocked", note: wide.stop === "crawl-delay" ? "robots.txt asks for too long a crawl delay" : wide.robots === "unreadable" ? "robots.txt couldn't be read" : "robots.txt disallows the site" };
  }

  // Stage 2b: relevance of what was fetched; a 304 page keeps the score it had.
  let scores: number[];
  try {
    scores = await scoreRelevance(wide.pages, deps.embed);
  } catch (err) {
    return fail(`relevance embedding failed: ${err instanceof Error ? err.message : "unknown"}`);
  }
  const candidates: Candidate[] = [];
  wide.pages.forEach((p, i) => {
    const key = pageKey(p.url);
    if (!key) return;
    const relevance = scores[i]!;
    const sample = { url: p.url, score: relevance };
    if (p.chars >= MIN_PAGE_CHARS && relevance >= opts.minSimilarity) {
      candidates.push({ url: p.url, key, relevance, fetched: p });
      if (report.relevanceSamples.kept.length < 3) report.relevanceSamples.kept.push(sample);
    } else if (report.relevanceSamples.dropped.length < 3 && p.chars >= MIN_PAGE_CHARS) {
      report.relevanceSamples.dropped.push(sample);
    }
  });
  for (const url of wide.notModified) {
    const key = pageKey(url);
    const s = key ? storedByKey.get(key) : undefined;
    // Kept before (extracted at least once) and still over the floor.
    if (key && s && s.extracted_hash && (s.relevance ?? 0) >= opts.minSimilarity) candidates.push({ url, key, relevance: s.relevance ?? 0, fetched: null });
  }
  report.relevant = candidates.length;
  candidates.sort((a, b) => b.relevance - a.relevance || a.url.length - b.url.length);
  const maxExtract = Math.max(1, Math.min(opts.maxExtractPages, MAX_EXTRACT_PAGES_LIMIT));
  const kept = candidates.slice(0, maxExtract);
  report.pagesKept = kept.length;
  const keptKeys = new Set(kept.map((c) => c.key));

  // Stage 3: only kept pages whose text changed since they were last extracted.
  const changed = kept.filter((c) => c.fetched && (opts.force || storedByKey.get(c.key)?.extracted_hash !== c.fetched.hash));
  const shown: ShownPage[] = shownPages(changed.map((c) => ({ url: c.fetched!.url, text: c.fetched!.text })));
  const requests = buildV2Requests(college, shown, deps.model);
  report.pagesExtracted = shown.length;
  report.calls = requests.length;
  report.estimatedUsd = estimateExtractionUsd(shown.length, deps.price, deps.model);

  const relevanceByKey = new Map(wide.pages.map((p, i) => [pageKey(p.url) ?? p.url, scores[i]!]));
  const extractedKeys = new Set(shown.map((s) => pageKey(s.url) ?? s.url));
  const pageWrites: PageWriteV2[] = wide.pages.map((p) => {
    const k = pageKey(p.url) ?? p.url;
    return {
      url: p.url,
      hash: p.hash,
      chars: p.chars,
      title: p.title,
      etag: p.etag,
      lastModified: p.lastModified,
      relevance: relevanceByKey.get(k) ?? null,
      kept: keptKeys.has(k),
      extracted: extractedKeys.has(k),
    };
  });
  // Pages that answered 404/410: their programs count a miss like a page read without them.
  const goneKeys = new Set(wide.gone.map((u) => pageKey(u)).filter((k): k is string => Boolean(k)));

  if (!kept.length) {
    report.status = "no-pages";
    report.note = `${wide.urlKept} addresses passed the filter, ${wide.pages.length} fetched, none over the relevance floor`;
    report.lowYield = lowYieldV2(report);
    if (opts.dryRun) return { ...report, status: "dry-run", note: `${report.note} (dry run)` };
    try {
      // Only a gone page (404/410) costs a program a miss here; nothing was read.
      const plan = goneKeys.size ? planOpportunities(await deps.store.opportunities(college.id), [], goneKeys, [], null) : null;
      if (plan) countMissed(report, plan);
      await deps.store.save(college.id, { ...emptyWrite(at, pageWrites, wide.notModified), missed: plan?.missed ?? [] });
    } catch (err) {
      return fail(err instanceof Error ? err.message : "store failed");
    }
    return report;
  }

  if (opts.dryRun) {
    report.status = "dry-run";
    report.note = requests.length ? `would extract ${shown.length} pages in ${requests.length} calls` : "no page changed since it was last extracted";
    report.lowYield = lowYieldV2({ ...report, status: requests.length ? "extracted" : "unchanged" });
    return report;
  }

  let existing: ExistingOpportunity[];
  try {
    existing = await deps.store.opportunities(college.id);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "store read failed");
  }

  if (!requests.length) {
    // Nothing changed: stored rows are still checked against the name rules and the page set (v1's cleanup).
    report.status = "unchanged";
    report.note = "no page of the set changed since it was last extracted";
    const plan = planOpportunities(existing, [], goneKeys, storedVerdicts(existing, college.name), null);
    countMissed(report, plan);
    try {
      await deps.store.save(college.id, { ...emptyWrite(at, pageWrites, wide.notModified), missed: plan.missed });
    } catch (err) {
      return fail(err instanceof Error ? err.message : "store failed");
    }
    report.lowYield = lowYieldV2(report);
    return report;
  }

  // The calls, best pages first. Any failure but the budget fails the college and writes nothing.
  const calls: CallResult[] = [];
  for (const call of requests) {
    let answer: { raw: unknown; usage: ExtractUsage | null };
    try {
      answer = await deps.extract(call.request);
    } catch (err) {
      if (isBudgetStop(err)) throw err;
      return fail(err instanceof Error ? err.message : "model call failed");
    }
    report.inputTokens += answer.usage?.inputTokens ?? 0;
    report.outputTokens += answer.usage?.outputTokens ?? 0;
    const raw = answer.raw as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.core_features) || !Array.isArray(raw.opportunities)) {
      return fail("the model's answer wasn't in the expected shape");
    }
    calls.push(groundCall(answer.raw, call.pages, college.name));
  }
  if (deps.price && report.inputTokens + report.outputTokens > 0) {
    const usd = deps.price(deps.model, { input: report.inputTokens, output: report.outputTokens, cacheRead: 0, cacheWrite: 0 });
    report.extractionUsd = usd === null ? null : Math.round(usd * 10_000) / 10_000;
  }

  const merged = mergeGrounded(calls);
  report.dropped = merged.dropped;
  report.aliasDropped = merged.aliasDropped;
  report.featuresFound = merged.features.length;
  report.opportunitiesFound = merged.opportunities.length;
  report.aliasesFound = merged.aliases.length;

  try {
    const readKeys = extractedKeys;
    const clearedFeatures = planFeatures(await deps.store.scrapedFeatures(college.id), merged.features, readKeys);
    report.featuresCleared = clearedFeatures.length;
    const verdicts = [...merged.notForUndergraduates, ...storedVerdicts(existing, college.name)];
    // No page set (null): absence from this run's set is never a miss, only a page read without it, or gone.
    const plan = planOpportunities(existing, merged.opportunities, new Set([...readKeys, ...goneKeys]), verdicts, null);
    report.inserted = plan.inserts.length;
    report.seen = plan.seen.length;
    countMissed(report, plan);
    const aliasPlan = planAliases(await deps.store.aliases(college.id), merged.aliases);
    report.aliasesInserted = aliasPlan.inserts.length;

    const { withVector, embedded } = await embedOpportunities(plan, deps, college.id);
    if (!embedded) report.note = "embedding failed; rows saved without vectors";
    await deps.store.save(college.id, {
      at,
      features: merged.features,
      clearedFeatures,
      inserts: plan.inserts.map(withVector),
      seen: plan.seen.map((s) => {
        const found = withVector(s.found);
        return { id: s.id, found, reembedded: s.reembed && found.embedding !== null, stale: s.reembed && found.embedding === null };
      }),
      missed: plan.missed,
      aliases: aliasPlan,
      pages: pageWrites,
      notModified: wide.notModified,
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : "store failed");
  }
  report.lowYield = lowYieldV2(report);
  return report;
}

function emptyWrite(at: string, pages: PageWriteV2[], notModified: string[]): V2Write {
  return { at, features: [], clearedFeatures: [], inserts: [], seen: [], missed: [], aliases: { inserts: [], updates: [] }, pages, notModified };
}

function countMissed(report: V2Report, plan: OpportunityPlan) {
  report.missed = plan.missed.length;
  report.deactivated = plan.missed.filter((m) => m.deactivate).length;
}

/** v1's embedding step: new or changed opportunities in batches; a failure leaves them without a vector. */
async function embedOpportunities(plan: OpportunityPlan, deps: V2Deps, collegeId: string) {
  const toEmbed = [...plan.inserts, ...plan.seen.filter((s) => s.reembed).map((s) => s.found)];
  const vectors = new Map<GroundedOpportunity, number[]>();
  let embedded = true;
  try {
    for (let i = 0; i < toEmbed.length; i += EMBED_BATCH) {
      const batch = toEmbed.slice(i, i + EMBED_BATCH);
      const out = await deps.embed(batch.map(embeddingText));
      batch.forEach((o, j) => vectors.set(o, out[j]!));
    }
  } catch (err) {
    embedded = false;
    deps.log?.warn({ collegeId, err: err instanceof Error ? err.message : "failed" }, "crawl v2: embedding failed");
  }
  const withVector = (o: GroundedOpportunity): EmbeddedOpportunity => {
    const v = vectors.get(o) ?? null;
    return { ...o, embedding: v, contentHash: v ? embeddingHash(o) : null };
  };
  return { withVector, embedded };
}

// ---- The run ---------------------------------------------------------------------------------

export type V2RunReport = {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  options: V2Options;
  model: string;
  colleges: V2Report[];
  totals: {
    colleges: number;
    extracted: number;
    unchanged: number;
    failed: number;
    pagesFetched: number;
    notModified: number;
    pagesKept: number;
    pagesExtracted: number;
    calls: number;
    featuresFound: number;
    opportunitiesFound: number;
    inserted: number;
    deactivated: number;
    aliasesFound: number;
    inputTokens: number;
    outputTokens: number;
    estimatedUsd: number | null;
    extractionUsd: number | null;
  };
  lowYield: Array<{ collegeId: string; name: string; reason: string }>;
  stoppedBy: string | null;
};

const MAX_FAILURES_IN_A_ROW = 3;

/**
 * Every college, `concurrency` at a time (the throttle is shared, so each host still gets one request a second).
 * Stops on a budget refusal or MAX_FAILURES_IN_A_ROW failures; the rest are "stopped". Each finished college's line
 * goes to `college_crawl_status` (not on a dry run).
 */
export async function runCrawlV2(
  colleges: CollegeInput[],
  deps: V2Deps,
  opts: V2Options & { concurrency?: number; onCollege?: (r: V2Report) => void }
): Promise<V2RunReport> {
  const startedAt = (deps.now?.() ?? new Date()).toISOString();
  const results: Array<V2Report | null> = colleges.map(() => null);
  let next = 0;
  let stoppedBy: string | null = null;
  let failuresInARow = 0;

  const worker = async () => {
    while (!stoppedBy && next < colleges.length) {
      const i = next++;
      const college = colleges[i]!;
      let r: V2Report;
      try {
        r = await processCollegeV2(college, deps, opts);
      } catch (err) {
        stoppedBy = err instanceof HttpError && err.statusCode === 429 ? `the AI budget refused the call (${err.message})` : err instanceof Error ? err.message : "stopped";
        results[i] = { ...emptyReport(college, "stopped"), note: stoppedBy };
        continue;
      }
      results[i] = r;
      failuresInARow = r.status === "failed" ? failuresInARow + 1 : 0;
      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) stoppedBy = `${MAX_FAILURES_IN_A_ROW} colleges failed in a row (last: ${r.note ?? "unknown"})`;
      if (!opts.dryRun && r.status !== "stopped") {
        try {
          await deps.store.recordStatus(college.id, {
            at: (deps.now?.() ?? new Date()).toISOString(),
            status: r.status,
            pagesKept: r.pagesKept,
            pagesExtracted: r.pagesExtracted,
            opportunitiesFound: r.opportunitiesFound,
            aliasesFound: r.aliasesFound,
            lowYield: r.lowYield,
          });
        } catch (err) {
          deps.log?.warn({ collegeId: college.id, err: err instanceof Error ? err.message : "failed" }, "crawl v2: status not recorded");
        }
      }
      opts.onCollege?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 3, 8)) }, worker));

  const reports = results.map((r, i) => r ?? { ...emptyReport(colleges[i]!, "stopped"), note: stoppedBy });
  const sum = (f: (r: V2Report) => number) => reports.reduce((n, r) => n + f(r), 0);
  const sumUsd = (f: (r: V2Report) => number | null) => {
    const vals = reports.map(f).filter((v): v is number => v !== null);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) * 10_000) / 10_000 : null;
  };
  const { dryRun, force, maxExtractPages, maxFetches, minSimilarity } = opts;
  return {
    startedAt,
    finishedAt: (deps.now?.() ?? new Date()).toISOString(),
    dryRun: Boolean(dryRun),
    options: { dryRun: Boolean(dryRun), force: Boolean(force), maxExtractPages, maxFetches, minSimilarity },
    model: deps.model,
    colleges: reports,
    totals: {
      colleges: reports.length,
      extracted: reports.filter((r) => r.status === "extracted").length,
      unchanged: reports.filter((r) => r.status === "unchanged").length,
      failed: reports.filter((r) => r.status === "failed").length,
      pagesFetched: sum((r) => r.pagesFetched),
      notModified: sum((r) => r.notModified),
      pagesKept: sum((r) => r.pagesKept),
      pagesExtracted: sum((r) => r.pagesExtracted),
      calls: sum((r) => r.calls),
      featuresFound: sum((r) => r.featuresFound),
      opportunitiesFound: sum((r) => r.opportunitiesFound),
      inserted: sum((r) => r.inserted),
      deactivated: sum((r) => r.deactivated),
      aliasesFound: sum((r) => r.aliasesFound),
      inputTokens: sum((r) => r.inputTokens),
      outputTokens: sum((r) => r.outputTokens),
      estimatedUsd: sumUsd((r) => r.estimatedUsd),
      extractionUsd: sumUsd((r) => r.extractionUsd),
    },
    lowYield: reports.filter((r) => r.lowYield).map((r) => ({ collegeId: r.collegeId, name: r.name, reason: r.lowYield! })),
    stoppedBy,
  };
}

// ---- The printed report ----------------------------------------------------------------------

const usd = (n: number | null) => (n === null ? "unpriced" : `$${n.toFixed(n < 1 ? 3 : 2)}`);

/** One college's yield line (spec: "Each run reports yield per college"). */
export function formatCollegeLine(r: V2Report): string {
  return (
    `  ${r.status.padEnd(10)} ${r.name}: ${r.discovered} addresses, ${r.urlKept} past the filter, ${r.pagesFetched} fetched` +
    `${r.notModified ? ` (+${r.notModified} unchanged, 304)` : ""}, ${r.relevant} relevant, ${r.pagesKept} kept, ${r.pagesExtracted} extracted in ${r.calls} calls` +
    ` -> ${r.featuresFound} features, ${r.opportunitiesFound} opportunities (${r.inserted} new, ${r.deactivated} off), ${r.aliasesFound} major names` +
    `; est. ${usd(r.estimatedUsd)}${r.extractionUsd !== null ? `, spent ${usd(r.extractionUsd)}` : ""}` +
    `${r.thin ? `; ${r.thin} thin pages` : ""}${r.note ? ` (${r.note})` : ""}${r.lowYield ? ` [LOW YIELD: ${r.lowYield}]` : ""}`
  );
}

export function formatV2Report(r: V2RunReport): string {
  const t = r.totals;
  const lines = [
    `Crawl v2 ${r.dryRun ? "(dry run) " : ""}${r.startedAt} -> ${r.finishedAt}, model ${r.model}`,
    `Options: up to ${r.options.maxExtractPages} extracted pages and ${r.options.maxFetches} fetches a college, relevance floor ${r.options.minSimilarity}${r.options.force ? ", forced" : ""}`,
    `Colleges: ${t.colleges} (${t.extracted} extracted, ${t.unchanged} unchanged, ${t.failed} failed)`,
    `Pages: ${t.pagesFetched} fetched, ${t.notModified} unchanged (304), ${t.pagesKept} kept, ${t.pagesExtracted} ${r.dryRun ? "to extract" : "extracted"} in ${t.calls} calls`,
    `Found: ${t.featuresFound} features, ${t.opportunitiesFound} opportunities (${t.inserted} new, ${t.deactivated} switched off), ${t.aliasesFound} major names`,
    `Tokens: ${t.inputTokens} in, ${t.outputTokens} out; estimated ${usd(t.estimatedUsd)}${r.dryRun ? "" : `, spent ${usd(t.extractionUsd)}`}`,
  ];
  if (r.lowYield.length) {
    lines.push(`Low-yield sites (${r.lowYield.length}):`);
    for (const l of r.lowYield) lines.push(`  ${l.name}: ${l.reason}`);
  }
  if (r.stoppedBy) lines.push(`Stopped early: ${r.stoppedBy}`);
  return lines.join("\n");
}
