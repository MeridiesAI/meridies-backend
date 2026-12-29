/**
 * Crawl v2, stages 1 and 2 (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Data pipeline" -> "Crawl: three
 * stages"): crawl a college's site wide with no AI, then filter for free.
 *
 *   1. Crawl wide. Every page address from the sitemaps (robots.txt's Sitemap lines, else /sitemap.xml; up to
 *      MAX_CHILD_SITEMAPS children of an index) and from the internal links of every page read, starting at the home
 *      page. Own domain only, robots.txt respected, one request a second per host: every request and redirect hop goes
 *      through lib/ingest/siteCrawl.ts `siteAccess` (the same guard as the v1 crawl). At most `maxFetches` pages are
 *      fetched per college. Fetch is tiered: a plain fetch first; a page that comes back with less than
 *      THIN_PAGE_CHARS of text goes to `render` (a headless browser) when one is wired. None is in this repo yet, so
 *      thin pages are counted (`thin`) and kept as they are; plug a renderer into `WideDeps.render` to turn it on.
 *      A page the last run stored validators for is fetched conditionally (If-None-Match / If-Modified-Since); a 304 is
 *      `notModified`, costs no body, and is not re-extracted. Last run's page set comes back as `seeds`, so a page is
 *      re-checked even when the page that linked to it answered 304. A 404/410 is `gone`.
 *   2. Filter. Only addresses that pass `urlVerdict` are fetched at all (besides the home page): a path word from
 *      INCLUDE_WORDS (programs, centers, institutes, research, fellowships, scholars...) and none from EXCLUDE_WORDS
 *      (news, events, scores, directories, people...). Then `scoreRelevance` compares each fetched page's title and
 *      first paragraph with RELEVANCE_ANCHOR using gte-small (lib/embeddings.ts, in process, free).
 *
 * Handed its fetchers, throttle and embedder, so it is unit tested on fixture HTML with no network.
 */

import { onSchoolDomain, schoolDomain } from "../catalogProposals.js";
import { asciiLower } from "../linearText.js";
import type { BeforeRequest, ConditionalSitePage, Conditional, SitePage } from "../links.js";
import {
  cleanPageText,
  codeOf,
  contentHash,
  CrawlRefusal,
  HostThrottle,
  pageKey,
  parseSitemap,
  pickChildSitemaps,
  robotsAllows,
  siteAccess,
  type CrawlFetchers,
  type CrawlResult,
} from "./siteCrawl.js";

// ---- Limits ----------------------------------------------------------------------------------

/** Pages fetched per college in stage 1 (one a second: five minutes at most per college). */
export const DEFAULT_MAX_FETCHES = 300;
export const MAX_FETCHES_LIMIT = 2_000;
/** Children of a sitemap index read (v1 reads 3). */
export const MAX_CHILD_SITEMAPS = 10;
const MAX_ROOT_SITEMAPS = 3;
const MAX_SITEMAP_URLS = 50_000;
/** Links followed this many steps from the home page or a sitemap page at most. */
export const MAX_LINK_DEPTH = 3;
/** Below this much text, a page is probably drawn by JavaScript: the headless tier's job when there is one. */
export const THIN_PAGE_CHARS = 500;
/** The first paragraph's length cap, for the relevance check (gte-small reads about 400 words; this is far less). */
export const LEAD_CHARS = 400;
const MAX_URL_CHARS = 500;
const MAX_QUERY_CHARS = 30;

/** What a page has to resemble to be worth a model's time (spec, stage 2). */
export const RELEVANCE_ANCHOR = "an academic program or opportunity students can join";
/**
 * The cosine (gte-small, unit vectors) a page's title and first paragraph must reach. A starting point, not a fitted
 * number: run `--dry-run` on a few colleges and read the kept/dropped samples in the report before changing it.
 */
export const DEFAULT_MIN_SIMILARITY = 0.8;

// ---- Stage 2a: the address filter ------------------------------------------------------------

