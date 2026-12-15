/**
 * Which pages of a college's own site the college features ingest reads (lib/ingest/collegeFeatures.ts): asked of a
 * research model ONCE per college and kept in `college_page_discovery` (20261215000001). Guessing from the sitemap and
 * link words (lib/ingest/siteCrawl.ts `pickPages`) misses the pages that matter at many schools (Berkeley's research
 * office lives on its own subdomain; a co-op program sits three levels down), and a research model with web search
 * finds them. From then on the crawler reads those pages first, through its own robots.txt rules and per-host rate,
 * and the hashes in `college_source_pages` decide, as before, whether any page goes to the extraction model.
 *
 * Research runs again only when it has to (`needsDiscovery`): no row yet, a row over a year old, half or more of the
 * saved pages gone (`stale_at`), or `--rediscover`.
 *
 * The research model's word is never taken: a URL is kept only when it is on the college's own domain, the run
 * actually saw it (a search result or a fetch), it is a page rather than a file, and it is the first of its page
 * (`keepDiscovered`). The model returns addresses only; it never writes catalog text. Pure, so it is unit tested
 * without a model; collegeFeaturesRun.ts wires the call (`runSystemResearch` on the college-features budget).
 */
import type { ResearchResult } from "../anthropic.js";
import { schoolDomain } from "../catalogProposals.js";
import { HttpError } from "../errors.js";
import { pageKey, seedPageOk, type CrawlResult, type SeedReport } from "./siteCrawl.js";

/** Pages kept per college: the crawler reads at most MAX_PAGES (10) and these are tried first. */
export const MAX_DISCOVERED = 12;
/** A discovery is asked again after a year: programs move, sites are rebuilt. */
export const REDISCOVER_AFTER_DAYS = 365;
/** Half or more of the saved pages no longer answering (404/410) means the site moved: ask again next run. */
export const STALE_SHARE = 0.5;
/** Searches research may run for one college; each fetch is capped by lib/anthropic.ts. */
export const DISCOVERY_SEARCHES = 5;

export type DiscoveryRow = { urls: string[]; discovered_at: string; stale_at: string | null };

/** Whether a college's pages must be researched (again) before this run's crawl. */
export function needsDiscovery(row: DiscoveryRow | null, opts: { rediscover?: boolean; now?: Date } = {}): boolean {
  if (opts.rediscover || !row || row.stale_at) return true;
  const age = (opts.now ?? new Date()).getTime() - Date.parse(row.discovered_at);
  return !Number.isFinite(age) || age > REDISCOVER_AFTER_DAYS * 86_400_000;
}

/** Whether the seeds the crawl tried say the site moved: half or more of them gone, of at least two. */
export function seedsWentStale(seeds: number, missing: number): boolean {
  return seeds >= 2 && missing / seeds >= STALE_SHARE;
}

export const PAGE_DISCOVERY_SYSTEM = [
  "You find the pages of ONE college's own website that describe what its UNDERGRADUATES can join or use, for a college-matching catalog.",
  "Use web search and web fetch on the allowed site only. List only pages you saw in a search result or fetched.",
  "Wanted, one page each where they exist: the honors college or program; the undergraduate research office and its programs; co-op and internship programs; study abroad; centers and institutes that take undergraduates; distinctive academic programs (an open curriculum, interdisciplinary or design-your-own majors); and the pages that state class sizes, first-year housing, and the general education or core curriculum requirements.",
  "Prefer a page that describes one program in sentences, or an office's page that describes its programs, over a page that only lists links.",
  "Not wanted: news, events, people directories, admissions and financial aid, giving, athletics schedules, graduate and professional schools, programs for high school students, PDFs and other files.",
  "Answer with one JSON object and nothing after it:",
  '{"pages": [{"url": the page address exactly as you saw it, "about": a few words on what it is}]}',
  `At most ${MAX_DISCOVERED} pages, the most useful first. If you find nothing, answer {"pages": []}.`,
].join("\n");

export function pageDiscoveryQuestion(college: { name: string; website: string | null }): string {
  return [`College: ${college.name}`, `Its website: ${college.website ?? "unknown"}`, "Find its pages for undergraduates as described."].join("\n");
}

/** The URLs in the answer's JSON (`{"pages": [{"url": ...}]}`, or a bare array of those or of strings). Never throws. */
export function parsePageList(text: string): string[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1]! : text;
  const tryParse = (from: string, to: string): unknown => {
    const start = body.indexOf(from);
    const end = body.lastIndexOf(to);
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch {
      return null;
    }
  };
  const obj = tryParse("{", "}");
  const list: unknown =
    obj && typeof obj === "object" && !Array.isArray(obj) && Array.isArray((obj as { pages?: unknown }).pages)
      ? (obj as { pages: unknown[] }).pages
      : tryParse("[", "]");
  if (!Array.isArray(list)) return [];
  const urls: string[] = [];
  for (const item of list) {
    const url = typeof item === "string" ? item : item && typeof item === "object" ? (item as { url?: unknown }).url : null;
    if (typeof url === "string" && url.trim()) urls.push(url.trim());
  }
  return urls;
}

