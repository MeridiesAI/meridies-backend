// Crawl v2 (list builder v2, phase 5): the wide crawl and its address filter, the relevance filter, conditional
// fetches, the grounded extraction of major names, the merge, the store plan (scraped values only, corrected mappings
// kept, programs off after two misses), the cost estimate, the queue and the run. Fixture HTML, a fake clock, a fake
// embedder and a fake model: no network, no model, no database.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { HttpError } from "../../src/lib/errors.js";
import { pickFeature } from "../../src/lib/featurePrecedence.js";
import { extractLinks, extractMainText, fetchSitePageConditional, linkError, linkTesting, type SitePage } from "../../src/lib/links.js";
import type { ExtractionRequest, ExistingOpportunity, PriceOf } from "../../src/lib/ingest/collegeFeatures.js";
import {
  DEFAULT_MAX_EXTRACT_PAGES,
  estimateExtractionUsd,
  formatV2Report,
  lowYieldV2,
  processCollegeV2,
  runCeiling,
  runCrawlV2,
  type StoredPageV2,
  type V2Deps,
  type V2Options,
  type V2Store,
  type V2Write,
  type CrawlStatusWrite,
} from "../../src/lib/ingest/crawlV2.js";
import {
  aliasKey,
  buildV2Requests,
  cipGroupOf,
  groundAliases,
  mergeGrounded,
  groundCall,
  PAGES_PER_CALL,
  planAliases,
  type ExistingAlias,
} from "../../src/lib/ingest/crawlV2Extract.js";
import { dueAfterDays, pickQueue, supabaseV2Store } from "../../src/lib/ingest/crawlV2Run.js";
import { crawlWide, pageLead, scoreRelevance, urlVerdict, RELEVANCE_ANCHOR, type WideDeps, type WideOptions, type WideResult } from "../../src/lib/ingest/crawlV2Wide.js";
import { HostThrottle, pageKey } from "../../src/lib/ingest/siteCrawl.js";

const DOMAIN = "example.edu";
const HOME = "https://www.example.edu/";

// ---- The address filter ------------------------------------------------------------------------

test("the address filter keeps programs, centers, institutes, research, fellowships and scholars, and drops news, events, scores, directories", () => {
  for (const url of [
    "https://www.example.edu/programs/marine-biology",
    "https://www.example.edu/centers/ocean-studies",
    "https://www.example.edu/institutes/data",
    "https://research.example.edu/undergraduate-research",
    "https://www.example.edu/fellowships",
    "https://www.example.edu/scholars/presidential",
    "https://www.example.edu/academics/co-op",
  ]) {
    assert.equal(urlVerdict(url, DOMAIN).keep, true, url);
  }
  const reason = (url: string) => {
    const v = urlVerdict(url, DOMAIN);
    return v.keep ? "keep" : v.reason;
  };
  assert.equal(reason("https://www.example.edu/news/research-award"), "exclude");
  assert.equal(reason("https://www.example.edu/events/programs-fair"), "exclude");
  assert.equal(reason("https://www.example.edu/athletics/scores"), "exclude");
  assert.equal(reason("https://www.example.edu/directory/programs"), "exclude");
  assert.equal(reason("https://www.example.edu/people/research-staff"), "exclude");
  assert.equal(reason("https://news.example.edu/programs/x"), "host");
  assert.equal(reason("https://www.example.edu/2024/programs"), "dated");
  assert.equal(reason("https://www.example.edu/programs/brochure.pdf"), "file");
  assert.equal(reason("https://www.other.edu/programs"), "off-domain");
  assert.equal(reason("https://www.example.edu/about/history"), "no-match");
  // Graduate-only paths are out; a pre-law track page stays.
  assert.equal(reason("https://www.example.edu/graduate/programs"), "exclude");
  assert.equal(reason("https://www.example.edu/programs/pre-law"), "keep");
});

test("a page's lead is its first real paragraph, not a heading", () => {
  assert.equal(pageLead("Honors College\nThe Honors College offers small seminars and a senior thesis to undergraduates.\nMore"), "The Honors College offers small seminars and a senior thesis to undergraduates.");
  assert.equal(pageLead("Short\nAlso short"), "Short Also short");
});

// ---- The wide crawl on a fake site ---------------------------------------------------------------

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), at: () => t };
}

const para = (s: string) => `<p>${s} ${"Undergraduates join it every year and work closely with faculty mentors on real projects. ".repeat(6)}</p>`;
const html = (title: string, body: string, links: string[] = []) =>
  `<html><head><title>${title}</title></head><body><nav><a href="/">Home</a></nav><main><h1>${title}</h1>${body}${links.map((l) => `<a href="${l}">${l}</a>`).join(" ")}</main></body></html>`;