/** Path words that make an address worth fetching (spec: /programs/, /centers/, /institutes/, /research/, /fellowships/, /scholars/). */
export const INCLUDE_WORDS = new Set([
  "program", "programs", "programme", "programmes", "major", "majors", "minor", "minors", "academics", "academic",
  "department", "departments", "degree", "degrees", "center", "centers", "centre", "centres", "institute", "institutes",
  "research", "fellowship", "fellowships", "scholar", "scholars", "honors", "honours", "abroad", "global",
  "internship", "internships", "coop", "experiential", "lab", "labs", "laboratory", "initiative", "initiatives",
  "opportunity", "opportunities", "undergraduate", "undergraduates", "curriculum", "concentration", "concentrations",
  "studies", "study", "school", "schools", "college", "colleges",
]);
/** Path words that rule an address out, even with an include word (spec: drop /news/, /events/, scores, directories). */
export const EXCLUDE_WORDS = new Set([
  "news", "newsroom", "event", "events", "calendar", "blog", "blogs", "story", "stories", "magazine", "press",
  "score", "scores", "schedule", "schedules", "roster", "rosters", "athletics", "sports", "directory", "directories",
  "people", "person", "profile", "profiles", "staff", "bio", "bios", "tag", "tags", "category", "categories", "author",
  "search", "archive", "archives", "login", "signin", "sso", "giving", "give", "donate", "alumni", "jobs", "employment",
  "shop", "store", "privacy", "accessibility", "policy", "policies", "video", "videos", "podcast", "podcasts", "feed",
  "rss", "apply", "admission", "admissions", "visit", "tour", "tours", "covid", "emergency", "library", "libraries",
  "graduate", "grad", "phd", "doctoral", "masters", "mba", "continuing", "extension", "precollege", "postdoc", "postdoctoral", "executive",
]);
/** Sites of a school that are its news, sport, giving or graduate schools (the label in front of its domain). */
const EXCLUDE_HOST_LABELS = new Set([
  "news", "newsroom", "giving", "alumni", "athletics", "sports", "events", "calendar", "jobs", "library", "libraries",
  "shop", "store", "blog", "press", "magazine", "grad", "graduate", "gradschool", "med", "medicine", "law", "mba",
  "online", "extension", "apply", "admissions", "admission", "my", "login", "sso", "directory",
]);
const SKIP_EXTENSIONS = /\.(?:pdf|docx?|xlsx?|pptx?|zip|jpe?g|png|gif|webp|svg|mp4|mov|mp3|xml|json|ics|rss|txt|csv)$/;

export type UrlVerdict =
  | { keep: true; weight: number }
  | { keep: false; reason: "off-domain" | "file" | "query" | "dated" | "host" | "exclude" | "no-match" | "invalid" };

/** Lower-case ASCII words of a path ("co-op" and "coop" are one word). */
function pathWords(path: string): string[] {
  return asciiLower(path)
    .replace(/co-op/g, "coop")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Whether an address is worth fetching: on the school's domain, a page (not a file), a short query string at most,
 * no year segment (dated news), no excluded subdomain, no EXCLUDE_WORDS path word, and at least one INCLUDE_WORDS
 * path word. `weight` (more include words, shallower path) orders the fetches.
 */
export function urlVerdict(url: string, domain: string): UrlVerdict {
  if (url.length > MAX_URL_CHARS) return { keep: false, reason: "invalid" };
  if (!onSchoolDomain(url, domain)) return { keep: false, reason: "off-domain" };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { keep: false, reason: "invalid" };
  }
  const path = asciiLower(u.pathname);
  if (SKIP_EXTENSIONS.test(path)) return { keep: false, reason: "file" };
  if (u.search.length > MAX_QUERY_CHARS) return { keep: false, reason: "query" };
  const segments = path.split("/").filter(Boolean);
  if (segments.some((s) => /^(?:19|20)\d\d$/.test(s))) return { keep: false, reason: "dated" };
  const hostLabels = u.hostname.toLowerCase().replace(/^www\./, "").split(".");
  const subLabels = hostLabels.slice(0, Math.max(0, hostLabels.length - domain.split(".").length));
  if (subLabels.some((l) => EXCLUDE_HOST_LABELS.has(l))) return { keep: false, reason: "host" };
  const words = pathWords(path);
  if (words.some((w) => EXCLUDE_WORDS.has(w))) return { keep: false, reason: "exclude" };
  const hits = words.filter((w) => INCLUDE_WORDS.has(w)).length;
  if (!hits) return { keep: false, reason: "no-match" };
  return { keep: true, weight: hits * 2 - Math.max(0, segments.length - 2) - (u.search ? 2 : 0) };
}