/** One page's address as a run saw it and as the model wrote it compare equal: no fragment, http or https, trailing slash. */
const seenKey = (url: string) => pageKey(url.replace(/#.*$/, "").replace(/^http:/i, "https:"));

/**
 * The research model's pages worth keeping: on the college's domain, seen in this run, a page and not a file, the
 * first address of each page, at most MAX_DISCOVERED, in the model's order. Each comes back as the run saw it.
 */
export function keepDiscovered(urls: string[], seenUrls: string[], domain: string): string[] {
  const seen = new Map<string, string>();
  for (const u of seenUrls) {
    const k = seenKey(u);
    if (k && !seen.has(k)) seen.set(k, u.replace(/#.*$/, ""));
  }
  const kept: string[] = [];
  const keys = new Set<string>();
  for (const url of urls) {
    const k = seenKey(url);
    const asSeen = k ? seen.get(k) : undefined;
    if (!k || !asSeen || keys.has(k) || !seedPageOk(asSeen, domain)) continue;
    keys.add(k);
    kept.push(asSeen);
    if (kept.length >= MAX_DISCOVERED) break;
  }
  return kept;
}

/** The research answer's text, every part in order. */
export function researchText(result: Pick<ResearchResult, "parts">): string {
  return result.parts.map((p) => p.text).join("\n");
}

// ---- Before a crawl --------------------------------------------------------------------------

export type DiscoveryDeps = {
  /** The college's saved discovery, or null. */
  read: (collegeId: string) => Promise<DiscoveryRow | null>;
  /** Replace the college's discovery with these pages (stale_at cleared). */
  save: (collegeId: string, urls: string[], model: string, at: string) => Promise<void>;
  /** Mark the saved pages stale: the next run researches the college again. */
  markStale: (collegeId: string, at: string) => Promise<void>;
  /** One research call restricted to `domain`. */
  research: (college: { name: string; website: string | null }, domain: string) => Promise<ResearchResult>;
  crawl: (website: string | null, seeds: string[]) => Promise<CrawlResult>;
  model: string;
  now?: () => Date;
  log?: { warn: (o: object, m?: string) => void };
};

/** A refusal from the AI budget gate: it ends the whole run, like the extraction's (collegeFeatures.ts). */
const isBudgetStop = (err: unknown) => err instanceof HttpError && (err.statusCode === 429 || err.code === "ai_budget_unavailable");

/**
 * The crawl with the college's research-found pages first. Researches them first when `needsDiscovery` says so
 * (a dry run researches but saves nothing; `noResearch` uses only what is saved). A research call that fails is that
 * college's note, and the crawl goes on with the saved pages, if any; a budget refusal is re-thrown so the run stops.
 * Saved pages that came back gone (`seedsWentStale`) mark the row stale, never pages research found this same run,
 * so a site that answers research but not the crawler isn't researched on every run.
 */
export async function crawlWithDiscovery(
  college: { id: string; name: string; website: string | null },
  deps: DiscoveryDeps,
  opts: { dryRun?: boolean; rediscover?: boolean; noResearch?: boolean } = {}
): Promise<CrawlResult> {
  const domain = schoolDomain(college.website);
  if (!domain) return deps.crawl(college.website, []);
  const at = (deps.now?.() ?? new Date()).toISOString();
  const row = await deps.read(college.id);
  let seeds = row?.urls ?? [];
  let report: SeedReport | null = null;

  if (!opts.noResearch && needsDiscovery(row, { rediscover: opts.rediscover, now: deps.now?.() })) {
    report = { ran: true, found: 0, seeds: 0, seedsRead: 0, seedsMissing: 0, note: null };
    try {
      const result = await deps.research(college, domain);
      report.usage = result.usage ? { model: deps.model, ...result.usage } : null;
      if (result.refused) {
        report.note = "research refused";
      } else {
        const found = keepDiscovered(parsePageList(researchText(result)), result.seenUrls, domain);
        report.found = found.length;
        if (!found.length) report.note = "research found no pages it had seen on the site";
        // An empty answer is saved too, so a college research can't help isn't asked again for a year.
        if (!opts.dryRun) await deps.save(college.id, found, deps.model, at);
        seeds = found;
      }
    } catch (err) {
      if (isBudgetStop(err)) throw err;
      deps.log?.warn({ collegeId: college.id, err: err instanceof Error ? err.message : "failed" }, "college features: page research failed");
      report.note = `research failed${seeds.length ? "; used the saved pages" : ""}`;
    }
  }

  const crawl = await deps.crawl(college.website, seeds);
  const used = crawl.research;
  const merged: SeedReport = {
    ran: report?.ran ?? false,
    found: report?.found ?? 0,
    seeds: used?.seeds ?? 0,
    seedsRead: used?.seedsRead ?? 0,
    seedsMissing: used?.seedsMissing ?? 0,
    seedsSkipped: used?.seedsSkipped ?? {},
    usage: report?.usage ?? null,
    note: report?.note ?? null,
  };
  if (!merged.ran && seedsWentStale(merged.seeds, merged.seedsMissing)) {
    merged.note = "half or more of the saved pages are gone; research runs again next time";
    if (!opts.dryRun) await deps.markStale(college.id, at);
  }
  return merged.ran || merged.seeds ? { ...crawl, research: merged } : crawl;
}
