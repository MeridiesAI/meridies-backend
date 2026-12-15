import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResearchResult } from "../../src/lib/anthropic.js";
import { HttpError } from "../../src/lib/errors.js";
import {
  crawlWithDiscovery,
  keepDiscovered,
  MAX_DISCOVERED,
  needsDiscovery,
  PAGE_DISCOVERY_SYSTEM,
  parsePageList,
  seedsWentStale,
  type DiscoveryDeps,
  type DiscoveryRow,
} from "../../src/lib/ingest/pageDiscovery.js";
import type { CrawlResult } from "../../src/lib/ingest/siteCrawl.js";

const NOW = new Date("2026-12-15T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

test("research runs when nothing is saved, the row is over a year old or stale, or on --rediscover; not otherwise", () => {
  const fresh: DiscoveryRow = { urls: ["https://x.edu/a"], discovered_at: daysAgo(30), stale_at: null };
  assert.equal(needsDiscovery(null, { now: NOW }), true);
  assert.equal(needsDiscovery(fresh, { now: NOW }), false);
  assert.equal(needsDiscovery({ ...fresh, urls: [] }, { now: NOW }), false, "an empty answer is remembered too");
  assert.equal(needsDiscovery({ ...fresh, discovered_at: daysAgo(366) }, { now: NOW }), true);
  assert.equal(needsDiscovery({ ...fresh, stale_at: daysAgo(1) }, { now: NOW }), true);
  assert.equal(needsDiscovery(fresh, { now: NOW, rediscover: true }), true);
  assert.equal(needsDiscovery({ ...fresh, discovered_at: "not a date" }, { now: NOW }), true);

  assert.equal(seedsWentStale(10, 5), true);
  assert.equal(seedsWentStale(10, 4), false);
  assert.equal(seedsWentStale(1, 1), false, "one page gone is not a moved site");
});

test("the answer's pages are read from the JSON object, a bare array, or a fence; junk is nothing", () => {
  assert.deepEqual(parsePageList('Here you go:\n{"pages": [{"url": "https://x.edu/a", "about": "honors"}, {"url": " https://x.edu/b "}]}'), [
    "https://x.edu/a",
    "https://x.edu/b",
  ]);
  assert.deepEqual(parsePageList('```json\n["https://x.edu/a", {"url": "https://x.edu/b"}, 7, {"about": "no url"}]\n```'), ["https://x.edu/a", "https://x.edu/b"]);
  assert.deepEqual(parsePageList("I couldn't find anything."), []);
  assert.deepEqual(parsePageList('{"pages": [{"url": "https://x.edu/a"'), []);
  assert.match(PAGE_DISCOVERY_SYSTEM, /only pages you saw/i);
});

test("a page is kept only when it is on the college's domain, seen in the run, a page and the first of its kind", () => {
  const seen = [
    "https://www.berkeley.edu/academics/honors",
    "https://research.berkeley.edu/urap/",
    "https://www.berkeley.edu/brochure.pdf",
    "https://www.example.com/berkeley-review",
    "https://www.berkeley.edu/",
  ];
  const kept = keepDiscovered(
    [
      "https://research.berkeley.edu/urap", // seen with a trailing slash: kept as seen
      "http://www.berkeley.edu/academics/honors#top", // http and a fragment: the same page
      "https://research.berkeley.edu/urap/", // twice
      "https://www.berkeley.edu/made-up-page", // never seen in the run
      "https://www.berkeley.edu/brochure.pdf", // a file
      "https://www.example.com/berkeley-review", // off the domain
      "https://www.berkeley.edu/", // the home page
      "not a url",
    ],
    seen,
    "berkeley.edu"
  );
  assert.deepEqual(kept, ["https://research.berkeley.edu/urap/", "https://www.berkeley.edu/academics/honors"]);

  const many = Array.from({ length: 20 }, (_, i) => `https://x.edu/p${i}`);
  assert.equal(keepDiscovered(many, many, "x.edu").length, MAX_DISCOVERED);
});

// ---- crawlWithDiscovery -------------------------------------------------------------------------

const college = { id: "22222222-2222-4222-8222-222222222222", name: "Example State University", website: "https://www.example.edu" };

const research = (urls: string[], o: Partial<ResearchResult> = {}): ResearchResult => ({
  parts: [{ text: JSON.stringify({ pages: urls.map((url) => ({ url })) }), citations: [] }],
  sources: [],
  runId: null,
  refused: false,
  queries: ["example.edu honors"],
  seenUrls: urls,
  ...o,
});

function harness(o: { row?: DiscoveryRow | null; answer?: () => ResearchResult; missing?: number } = {}) {
  const calls = { research: 0, saved: [] as string[][], stale: 0, seeds: [] as string[][] };
  const d: DiscoveryDeps = {
    read: async () => o.row ?? null,
    save: async (_id, urls) => {
      calls.saved.push(urls);
    },
    markStale: async () => {
      calls.stale++;
    },
    research: async (_c, domain) => {
      calls.research++;
      assert.equal(domain, "example.edu");
      return (o.answer ?? (() => research(["https://www.example.edu/honors", "https://www.example.edu/research"])))();
    },
    crawl: async (_website, seeds) => {
      calls.seeds.push(seeds);
      const result: CrawlResult = { domain: "example.edu", robots: "read", sitemapUrls: 0, homeLinks: 10, candidates: 0, pages: [], skipped: {}, stop: null };
      return seeds.length
        ? { ...result, research: { ran: false, found: 0, seeds: seeds.length, seedsRead: seeds.length - (o.missing ?? 0), seedsMissing: o.missing ?? 0, note: null } }
        : result;
    },
    model: "claude-sonnet-5-5",
    now: () => NOW,
  };
  return { d, calls };
}

test("a first run researches, saves what it kept and crawls those pages first", async () => {
  const { d, calls } = harness();
  const r = await crawlWithDiscovery(college, d);
  assert.equal(calls.research, 1);
  assert.deepEqual(calls.saved, [["https://www.example.edu/honors", "https://www.example.edu/research"]]);
  assert.deepEqual(calls.seeds, [["https://www.example.edu/honors", "https://www.example.edu/research"]]);
  assert.deepEqual(r.research, { ran: true, found: 2, seeds: 2, seedsRead: 2, seedsMissing: 0, seedsSkipped: {}, usage: null, note: null });
});

test("a saved discovery is used without a research call; a dry run researches but saves nothing", async () => {
  const row: DiscoveryRow = { urls: ["https://www.example.edu/honors"], discovered_at: daysAgo(10), stale_at: null };
  const saved = harness({ row });
  const r = await crawlWithDiscovery(college, saved.d);
  assert.equal(saved.calls.research, 0);
  assert.deepEqual(saved.calls.seeds, [row.urls]);
  assert.equal(r.research?.ran, false);

  const dry = harness();
  await crawlWithDiscovery(college, dry.d, { dryRun: true });
  assert.equal(dry.calls.research, 1);
  assert.deepEqual(dry.calls.saved, []);

  const none = harness();
  const plain = await crawlWithDiscovery(college, none.d, { noResearch: true });
  assert.equal(none.calls.research, 0);
  assert.deepEqual(none.calls.seeds, [[]]);
  assert.equal(plain.research, undefined);
});

test("saved pages that are gone mark the row stale; pages research found this run never do", async () => {
  const row: DiscoveryRow = { urls: ["https://www.example.edu/a", "https://www.example.edu/b"], discovered_at: daysAgo(10), stale_at: null };
  const gone = harness({ row, missing: 1 });
  const r = await crawlWithDiscovery(college, gone.d);
  assert.equal(gone.calls.stale, 1);
  assert.match(r.research?.note ?? "", /research runs again/);

  const fresh = harness({ missing: 2 });
  await crawlWithDiscovery(college, fresh.d);
  assert.equal(fresh.calls.stale, 0);
});

test("a failed research call falls back to the saved pages; a refusal saves nothing; a budget refusal stops the run", async () => {
  const row: DiscoveryRow = { urls: ["https://www.example.edu/a"], discovered_at: daysAgo(400), stale_at: null };
  const failed = harness({
    row,
    answer: () => {
      throw new Error("overloaded");
    },
  });
  const r = await crawlWithDiscovery(college, failed.d);
  assert.deepEqual(failed.calls.seeds, [row.urls]);
  assert.equal(r.research?.note, "research failed; used the saved pages");

  const refused = harness({ answer: () => research([], { refused: true }) });
  const rr = await crawlWithDiscovery(college, refused.d);
  assert.deepEqual(refused.calls.saved, []);
  assert.equal(rr.research?.note, "research refused");

  const empty = harness({ answer: () => research([]) });
  await crawlWithDiscovery(college, empty.d);
  assert.deepEqual(empty.calls.saved, [[]], "an empty answer is saved, so the college isn't asked again for a year");

  for (const err of [new HttpError(429, "Monthly AI usage limit reached."), new HttpError(503, "budget", "ai_budget_unavailable")]) {
    const budget = harness({
      answer: () => {
        throw err;
      },
    });
    await assert.rejects(crawlWithDiscovery(college, budget.d), err);
    assert.deepEqual(budget.calls.seeds, [], "nothing is crawled after a budget refusal");
  }
});

test("a college with no usable website is crawled as before, with no research", async () => {
  const { d, calls } = harness();
  await crawlWithDiscovery({ ...college, website: null }, d);
  assert.equal(calls.research, 0);
});
