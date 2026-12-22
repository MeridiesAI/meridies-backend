/**
 * Read colleges' own websites once and fill college_core_features and college_opportunities
 * (src/lib/ingest/collegeFeatures.ts):
 *
 *   npm run ingest:features -- --limit 20            20 colleges (the default): the most listed across every roster,
 *                                                    then, when lists name fewer, the catalog's highest graduation rates
 *   npm run ingest:features -- --college <id,id,...> these catalog ids, in this order
 *   add --dry-run   crawl and extract, print the yield report, write nothing to the catalog
 *   add --force     read every page again, even those whose text hasn't changed since the last run
 *   add --concurrency N   colleges at a time (default 3, at most 8); each site still gets one request a second
 *   add --rediscover      research every college's pages again (normally once, then yearly or when they go missing)
 *   add --no-research     no research call: read only the pages already saved, plus the sitemap guesses
 *   add --no-facts        skip the admissions facts (below)
 *
 * Then the admissions facts (src/lib/ingest/siteFactsStep.ts): for each college, the same read as College Search's
 * "Look up info & photo" (one Haiku call, every fact quote-checked), saved in college_site_info, and the strictest
 * deadlines filed as official dates in college_round_deadlines, which fill a student's college list. A college read in
 * the last 30 days is skipped (unless --force). A dry run reads and counts but saves nothing.
 *
 * The first time a college is read, one research call (Sonnet 5.5, web search on its own domain, the same
 * "college-features" budget) finds its pages for undergraduates; they are saved in college_page_discovery and read
 * first from then on (src/lib/ingest/pageDiscovery.ts). A dry run researches but saves nothing.
 *
 * Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and ANTHROPIC_API_KEY (from .env), and migrations 20261119000001,
 * 20261124000007 and 20261215000001 applied. Model calls spend the "college-features" system budget (1,500 a month) and write ai_runs
 * rows, dry run or not; a run writes one ai_runs summary row (module college-features, input.kind "run-summary").
 * The report prints each research call's tokens, searches and fetches and an estimated cost (from private.ai_prices).
 * The first run downloads the embedding model (about 130 MB) unless it is a dry run.
 */

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const usage =
  "Usage: npm run ingest:features -- [--limit N | --college <id,...>] [--dry-run] [--force] [--concurrency N] [--rediscover | --no-research] [--no-facts]";
const known = new Set(["--limit", "--college", "--dry-run", "--force", "--concurrency", "--rediscover", "--no-research", "--no-facts"]);
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (!known.has(a)) {
    console.error(`Unknown argument: ${a}\n${usage}`);
    process.exit(1);
  }
  if (a === "--limit" || a === "--college" || a === "--concurrency") i++;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const collegeArg = value("college");
const limitArg = value("limit");
const concurrencyArg = value("concurrency");
if (collegeArg !== undefined && limitArg !== undefined) {
  console.error(`Use --limit or --college, not both.\n${usage}`);
  process.exit(1);
}
const collegeIds = collegeArg === undefined ? undefined : [...new Set(collegeArg.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
if (collegeIds && (!collegeIds.length || collegeIds.some((id) => !UUID.test(id)))) {
  console.error(`--college takes catalog ids (uuids), comma-separated.\n${usage}`);
  process.exit(1);
}
const limit = limitArg === undefined ? 20 : Number(limitArg);
if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
  console.error(`--limit takes a whole number from 1 to 2000.\n${usage}`);
  process.exit(1);
}
const concurrency = concurrencyArg === undefined ? 3 : Number(concurrencyArg);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
  console.error(`--concurrency takes a whole number from 1 to 8.\n${usage}`);
  process.exit(1);
}
const dryRun = flag("dry-run");
const force = flag("force");
const rediscover = flag("rediscover");
const noResearch = flag("no-research");
const noFacts = flag("no-facts");
if (rediscover && noResearch) {
  console.error(`Use --rediscover or --no-research, not both.\n${usage}`);
  process.exit(1);
}