const PAGES: Record<string, string> = {
  [HOME]: html("Example University", para("Welcome to Example University."), ["/programs/", "/news/today", "https://other.edu/programs/x", "/private/programs"]),
  "https://www.example.edu/programs/": html("Programs", para("Our programs for undergraduates."), ["/programs/marine-biology", "/centers/ocean"]),
  "https://www.example.edu/programs/marine-biology": html("Marine Biology Program", para("The Marine Biology Program sends students to sea.")),
  "https://www.example.edu/centers/ocean": html("Ocean Center", para("The Ocean Center hires undergraduate research assistants.")),
  "https://www.example.edu/research/fellowships": html("Research Fellowships", para("Summer Research Fellowships fund ten weeks of work.")),
  "https://www.example.edu/institutes/thin": "<html><head><title>Thin</title></head><body><main>Loading</main></body></html>",
};
const SITEMAP_INDEX = `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://www.example.edu/sitemap-pages.xml</loc></sitemap><sitemap><loc>https://www.example.edu/sitemap-news.xml</loc></sitemap></sitemapindex>`;
const SITEMAP_PAGES = `<?xml version="1.0"?><urlset><url><loc>https://www.example.edu/research/fellowships</loc></url><url><loc>https://www.example.edu/institutes/thin</loc></url><url><loc>https://www.example.edu/events/fair</loc></url></urlset>`;

function sitePage(url: string, body: string): SitePage {
  const titleAt = body.indexOf("<title>");
  const title = titleAt >= 0 ? body.slice(titleAt + 7, body.indexOf("</title>")) : null;
  return { finalUrl: url, title, text: extractMainText(body), meta: {} as SitePage["meta"], links: extractLinks(body, new URL(url)) };
}

function fakeSite(o: { robots?: string; pages?: Record<string, string>; etags?: Record<string, string>; render?: WideDeps["render"] } = {}) {
  const clock = fakeClock();
  const requests: Array<{ url: string; at: number; conditional: boolean }> = [];
  const pages = o.pages ?? PAGES;
  const deps: WideDeps = {
    throttle: new HostThrottle({ now: clock.now, sleep: clock.sleep }),
    async fetchFile(url, kind, { beforeRequest }) {
      await beforeRequest(new URL(url));
      requests.push({ url, at: clock.at(), conditional: false });
      if (kind === "robots") return { finalUrl: url, text: o.robots ?? `User-agent: *\nDisallow: /private/\nSitemap: https://www.example.edu/sitemap-index.xml\n` };
      const files: Record<string, string> = { "https://www.example.edu/sitemap-index.xml": SITEMAP_INDEX, "https://www.example.edu/sitemap-pages.xml": SITEMAP_PAGES };
      const t = files[url];
      if (!t) throw linkError("link_not_found");
      return { finalUrl: url, text: t };
    },
    async fetchPage(url, { beforeRequest, conditional }) {
      await beforeRequest(new URL(url));
      requests.push({ url, at: clock.at(), conditional: Boolean(conditional) });
      const body = pages[url];
      if (!body) throw linkError("link_not_found");
      const etag = o.etags?.[url] ?? null;
      if (conditional?.etag && conditional.etag === etag) return { notModified: true, finalUrl: url };
      return { notModified: false, page: sitePage(url, body), etag, lastModified: null };
    },
    render: o.render,
  };
  return { deps, requests, clock };
}

test("the wide crawl reads sitemaps and internal links on its own domain only, keeps robots.txt and one request a second", async () => {
  const site = fakeSite();
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 50 });
  assert.equal(r.stop, null);
  const fetched = r.pages.map((p) => p.url).sort();
  assert.deepEqual(fetched, [
    "https://www.example.edu/centers/ocean",
    "https://www.example.edu/institutes/thin",
    "https://www.example.edu/programs/",
    "https://www.example.edu/programs/marine-biology",
    "https://www.example.edu/research/fellowships",
  ]);
  const urls = site.requests.map((x) => x.url);
  assert.ok(!urls.some((u) => u.includes("other.edu")), "never off the domain");
  assert.ok(!urls.some((u) => u.includes("/private/")), "robots.txt Disallow kept");
  assert.ok(!urls.some((u) => u.includes("/news/") || u.includes("/events/")), "news and events never fetched");
  assert.ok(!urls.includes("https://www.example.edu/sitemap-news.xml"), "the news sitemap isn't read");
  // One request a second on the one host.
  const times = site.requests.map((x) => x.at);
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 1000, `request ${i} came ${times[i]! - times[i - 1]!} ms after the last`);
  assert.equal(r.urlDropped.exclude, 2);
  assert.equal(r.urlDropped["off-domain"], 1);
  assert.equal(r.thin, 1, "the script-drawn page is counted thin (no headless tier)");
});

test("robots.txt that disallows the site stops the crawl before any page", async () => {
  const site = fakeSite({ robots: "User-agent: *\nDisallow: /\n" });
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 50 });
  assert.equal(r.stop, "robots");
  assert.equal(r.pages.length, 0);
  assert.equal(site.requests.length, 1);
  assert.equal((await crawlWide(null, site.deps, { maxFetches: 5 })).stop, "no-website");
});

test("maxFetches caps the fetches; the rest are counted, not fetched", async () => {
  const site = fakeSite();
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 3 });
  assert.equal(site.requests.filter((x) => !x.url.endsWith(".txt") && !x.url.endsWith(".xml")).length, 3);
  assert.ok(r.notFetched > 0);
});