// ---- Text -----------------------------------------------------------------------------------

/**
 * A page's first paragraph: the first line of its cleaned text with at least eight words (a heading or a menu label
 * has fewer), else its first lines joined, cut to LEAD_CHARS.
 */
export function pageLead(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const para = lines.find((l) => l.split(/\s+/).length >= 8);
  return (para ?? lines.slice(0, 3).join(" ")).slice(0, LEAD_CHARS);
}

// ---- Stage 1: the wide crawl ------------------------------------------------------------------

export type WideFetchers = Pick<CrawlFetchers, "fetchFile"> & {
  /** A page's main-content text, conditionally when validators are given (lib/links.ts `fetchSitePageConditional`). */
  fetchPage: (url: string, o: { beforeRequest: BeforeRequest; conditional?: Conditional }) => Promise<ConditionalSitePage>;
  /**
   * The headless tier: re-read a thin page with a browser that runs its scripts. Not wired in this repo (no browser
   * dependency yet); when it is, it must go through `beforeRequest` like every other request.
   */
  render?: (url: string, o: { beforeRequest: BeforeRequest }) => Promise<SitePage>;
};
export type WideDeps = WideFetchers & { throttle: HostThrottle };

export type WidePage = {
  url: string;
  title: string | null;
  text: string;
  chars: number;
  hash: string;
  lead: string;
  etag: string | null;
  lastModified: string | null;
  /** Read by the headless tier (`render`). */
  rendered: boolean;
};

export type WideResult = {
  domain: string;
  robots: CrawlResult["robots"];
  stop: "no-website" | "robots" | "crawl-delay" | null;
  sitemapUrls: number;
  homeLinks: number | null;
  /** Distinct addresses seen (sitemaps and links). */
  discovered: number;
  /** Addresses that passed `urlVerdict`. */
  urlKept: number;
  /** Addresses ruled out by `urlVerdict`, by reason. */
  urlDropped: Record<string, number>;
  /** Pages fetched with a body (200). */
  pages: WidePage[];
  /** Pages that answered 304 to the validators the last run stored: unchanged, not re-read. */
  notModified: string[];
  /** Pages that answered 404 or 410: gone from the site (their programs count a miss). */
  gone: string[];
  /** Fetches that failed, by reason (robots, off-domain, not-found, error, duplicate). */
  skipped: Record<string, number>;
  /** Pages under THIN_PAGE_CHARS that no headless tier re-read. */
  thin: number;
  /** Addresses that passed the filter but weren't fetched because `maxFetches` was reached. */
  notFetched: number;
};

export type WideOptions = {
  maxFetches: number;
  /** Validators from the last run, by pageKey (college_crawl_pages.etag / last_modified). */
  known?: Map<string, Conditional>;
  /**
   * Pages the last run kept, offered again as if linked from the home page: a refresh re-checks last run's page set
   * even when the page that linked to one answers 304 (a 304 has no body, so no links to follow) or the frontier's
   * order changed.
   */
  seeds?: string[];
};

