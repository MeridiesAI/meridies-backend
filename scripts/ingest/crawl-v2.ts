/**
 * Crawl v2 (list builder v2, phase 5; src/lib/ingest/crawlV2.ts): crawl colleges' sites wide with no AI, filter for
 * free (address patterns, then gte-small relevance), extract the surviving pages with Haiku (grounded: every item has a
 * verbatim quote), store scraped values in college_feature_values ('scraped_v2'), programs in college_opportunities and
 * major names in college_major_aliases.
 *
 *   npm run ingest:crawl-v2 -- --dry-run                    the queue, crawled and filtered; nothing extracted or written
 *   npm run ingest:crawl-v2 -- --max-colleges 20            up to 20 colleges from the queue (the default is 20):
 *                                                           never-crawled colleges on students' lists first, then the
 *                                                           stalest (due after 6 days March-August, else 27)
 *   npm run ingest:crawl-v2 -- --college <id,id,...>        these catalog ids, in this order
 *   add --max-pages N        pages extracted per college (default 60, at most 200; spec first pass = 60)
 *   add --max-fetches N      pages fetched per college in the wide crawl (default 300, one a second per site)
 *   add --min-similarity X   relevance floor, 0-1 (default 0.8; tune it on a dry run)
 *   add --force              re-extract every kept page, changed or not, and send no If-None-Match
 *   add --concurrency N      colleges at a time (default 3, at most 8)
 *
 * Before anything is fetched it prints the run's ceiling (colleges x max pages x Haiku's price per page); each
 * college's line then shows the estimate for the pages it will actually extract, and what was spent.
 *
 * Needs SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY (and ANTHROPIC_API_KEY unless --dry-run), and
 * migrations 20261124000007, 20261222000001 and 20261229100001. Model calls spend the "college-features" system
 * budget (1,500 a month, shared with ingest:features). The first run downloads the embedding model (about 130 MB).
 * NEVER point this at production from a laptop's .env by accident: production runs go through the by-hand workflow
 * (.github/workflows/crawl-v2-refresh.yml).
 */

const args = process.argv.slice(2);
const usage =
  "Usage: npm run ingest:crawl-v2 -- [--max-colleges N | --college <id,...>] [--dry-run] [--force] [--max-pages N] [--max-fetches N] [--min-similarity X] [--concurrency N]";
const withValue = new Set(["--max-colleges", "--college", "--max-pages", "--max-fetches", "--min-similarity", "--concurrency"]);
const known = new Set([...withValue, "--dry-run", "--force"]);
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (!known.has(a)) {
    console.error(`Unknown argument: ${a}\n${usage}`);
    process.exit(1);
  }
  if (withValue.has(a)) i++;
}
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const int = (name: string, dflt: number, min: number, max: number) => {
  const raw = value(name);
  const n = raw === undefined ? dflt : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.error(`--${name} takes a whole number from ${min} to ${max}.\n${usage}`);
    process.exit(1);
  }
  return n;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const collegeArg = value("college");
const collegeIds = collegeArg === undefined ? undefined : [...new Set(collegeArg.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
if (collegeIds && (!collegeIds.length || collegeIds.some((id) => !UUID.test(id)))) {
  console.error(`--college takes catalog ids (uuids), comma-separated.\n${usage}`);
  process.exit(1);
}
const maxColleges = int("max-colleges", collegeIds ? Math.max(collegeIds.length, 1) : 20, 1, 2000);
const maxExtractPages = int("max-pages", 60, 1, 200);
const maxFetches = int("max-fetches", 300, 10, 2000);
const concurrency = int("concurrency", 3, 1, 8);
const simRaw = value("min-similarity");
const minSimilarity = simRaw === undefined ? 0.8 : Number(simRaw);
if (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
  console.error(`--min-similarity takes a number from 0 to 1.\n${usage}`);
  process.exit(1);
}
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

// After the arguments: importing the job reads the environment (src/env.ts), which fails loudly when it's incomplete.
const { runCrawlV2Job } = await import("../../src/lib/ingest/crawlV2Run.js");
const { formatCollegeLine, formatV2Report } = await import("../../src/lib/ingest/crawlV2.js");

const log = {
  info: (o: object, m?: string) => console.log(m ?? "", o),
  warn: (o: object, m?: string) => console.warn(m ?? "", o),
  error: (o: object, m?: string) => console.error(m ?? "", o),
};
const usd = (n: number | null) => (n === null ? "unpriced" : `$${n.toFixed(2)}`);

console.log(
  `${dryRun ? "Dry run (no model calls, nothing written): " : ""}crawl v2 over ${collegeIds ? `${collegeIds.length} college(s)` : `up to ${maxColleges} colleges from the queue`}, ` +
    `up to ${maxExtractPages} extracted pages and ${maxFetches} fetches each, relevance floor ${minSimilarity}${force ? ", forced" : ""}, ${concurrency} at a time.`
);
const outcome = await runCrawlV2Job(
  { collegeIds, maxColleges, maxExtractPages, maxFetches, minSimilarity, dryRun, force, concurrency },
  log,
  {
    onCeiling: (c) =>
      console.log(`Cost ceiling: ${c.colleges} colleges x up to ${maxExtractPages} pages = ${c.pages} pages, ~${c.calls} Haiku calls, at most ~${usd(c.usd)} (unchanged pages cost nothing).`),
    onCollege: (r) => console.log(formatCollegeLine(r)),
  }
);
if (!outcome.ok) {
  console.error(outcome.message);
  process.exit(1);
}
if (outcome.missing.length) console.warn(`Not in the catalog: ${outcome.missing.join(", ")}`);
console.log(`Picked: ${outcome.picked.queued} never crawled, ${outcome.picked.due} due for refresh, ${outcome.picked.byId} by id.`);
console.log("");
console.log(formatV2Report(outcome.report));
process.exit(outcome.report.stoppedBy ? 2 : 0);