test("a page with stored validators is fetched conditionally; a 304 is unchanged and not read", async () => {
  const fellow = "https://www.example.edu/research/fellowships";
  const site = fakeSite({ etags: { [fellow]: '"v1"' } });
  const known = new Map([["example.edu/research/fellowships", { etag: '"v1"', lastModified: null }]]);
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 50, known });
  assert.deepEqual(r.notModified, [fellow]);
  assert.ok(!r.pages.some((p) => p.url === fellow));
  assert.equal(site.requests.find((x) => x.url === fellow)?.conditional, true);
});

test("last run's page set is re-checked even when the page linking to it answers 304; a 404 is gone", async () => {
  const hidden = "https://www.example.edu/programs/hidden-honors";
  const removed = "https://www.example.edu/programs/removed";
  const site = fakeSite({ pages: { ...PAGES, [hidden]: html("Hidden Honors Program", para("The Hidden Honors Program admits twenty first-year undergraduates each fall.")) } });
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 50, seeds: [hidden, removed, "https://other.edu/programs/x"] });
  assert.ok(r.pages.some((p) => p.url === hidden), "a seeded page no link reaches is fetched");
  assert.deepEqual(r.gone, [removed]);
  assert.ok(!site.requests.some((x) => x.url.includes("other.edu")), "a seed off the domain is ignored");
});

test("the headless hook re-reads a thin page when wired, through the same guard", async () => {
  const seen: string[] = [];
  const site = fakeSite({
    render: async (url, { beforeRequest }) => {
      await beforeRequest(new URL(url));
      seen.push(url);
      return sitePage(url, html("Thin Institute", para("The Thin Institute takes undergraduate fellows each spring.")));
    },
  });
  const r = await crawlWide("https://www.example.edu", site.deps, { maxFetches: 50 });
  assert.deepEqual(seen, ["https://www.example.edu/institutes/thin"]);
  assert.equal(r.thin, 0);
  assert.equal(r.pages.find((p) => p.url.endsWith("/institutes/thin"))?.rendered, true);
});

test("fetchSitePageConditional sends If-None-Match and reads a 304 as not modified; a 200 reports its validators", async () => {
  const undo = linkTesting.useResolver(async () => [{ address: "93.184.215.14", family: 4 }]);
  const sent: Array<Record<string, string>> = [];
  const undoOpen = linkTesting.useOpener(async (_hop, o) => {
    sent.push(o.headers);
    if (o.headers["If-None-Match"] === '"abc"') return { status: 304, headers: {}, body: Readable.from([]) };
    return {
      status: 200,
      headers: { "content-type": "text/html", etag: '"abc"', "last-modified": "Mon, 21 Dec 2026 10:00:00 GMT" },
      body: Readable.from([Buffer.from(html("Programs", para("Programs here.")))]),
    };
  });
  try {
    const first = await fetchSitePageConditional("https://www.example.edu/programs", { mainContent: true });
    assert.equal(first.notModified, false);
    if (!first.notModified) {
      assert.equal(first.etag, '"abc"');
      assert.equal(first.lastModified, "Mon, 21 Dec 2026 10:00:00 GMT");
    }
    const again = await fetchSitePageConditional("https://www.example.edu/programs", { conditional: { etag: '"abc"' } });
    assert.equal(again.notModified, true);
    assert.equal(sent[0]!["If-None-Match"], undefined);
    assert.equal(sent[1]!["If-None-Match"], '"abc"');
  } finally {
    undo();
    undoOpen();
  }
});

// ---- Relevance --------------------------------------------------------------------------------

/** A fake embedder: a text is close to the anchor when it says "program" or "research". */
const fakeEmbed = async (texts: string[]) =>
  texts.map((t) => {
    if (t === RELEVANCE_ANCHOR) return [1, 0];
    const on = /program|research|center|fellow|institute/i.test(t);
    return on ? [0.9, Math.sqrt(1 - 0.81)] : [0.5, Math.sqrt(1 - 0.25)];
  });

test("relevance is the cosine of title and lead to the anchor; an empty page scores 0", async () => {
  const s = await scoreRelevance([{ title: "Research Fellowships", lead: "Fund ten weeks." }, { title: "Parking", lead: "Permits." }, { title: null, lead: "" }], fakeEmbed);
  assert.deepEqual(s, [0.9, 0.5, 0]);
});

// ---- Extraction: major names ----------------------------------------------------------------------

const MAJORS_URL = "https://www.example.edu/academics/majors";
const MAJORS_TEXT = "Majors\nThe Computational Media major combines computing and design.\nHuman Biology is our most popular major.\nWe also offer a minor in Dance.";