// After the arguments: importing the job reads the environment (src/env.ts), which fails loudly when it's incomplete.
const { runCollegeFeaturesJob } = await import("../../src/lib/ingest/collegeFeaturesRun.js");
const { formatReport, researchCostText } = await import("../../src/lib/ingest/collegeFeatures.js");
const { formatSiteFacts } = await import("../../src/lib/ingest/siteFactsStep.js");

/** Why saved research pages weren't read: ", not read: crawl-delay 4, robots 1". */
const skipText = (skipped: Record<string, number> | undefined) => {
  const parts = Object.entries(skipped ?? {}).filter(([k, n]) => n > 0 && k !== "not-found").map(([k, n]) => `${k} ${n}`);
  return parts.length ? `, not read: ${parts.join(", ")}` : "";
};

const log = {
  info: (o: object, m?: string) => console.log(m ?? "", o),
  warn: (o: object, m?: string) => console.warn(m ?? "", o),
  error: (o: object, m?: string) => console.error(m ?? "", o),
};

console.log(
  `${dryRun ? "Dry run: " : ""}reading ${collegeIds ? `${collegeIds.length} college(s)` : `up to ${limit} colleges (students' lists first, then the catalog)`}` +
    `${force ? ", every page" : ""}${rediscover ? ", researching every college's pages again" : noResearch ? ", no page research" : ""}, ${concurrency} at a time.`
);
let factsHeader = false;
const outcome = await runCollegeFeaturesJob({ collegeIds, limit, dryRun, force, concurrency, rediscover, noResearch, noFacts }, log, (r) => {
  const drops = r.dropped ? Object.entries(r.dropped).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ") : "";
  const rs = r.research;
  const research = rs
    ? ` {${rs.ran ? `research found ${rs.found} pages; ` : ""}${rs.seedsRead}/${rs.seeds} saved pages read${rs.seedsMissing ? `, ${rs.seedsMissing} gone` : ""}` +
      `${skipText(rs.seedsSkipped)}${rs.note ? `; ${rs.note}` : ""}${rs.usage ? `; ${researchCostText({ research: rs, researchUsd: null })}` : ""}}`
    : "";
  const cleanup =
    r.switchedOffByName || r.pageGone || r.pagesReattached
      ? ` <${[r.switchedOffByName ? `${r.switchedOffByName} switched off by name` : "", r.pageGone ? `${r.pageGone} missed (page gone)` : "", r.pagesReattached ? `${r.pagesReattached} moved to the page holding their quote` : ""].filter(Boolean).join(", ")}>`
      : "";
  console.log(
    `  ${r.status.padEnd(10)} ${r.name}: ${r.pagesFetched} pages, ${r.featuresFound} features${r.featuresCleared ? ` (${r.featuresCleared} cleared)` : ""}, ${r.opportunitiesFound} opportunities` +
      `${r.quotesRepaired ? `, ${r.quotesRepaired} quotes kept as the page has them` : ""}${r.note ? ` (${r.note})` : ""}${research}${cleanup}${drops ? ` [dropped: ${drops}]` : ""}`
  );
  for (const x of r.samples) console.log(`      ${x.reason}: ${x.item || "-"}${x.quote ? ` "${x.quote}"` : ""}`);
}, (f) => {
  if (!factsHeader) {
    factsHeader = true;
    console.log("\nAdmissions facts:");
  }
  console.log(
    `  ${f.status.padEnd(13)} ${f.name}: ${f.deadlines} deadlines, ${f.official} official, test policy ${f.testPolicy ? "yes" : "no"}, essays/recs ${f.essaysRecs ? "yes" : "no"}${f.note ? ` (${f.note})` : ""}`
  );
});
if (!outcome.ok) {
  console.error(outcome.message);
  process.exit(1);
}
if (outcome.missing.length) console.warn(`Not in the catalog: ${outcome.missing.join(", ")}`);
console.log("");
console.log(formatReport(outcome.report));
if (!noFacts) {
  console.log("");
  console.log(outcome.report.stoppedBy ? "Admissions facts: not run (the features pass stopped)." : formatSiteFacts(outcome.siteFacts, outcome.siteFactsUsd));
}
process.exit(outcome.report.stoppedBy || outcome.siteFacts.some((f) => f.status === "stopped") ? 2 : 0);