/** The college's home page as a URL, or null. */
function siteBase(website: string): URL | null {
  try {
    const u = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`);
    u.hash = "";
    return u;
  } catch {
    return null;
  }
}

type Frontier = { url: string; key: string; weight: number; depth: number };

/**
 * Stage 1 for one college. Never throws for a site's failures: what couldn't be read is counted in `skipped`, or
 * named in `stop` when the home host's robots.txt keeps us out.
 */
export async function crawlWide(website: string | null, deps: WideDeps, opts: WideOptions): Promise<WideResult> {
  const domain = schoolDomain(website);
  const base = website ? siteBase(website) : null;
  const result: WideResult = {
    domain: domain ?? "",
    robots: "missing",
    stop: null,
    sitemapUrls: 0,
    homeLinks: null,
    discovered: 0,
    urlKept: 0,
    urlDropped: {},
    pages: [],
    notModified: [],
    gone: [],
    skipped: {},
    thin: 0,
    notFetched: 0,
  };
  if (!domain || !base) return { ...result, stop: "no-website" };
  const maxFetches = Math.max(1, Math.min(opts.maxFetches, MAX_FETCHES_LIMIT));

  const { robotsFor, guard } = siteAccess(domain, deps);
  const home = await robotsFor(base);
  result.robots = home.state;
  if (home.tooSlow) return { ...result, stop: "crawl-delay" };
  if (!robotsAllows(home.robots, base)) return { ...result, stop: "robots" };

  const bump = (rec: Record<string, number>, k: string) => {
    rec[k] = (rec[k] ?? 0) + 1;
  };
  const seen = new Set<string>();
  const frontier: Frontier[] = [];
  /** Offer an address: counted once, filtered, queued when it passes. */
  const offer = (url: string, depth: number) => {
    const key = pageKey(url);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.discovered++;
    const v = urlVerdict(url, domain);
    if (!v.keep) {
      bump(result.urlDropped, v.reason);
      return;
    }
    result.urlKept++;
    let clean = url;
    try {
      const u = new URL(url);
      u.hash = "";
      clean = u.toString();
    } catch {
      return;
    }
    frontier.push({ url: clean, key, weight: v.weight, depth });
  };

  // Sitemaps: robots.txt's, else /sitemap.xml; one level of index, up to MAX_CHILD_SITEMAPS children.
  const roots = home.robots.sitemaps.filter((s) => onSchoolDomain(s, domain)).slice(0, MAX_ROOT_SITEMAPS);
  if (!roots.length) roots.push(`${base.origin}/sitemap.xml`);
  let sitemapUrls = 0;
  for (const root of roots) {
    if (sitemapUrls >= MAX_SITEMAP_URLS) break;
    try {
      const f = await deps.fetchFile(root, "sitemap", { beforeRequest: guard });
      const parsed = parseSitemap(f.text);
      const add = (urls: string[]) => {
        for (const u of urls) {
          if (sitemapUrls >= MAX_SITEMAP_URLS) break;
          sitemapUrls++;
          offer(u, 0);
        }
      };
      if (parsed.kind !== "index") {
        add(parsed.urls);
        continue;
      }
      for (const child of pickChildSitemaps(parsed.urls, domain, MAX_CHILD_SITEMAPS)) {
        if (sitemapUrls >= MAX_SITEMAP_URLS) break;
        try {
          const c = await deps.fetchFile(child, "sitemap", { beforeRequest: guard });
          add(parseSitemap(c.text).urls);
        } catch {
          // A missing child sitemap only means fewer addresses.
        }
      }
    } catch {
      // No sitemap: the links are next.
    }
  }
  result.sitemapUrls = sitemapUrls;
  for (const u of opts.seeds ?? []) if (onSchoolDomain(u, domain)) offer(u, 1);

  const reasonOf = (err: unknown) =>
    err instanceof CrawlRefusal ? err.reason : codeOf(err) === "link_not_found" ? "not-found" : "error";
  const readKeys = new Set<string>();
  let fetches = 0;

  /** Record a page read with a body; follow its links when it is shallow enough. */
  const take = async (page: SitePage, depth: number, v: { etag: string | null; lastModified: string | null }) => {
    let text = cleanPageText(page.text);
    let title = page.title;
    let rendered = false;
    if (text.length < THIN_PAGE_CHARS) {
      if (deps.render) {
        try {
          const r = await deps.render(page.finalUrl, { beforeRequest: guard });
          const t = cleanPageText(r.text);
          if (t.length > text.length) {
            text = t;
            title = r.title ?? title;
            rendered = true;
          }
        } catch {
          // The plain read stands.
        }
      }
      if (!rendered) result.thin++;
    }
    result.pages.push({
      url: page.finalUrl,
      title,
      text,
      chars: text.length,
      hash: contentHash(text),
      lead: pageLead(text),
      etag: v.etag,
      lastModified: v.lastModified,
      rendered,
    });
    if (depth < MAX_LINK_DEPTH) for (const l of page.links) offer(l.href, depth + 1);
  };

  // The home page: always read in full (its links seed the crawl), never extracted unless it passes the filter.
  try {
    fetches++;
    const got = await deps.fetchPage(base.toString(), { beforeRequest: guard });
    if (!got.notModified) {
      result.homeLinks = got.page.links.length;
      const k = pageKey(got.page.finalUrl);
      if (k) readKeys.add(k);
      seen.add(pageKey(base.toString()) ?? "");
      for (const l of got.page.links) offer(l.href, 1);
      // Pass the home page itself through the filter: a site whose home page is a program's page keeps it.
      if (k && urlVerdict(got.page.finalUrl, domain).keep) await take(got.page, MAX_LINK_DEPTH, { etag: got.etag, lastModified: got.lastModified });
    }
  } catch (err) {
    bump(result.skipped, `home-${reasonOf(err)}`);
  }

  // The rest, best first: more include words, then shallower, then shorter.
  while (fetches < maxFetches && frontier.length) {
    let best = 0;
    for (let i = 1; i < frontier.length; i++) {
      const a = frontier[i]!;
      const b = frontier[best]!;
      if (a.weight > b.weight || (a.weight === b.weight && (a.depth < b.depth || (a.depth === b.depth && a.url.length < b.url.length)))) best = i;
    }
    const next = frontier.splice(best, 1)[0]!;
    fetches++;
    try {
      const known = opts.known?.get(next.key);
      const got = await deps.fetchPage(next.url, { beforeRequest: guard, conditional: known });
      if (got.notModified) {
        result.notModified.push(next.url);
        readKeys.add(next.key);
        continue;
      }
      const k = pageKey(got.page.finalUrl);
      // Two links that redirect to one page are one page; a redirect off the filter's ground is not read.
      if (!k || readKeys.has(k)) {
        bump(result.skipped, "duplicate");
        continue;
      }
      readKeys.add(k);
      if (k !== next.key && !urlVerdict(got.page.finalUrl, domain).keep) {
        bump(result.skipped, "redirected-out");
        continue;
      }
      await take(got.page, next.depth, { etag: got.etag, lastModified: got.lastModified });
    } catch (err) {
      const reason = reasonOf(err);
      if (reason === "not-found") result.gone.push(next.url);
      bump(result.skipped, reason);
    }
  }
  result.notFetched = frontier.length;
  return result;
}

// ---- Stage 2b: the relevance filter -----------------------------------------------------------

const RELEVANCE_BATCH = 32;

/** What the relevance check embeds for a page: its title and first paragraph. */
export function relevanceText(p: { title: string | null; lead: string }): string {
  return [p.title ?? "", p.lead].filter(Boolean).join("\n").slice(0, LEAD_CHARS + 200);
}

/**
 * Each page's cosine similarity to RELEVANCE_ANCHOR (unit vectors, so the dot product), in input order. A page with
 * no title or lead scores 0.
 */
export async function scoreRelevance(
  pages: Array<{ title: string | null; lead: string }>,
  embed: (texts: string[]) => Promise<number[][]>
): Promise<number[]> {
  if (!pages.length) return [];
  const [anchor] = await embed([RELEVANCE_ANCHOR]);
  const out: number[] = pages.map(() => 0);
  const todo = pages.map((p, i) => ({ i, text: relevanceText(p) })).filter((x) => x.text.trim().length > 0);
  for (let s = 0; s < todo.length; s += RELEVANCE_BATCH) {
    const batch = todo.slice(s, s + RELEVANCE_BATCH);
    const vectors = await embed(batch.map((b) => b.text));
    batch.forEach((b, j) => {
      const v = vectors[j]!;
      let dot = 0;
      for (let d = 0; d < v.length; d++) dot += v[d]! * anchor![d]!;
      out[b.i] = Math.round(dot * 10_000) / 10_000;
    });
  }
  return out;
}