test("a major name is kept only with a real CIP group and a verbatim quote on its page naming it", () => {
  const shown = [{ url: MAJORS_URL, text: MAJORS_TEXT }];
  const raw = {
    major_aliases: [
      { local_name: "Computational Media", cip_code: "11.07", quote: "The Computational Media major combines computing and design.", source_url: MAJORS_URL },
      { local_name: "Human Biology", cip_code: "2601", quote: "Human Biology is our most popular major.", source_url: MAJORS_URL },
      { local_name: "Human Biology", cip_code: "2601", quote: "Human Biology is our most popular major.", source_url: MAJORS_URL },
      { local_name: "Astrobiology", cip_code: "2601", quote: "Astrobiology is offered to all students here.", source_url: MAJORS_URL },
      { local_name: "Dance", cip_code: "99.99", quote: "We also offer a minor in Dance.", source_url: MAJORS_URL },
      { local_name: "Dance", cip_code: "5003", quote: "We also offer a minor in Dance.", source_url: "https://www.example.edu/elsewhere" },
    ],
  };
  const { aliases, dropped } = groundAliases(raw, shown);
  assert.deepEqual(aliases.map((a) => [a.localName, a.cipCode]), [["Computational Media", "1107"], ["Human Biology", "2601"]]);
  assert.equal(dropped.duplicate, 1);
  assert.equal(dropped.noQuote, 1);
  assert.equal(dropped.unknownCip, 1);
  assert.equal(dropped.unknownPage, 1);
  assert.equal(dropped.quoteNotAbout + dropped.nameNotOnPage, 0);
  assert.equal(cipGroupOf("11.0701"), "1107");
  assert.equal(cipGroupOf("0000"), null);
});

test("a counselor-corrected mapping keeps its CIP code when the crawl sees the name again", () => {
  const existing: ExistingAlias[] = [
    { id: "a1", name_key: aliasKey("Computational Media"), cip_code: "0901", corrected_at: "2026-12-20T00:00:00Z", source_url: MAJORS_URL, active: true },
    { id: "a2", name_key: aliasKey("Human Biology"), cip_code: "2601", corrected_at: null, source_url: MAJORS_URL, active: true },
  ];
  const plan = planAliases(existing, [
    { localName: "Computational Media", cipCode: "1107", quote: "q", sourceUrl: MAJORS_URL },
    { localName: "Human Biology", cipCode: "2613", quote: "q", sourceUrl: MAJORS_URL },
    { localName: "Neuroscience", cipCode: "2615", quote: "q", sourceUrl: MAJORS_URL },
  ]);
  assert.deepEqual(plan.updates.map((u) => [u.id, u.keepCip]), [["a1", true], ["a2", false]]);
  assert.deepEqual(plan.inserts.map((i) => i.localName), ["Neuroscience"]);
});

test("pages go to the model ten at a time, and a college's calls merge their duplicates", () => {
  const shown = Array.from({ length: 23 }, (_, i) => ({ url: `https://www.example.edu/programs/p${i}`, text: `Program ${i}` }));
  const calls = buildV2Requests({ id: "c1", name: "Example University" }, shown, "claude-haiku-4-5");
  assert.equal(PAGES_PER_CALL, 10);
  assert.deepEqual(calls.map((c) => c.pages.length), [10, 10, 3]);
  assert.ok(calls[0]!.request.system.includes("major_aliases"));
  assert.ok((calls[0]!.request.schema as { required: string[] }).required.includes("major_aliases"));

  const page = { url: MAJORS_URL, text: MAJORS_TEXT };
  const raw = { core_features: [], opportunities: [], major_aliases: [{ local_name: "Human Biology", cip_code: "26.01", quote: "Human Biology is our most popular major.", source_url: MAJORS_URL }] };
  const merged = mergeGrounded([groundCall(raw, [page], "Example University"), groundCall(raw, [page], "Example University")]);
  assert.equal(merged.aliases.length, 1);
  assert.equal(merged.aliasDropped.duplicate, 1);
});

// ---- One college end to end --------------------------------------------------------------------

const P1 = "https://www.example.edu/programs/marine";
const P2 = "https://www.example.edu/centers/ocean";
const P3 = "https://www.example.edu/research/fellows";
const OFF = "https://www.example.edu/programs/parking";
const text1 = "The Marine Science Program sends undergraduates on research cruises every summer. 80% of classes have fewer than 20 students. Students from every major are welcome to apply, and the staff help each one plan coursework, mentors and summer funding.";
const text2 = "The Ocean Center hires undergraduate research assistants each term and pays them for ten hours a week of lab work. Students from every major are welcome to apply, and the staff help each one plan coursework, mentors and summer funding.";
const text3 = "Summer Research Fellows receive a stipend for ten weeks of mentored undergraduate research on campus and in the field. Students from every major are welcome to apply, and the staff help each one plan coursework, mentors and summer funding.";
const textOff = "Parking permits for the parking structures are sold online. Parking enforcement runs every weekday from seven until five. Students from every major are welcome to apply, and the staff help each one plan coursework, mentors and summer funding.";

function wide(o: { pages?: Array<{ url: string; text: string; title: string }>; notModified?: string[]; gone?: string[] } = {}): WideResult {
  const pages = o.pages ?? [
    { url: P1, text: text1, title: "Marine Science Program" },
    { url: P2, text: text2, title: "Ocean Center" },
    { url: P3, text: text3, title: "Research Fellows" },
    { url: OFF, text: textOff, title: "Parking" },
  ];
  return {
    domain: DOMAIN,
    robots: "read",
    stop: null,
    sitemapUrls: 10,
    homeLinks: 40,
    discovered: 30,
    urlKept: pages.length,
    urlDropped: { exclude: 5 },
    pages: pages.map((p) => ({ ...p, chars: p.text.length, hash: `h-${p.text.length}-${p.url.length}`.padEnd(8, "0"), lead: p.text.slice(0, 200), etag: null, lastModified: null, rendered: false })),
    notModified: o.notModified ?? [],
    gone: o.gone ?? [],
    skipped: {},
    thin: 0,
    notFetched: 0,
  };
}

/** The model: one feature, one opportunity per page it is shown, one major name. */
function fakeModel() {
  const calls: ExtractionRequest[] = [];
  const extract = async (req: ExtractionRequest) => {
    calls.push(req);
    const urls = [...req.prompt.matchAll(/<page url="([^"]+)">/g)].map((m) => m[1]!);
    const opportunities = urls.flatMap((u) =>
      u === P1
        ? [{ name: "Marine Science Program", category: "academic_program", audience: "undergraduates", description: "Research cruises.", quote: "The Marine Science Program sends undergraduates on research cruises every summer.", source_url: P1 }]
        : u === P2
          ? [{ name: "Ocean Center", category: "research", audience: "undergraduates", description: "Paid lab work.", quote: "The Ocean Center hires undergraduate research assistants each term", source_url: P2 }]
          : []
    );
    const core_features = urls.includes(P1) ? [{ key: "small_classes", value: 0.8, quote: "80% of classes have fewer than 20 students.", source_url: P1 }] : [];
    return { raw: { core_features, opportunities, major_aliases: [] }, usage: { inputTokens: 1000, outputTokens: 200 } };
  };
  return { calls, extract };
}

function memoryStore(init: { pages?: StoredPageV2[]; opportunities?: ExistingOpportunity[] } = {}) {
  const state = {
    pages: new Map<string, StoredPageV2>((init.pages ?? []).map((p) => [p.url, p])),
    opportunities: [...(init.opportunities ?? [])],
    scraped: new Map<string, { value: number; source_url: string }>(),
    coreFeaturesWritten: 0,
    saves: [] as V2Write[],
    statuses: [] as CrawlStatusWrite[],
  };
  let nextId = 1;
  const store: V2Store = {
    async sourcePages() {
      return [...state.pages.values()];
    },
    async opportunities() {
      return state.opportunities.map((o) => ({ ...o }));
    },
    async scrapedFeatures() {
      return [...state.scraped].map(([k, v]) => ({ feature_key: k, source_url: v.source_url }));
    },
    async aliases() {
      return [];
    },
    async save(_id, w) {
      state.saves.push(w);
      for (const f of w.features) state.scraped.set(f.key, { value: f.value, source_url: f.sourceUrl });
      for (const k of w.clearedFeatures) state.scraped.delete(k);
      for (const o of w.inserts) state.opportunities.push({ id: `o${nextId++}`, name: o.name, source_url: o.sourceUrl, content_hash: o.contentHash, missed_runs: 0, active: true });
      for (const s of w.seen) Object.assign(state.opportunities.find((o) => o.id === s.id)!, { missed_runs: 0, active: true });
      for (const m of w.missed) Object.assign(state.opportunities.find((o) => o.id === m.id)!, { missed_runs: m.missedRuns, ...(m.deactivate ? { active: false } : {}) });
      for (const p of w.pages) {
        const prev = state.pages.get(p.url);
        state.pages.set(p.url, { url: p.url, content_hash: p.hash, extracted_hash: p.extracted ? p.hash : (prev?.extracted_hash ?? null), etag: p.etag, last_modified: p.lastModified, relevance: p.relevance, kept: p.kept });
      }
    },
    async recordStatus(_id, s) {
      state.statuses.push(s);
    },
  };
  return { store, state };
}

const OPTS: V2Options = { maxExtractPages: DEFAULT_MAX_EXTRACT_PAGES, maxFetches: 300, minSimilarity: 0.8 };
const COLLEGE = { id: "c-example", name: "Example University", website: "https://www.example.edu" };
const price: PriceOf = (_m, u) => (u.input * 1 + u.output * 5) / 1_000_000;

function deps(store: V2Store, model = fakeModel(), w: () => WideResult = () => wide(), seen: WideOptions[] = []): V2Deps & { model: string } {
  return {
    store,
    crawl: async (_c, o) => {
      seen.push(o);
      return w();
    },
    embed: fakeEmbed,
    extract: model.extract,
    model: "claude-haiku-4-5",
    price,
    now: () => new Date("2026-12-28T12:00:00Z"),
  };
}

test("a college end to end: relevant pages extracted, scraped values stored as crawl v2's own rows, yield reported", async () => {
  const mem = memoryStore();
  const model = fakeModel();
  const r = await processCollegeV2(COLLEGE, deps(mem.store, model), OPTS);
  assert.equal(r.status, "extracted");
  assert.equal(r.relevant, 3, "parking falls under the relevance floor");
  assert.equal(r.pagesKept, 3);
  assert.equal(r.pagesExtracted, 3);
  assert.equal(r.calls, 1);
  assert.equal(model.calls.length, 1);
  assert.equal(r.featuresFound, 1);
  assert.equal(r.opportunitiesFound, 2);
  assert.equal(r.inserted, 2);
  assert.equal(mem.state.scraped.get("small_classes")?.value, 0.8);
  assert.ok(r.estimatedUsd !== null && r.estimatedUsd > 0);
  assert.ok(r.extractionUsd !== null && r.extractionUsd > 0);
  const saved = mem.state.saves[0]!;
  assert.deepEqual(saved.pages.filter((p) => p.kept).map((p) => p.url).sort(), [P2, P1, P3].sort());
  assert.equal(saved.pages.find((p) => p.url === OFF)?.kept, false);
  assert.equal(saved.pages.find((p) => p.url === OFF)?.extracted, false);
});

test("an official value stays on top of the scraped one the crawl stores", () => {
  const picked = pickFeature([
    { collegeId: "c", featureKey: "small_classes", sourceType: "scraped", sourceYear: null, value: 0.8, extractedAt: "2026-12-28T00:00:00Z" },
    { collegeId: "c", featureKey: "small_classes", sourceType: "cds", sourceYear: 2025, value: 0.4, extractedAt: "2026-01-01T00:00:00Z" },
  ]);
  assert.deepEqual(picked, { value: 0.4, sourceType: "cds" });
});

test("a second run re-extracts nothing unchanged; a changed page is the only one sent; programs go off after two misses", async () => {
  const mem = memoryStore();
  await processCollegeV2(COLLEGE, deps(mem.store), OPTS);

  const unchanged = await processCollegeV2(COLLEGE, deps(mem.store), OPTS);
  assert.equal(unchanged.status, "unchanged");
  assert.equal(unchanged.calls, 0);

  // The Ocean Center page changes and no longer names it: one miss, then a second, then off.
  const changedText = "The Ocean Studies page now describes a public aquarium for school visits and family weekends in town." + " Students from every major are welcome to apply, and the staff help each one plan coursework, mentors and summer funding.";
  const changedWide = () => wide({ pages: [{ url: P1, text: text1, title: "Marine Science Program" }, { url: P2, text: changedText, title: "Ocean Center" }, { url: P3, text: text3, title: "Research Fellows" }] });
  const model = fakeModel();
  const first = await processCollegeV2(COLLEGE, deps(mem.store, model, changedWide), OPTS);
  assert.equal(first.pagesExtracted, 1, "only the changed page");
  assert.equal(model.calls.length, 1);
  assert.ok(model.calls[0]!.prompt.includes(P2) && !model.calls[0]!.prompt.includes(P1));
  assert.equal(first.missed, 1);
  assert.equal(first.deactivated, 0);
  assert.equal(mem.state.opportunities.find((o) => o.name === "Ocean Center")?.active, true);

  // The page changes again (still without it): the second miss in a row switches it off, never deletes it.
  const again = () => wide({ pages: [{ url: P1, text: text1, title: "Marine Science Program" }, { url: P2, text: `${changedText} Now open Sundays.`, title: "Ocean Center" }, { url: P3, text: text3, title: "Research Fellows" }] });
  const second = await processCollegeV2(COLLEGE, deps(mem.store, fakeModel(), again), OPTS);
  assert.equal(second.deactivated, 1);
  const ocean = mem.state.opportunities.find((o) => o.name === "Ocean Center");
  assert.equal(ocean?.active, false);
  assert.equal(mem.state.opportunities.length, 2, "nothing deleted");
});

test("a 304 page of the set is kept and not re-extracted", async () => {
  const mem = memoryStore({
    pages: [{ url: P3, content_hash: "x".repeat(64), extracted_hash: "x".repeat(64), etag: '"v1"', last_modified: null, relevance: 0.9, kept: true }],
  });
  const model = fakeModel();
  const w = () => wide({ pages: [{ url: P1, text: text1, title: "Marine Science Program" }], notModified: [P3] });
  const r = await processCollegeV2(COLLEGE, deps(mem.store, model, w), OPTS);
  assert.equal(r.notModified, 1);
  assert.equal(r.pagesKept, 2);
  assert.equal(r.pagesExtracted, 1);
  assert.ok(!model.calls[0]!.prompt.includes(P3));
  assert.deepEqual(mem.state.saves[0]!.notModified, [P3]);
});

test("the cap keeps the most relevant pages; a dry run calls no model and writes nothing", async () => {
  const mem = memoryStore();
  const model = fakeModel();
  const capped = await processCollegeV2(COLLEGE, deps(mem.store, model), { ...OPTS, maxExtractPages: 2, dryRun: true });
  assert.equal(capped.status, "dry-run");
  assert.equal(capped.pagesKept, 2);
  assert.equal(capped.pagesExtracted, 2);
  assert.equal(model.calls.length, 0);
  assert.equal(mem.state.saves.length, 0);
  assert.ok(capped.estimatedUsd !== null && capped.estimatedUsd > 0);
});

test("a budget refusal stops the run; the rest are stopped and nothing is recorded for them", async () => {
  const mem = memoryStore();
  const refusing = { calls: [] as ExtractionRequest[], extract: async () => Promise.reject(new HttpError(429, "budget spent")) };
  const run = await runCrawlV2([COLLEGE, { ...COLLEGE, id: "c2", name: "Second" }], deps(mem.store, refusing), { ...OPTS, concurrency: 1 });
  assert.match(run.stoppedBy ?? "", /budget/);
  assert.deepEqual(run.colleges.map((c) => c.status), ["stopped", "stopped"]);
  assert.equal(mem.state.statuses.length, 0);
  assert.equal(mem.state.saves.length, 0);
  assert.match(formatV2Report(run), /Stopped early/);
});

test("a run records each college's status and flags low-yield sites", async () => {
  const mem = memoryStore();
  const empty = () => ({ ...wide({ pages: [] }), urlKept: 0, discovered: 12 });
  const run = await runCrawlV2([COLLEGE], deps(mem.store, fakeModel(), empty), { ...OPTS, concurrency: 1 });
  assert.equal(run.colleges[0]!.status, "no-pages");
  assert.match(run.colleges[0]!.lowYield ?? "", /no address passed the filter/);
  assert.equal(mem.state.statuses[0]!.status, "no-pages");
  assert.equal(run.lowYield.length, 1);
  assert.equal(lowYieldV2({ ...run.colleges[0]!, status: "extracted", pagesFetched: 10, thin: 8 }), "most pages have almost no text (likely drawn by JavaScript; no headless tier wired)");
});

test("a malformed model answer fails the college and writes nothing", async () => {
  const mem = memoryStore();
  const bad = { calls: [] as ExtractionRequest[], extract: async () => ({ raw: { opportunities: [] }, usage: null }) };
  const r = await processCollegeV2(COLLEGE, deps(mem.store, bad), OPTS);
  assert.equal(r.status, "failed");
  assert.equal(mem.state.saves.length, 0);
});

// ---- Cost and the queue ------------------------------------------------------------------------

test("the cost estimate is pages times the price per page; the ceiling is colleges times the cap", () => {
  const one = estimateExtractionUsd(10, price, "m")!;
  assert.ok(one > 0);
  assert.equal(estimateExtractionUsd(0, price, "m"), 0);
  assert.equal(estimateExtractionUsd(10, null, "m"), null);
  const c = runCeiling(200, { maxExtractPages: 60 }, price, "m");
  assert.equal(c.pages, 12_000);
  assert.equal(c.calls, 1_200, "the spec's 1,200 calls for 200 colleges at 60 pages");
  assert.ok(Math.abs(c.usd! - estimateExtractionUsd(12_000, price, "m")!) < 1e-9);
});

test("the queue: never-crawled listed colleges first, then the stalest due ones; weekly in spring and summer", () => {
  const now = new Date("2026-04-15T00:00:00Z");
  assert.equal(dueAfterDays(now), 6);
  assert.equal(dueAfterDays(new Date("2026-11-15T00:00:00Z")), 27);
  const c = (id: string) => ({ id, name: id, website: `https://${id}.edu` });
  const listed = [c("a"), c("b"), c("c")];
  const status = [
    { college_id: "b", last_crawled_at: "2026-04-14T00:00:00Z" },
    { college_id: "d", last_crawled_at: "2026-03-01T00:00:00Z" },
    { college_id: "e", last_crawled_at: "2026-04-01T00:00:00Z" },
  ];
  const catalog = new Map([c("a"), c("b"), c("c"), c("d"), c("e")].map((x) => [x.id, x]));
  const q = pickQueue(listed, status, catalog, { max: 10, now });
  assert.deepEqual(q.colleges.map((x) => x.id), ["a", "c", "d", "e"]);
  assert.equal(q.queued, 2);
  assert.equal(q.due, 2);
  assert.deepEqual(pickQueue(listed, status, catalog, { max: 3, now }).colleges.map((x) => x.id), ["a", "c", "d"]);
});

// ---- Misses only for pages really read (review of PR #276) ----------------------------------------

test("a refresh where a page answers 304 and its child page isn't found again doesn't raise the child's program's misses", async () => {
  const mem = memoryStore();
  await processCollegeV2(COLLEGE, deps(mem.store), OPTS);
  const ocean = () => mem.state.opportunities.find((o) => o.name === "Ocean Center")!;
  assert.equal(ocean().missed_runs, 0);

  // Run 2: the Marine Science page answers 304 (no body, so no links), the Ocean Center page (its child) is never
  // reached, Research Fellows is read unchanged. No model call; nothing missed.
  const seen: WideOptions[] = [];
  const refresh = () => wide({ pages: [{ url: P3, text: text3, title: "Research Fellows" }], notModified: [P1] });
  for (let run = 0; run < 3; run++) {
    const r = await processCollegeV2(COLLEGE, deps(mem.store, fakeModel(), refresh, seen), OPTS);
    assert.equal(r.status, "unchanged");
    assert.equal(r.missed, 0);
  }
  assert.equal(ocean().missed_runs, 0);
  assert.equal(ocean().active, true);
  // Last run's page set goes back to the crawler as seeds, so the child is asked for again next time.
  assert.ok(seen[0]!.seeds!.includes(P2));
});

test("a page that falls out of the cap doesn't cost its program a miss; a page that 404s does, and two switch it off", async () => {
  const mem = memoryStore();
  await processCollegeV2(COLLEGE, deps(mem.store), OPTS);
  // The cap shrinks to one page: the Ocean Center page is read (unchanged) but no longer in the set.
  const capped = await processCollegeV2(COLLEGE, deps(mem.store), { ...OPTS, maxExtractPages: 1 });
  assert.equal(capped.missed, 0);
  const ocean = () => mem.state.opportunities.find((o) => o.name === "Ocean Center")!;
  assert.equal(ocean().missed_runs, 0);

  const gone = () => wide({ pages: [{ url: P1, text: text1, title: "Marine Science Program" }, { url: P3, text: text3, title: "Research Fellows" }], gone: [P2] });
  const first = await processCollegeV2(COLLEGE, deps(mem.store, fakeModel(), gone), OPTS);
  assert.equal(first.missed, 1);
  assert.equal(ocean().active, true);
  const second = await processCollegeV2(COLLEGE, deps(mem.store, fakeModel(), gone), OPTS);
  assert.equal(second.deactivated, 1);
  assert.equal(ocean().active, false);
});

test("validators are sent only for a page whose stored text was extracted; a page that changed outside the cap is fetched in full", async () => {
  const h = (c: string) => c.repeat(64);
  const mem = memoryStore({
    pages: [
      { url: P1, content_hash: h("a"), extracted_hash: h("a"), etag: '"p1"', last_modified: null, relevance: 0.9, kept: true },
      { url: P2, content_hash: h("b"), extracted_hash: h("c"), etag: '"p2"', last_modified: null, relevance: 0.9, kept: false },
      { url: P3, content_hash: h("d"), extracted_hash: null, etag: '"p3"', last_modified: null, relevance: 0.85, kept: false },
    ],
  });
  const seen: WideOptions[] = [];
  await processCollegeV2(COLLEGE, deps(mem.store, fakeModel(), () => wide(), seen), { ...OPTS, dryRun: true });
  assert.deepEqual([...seen[0]!.known!.keys()], [pageKey(P1)]);
  assert.deepEqual(seen[0]!.seeds, [P1]);
});

// ---- The real store writes only crawl v2's own rows (review of PR #276) ------------------------------

type Op = { table: string; op: string; payload?: unknown; filters: Array<[string, string, unknown]> };
function recordingSvc() {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const make = (op: string, payload?: unknown) => {
        const rec: Op = { table, op, payload, filters: [] };
        ops.push(rec);
        const chain: Record<string, unknown> = {};
        const self: unknown = new Proxy(chain, {
          get(_t, prop) {
            if (prop === "then") return (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
            return (...args: unknown[]) => {
              rec.filters.push([String(prop), String(args[0]), args[1]]);
              return self;
            };
          },
        });
        return self;
      };
      return {
        select: (cols: string) => make("select", cols),
        insert: (rows: unknown) => make("insert", rows),
        upsert: (rows: unknown) => make("upsert", rows),
        update: (row: unknown) => make("update", row),
        delete: () => make("delete"),
      };
    },
  };
  return { ops, client: client as never };
}

test("the store reads and writes crawl v2's own rows only: scraped_v2 values, crawler 'v2' programs, college_crawl_pages", async () => {
  const svc = recordingSvc();
  const store = supabaseV2Store(svc.client);
  await store.sourcePages("c");
  await store.opportunities("c");
  await store.scrapedFeatures("c");
  const found = { name: "Ocean Center", category: "research", description: "d", quote: "q", sourceUrl: P2, embedding: null, contentHash: null };
  await store.save("c", {
    at: "2026-12-28T12:00:00.000Z",
    features: [{ key: "small_classes", value: 0.8, quote: "q", sourceUrl: P1 }],
    clearedFeatures: ["greek_life"],
    inserts: [found],
    seen: [{ id: "o1", found, reembedded: false, stale: false }],
    missed: [{ id: "o2", missedRuns: 1, deactivate: false, why: "read" }],
    aliases: { inserts: [], updates: [] },
    pages: [{ url: P1, hash: "a".repeat(64), chars: 100, title: "t", etag: null, lastModified: null, relevance: 0.9, kept: true, extracted: true }],
    notModified: [P3],
  } as V2Write);
  const tables = new Set(svc.ops.map((o) => o.table));
  assert.ok(!tables.has("college_source_pages"), "v1's page log is never touched");
  assert.ok(!tables.has("college_core_features"));
  const has = (o: Op, col: string, v: unknown) => o.filters.some(([m, c, val]) => m === "eq" && c === col && val === v);
  for (const o of svc.ops.filter((x) => x.table === "college_opportunities" && x.op !== "insert")) assert.ok(has(o, "crawler", "v2"), `${o.op} is limited to v2 rows`);
  const inserted = svc.ops.find((o) => o.table === "college_opportunities" && o.op === "insert")!.payload as Array<Record<string, unknown>>;
  assert.equal(inserted[0]!.crawler, "v2");
  for (const o of svc.ops.filter((x) => x.table === "college_feature_values")) {
    if (o.op === "upsert") assert.ok((o.payload as Array<Record<string, unknown>>).every((r) => r.source_type === "scraped_v2"));
    else assert.ok(has(o, "source_type", "scraped_v2"), `${o.op} is limited to scraped_v2 rows`);
  }
  assert.ok(svc.ops.some((o) => o.table === "college_crawl_pages" && o.op === "upsert"));
  assert.ok(svc.ops.some((o) => o.table === "college_crawl_pages" && o.op === "delete" && o.filters.some(([m]) => m === "lt")), "pages unreached for months are pruned");
});
