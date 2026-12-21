import assert from "node:assert/strict";
import { test } from "node:test";
import type { CollegeSiteInfo, SiteInfoOutcome, SiteInfoRow } from "../../src/lib/collegeSiteInfo.js";
import {
  cycleOf,
  formatSiteFacts,
  officialRows,
  parseDeadlineDate,
  refreshSiteFacts,
  runSiteFacts,
  type OfficialRow,
  type SiteFactsDeps,
  type SiteFactsResult,
} from "../../src/lib/ingest/siteFactsStep.js";
import type { SitePage } from "../../src/lib/links.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const college = { id: "c1", name: "Example College", website: "example.edu" };

const home = { finalUrl: "https://example.edu/", text: "Welcome", links: [], meta: { finalUrl: "https://example.edu/", title: "Example", description: null } } as unknown as SitePage;

const info = (over: Partial<CollegeSiteInfo> = {}): CollegeSiteInfo => ({
  sourceUrl: "https://example.edu/",
  pages: ["https://example.edu/", "https://example.edu/apply"],
  about: "A small college.",
  deadlines: [{ plan: "ED", date: "November 1", evidence: "Early Decision: November 1" }],
  testPolicy: { text: "Test optional.", evidence: "We are test optional" },
  essaysRecs: null,
  programs: ["Biology"],
  fetchedAt: NOW.toISOString(),
  scraped: true,
  ...over,
});

const savedRow = (daysOld: number, model: string | null): SiteInfoRow => ({
  college_id: "c1",
  source_url: "https://example.edu/",
  pages: [],
  about: "Old",
  deadlines: [],
  test_policy: null,
  essays_recs: null,
  programs: [],
  fetched_at: new Date(NOW.getTime() - daysOld * 86_400_000).toISOString(),
  model,
});

const PAGES = [
  { url: "https://example.edu/", text: "Welcome to Example College." },
  { url: "https://example.edu/apply", text: "Early Decision: November 1. We are test optional." },
];

function deps(over: Partial<SiteFactsDeps> & { row?: SiteInfoRow | null; built?: SiteInfoOutcome } = {}) {
  const writes: SiteInfoRow[] = [];
  const official: OfficialRow[][] = [];
  let fetched = 0;
  let built = 0;
  const d: SiteFactsDeps = {
    now: () => NOW,
    readRow: async () => ({ row: over.row ?? null, missing: false }),
    writeRow: async (r) => {
      writes.push(r);
      return "ok";
    },
    fetchHome: async () => {
      fetched++;
      return home;
    },
    buildInfo: async () => {
      built++;
      return { outcome: over.built ?? { info: info(), model: "haiku", note: null, readPages: PAGES }, usage: { inputTokens: 1000, outputTokens: 200 } };
    },
    hasOfficial: async () => false,
    writeOfficial: async (rows) => {
      official.push(rows);
      return "ok";
    },
    ...over,
  };
  return { d, writes, official, calls: () => ({ fetched, built }) };
}

test("a college with no saved facts is read and saved", async () => {
  const { d, writes } = deps();
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "saved");
  assert.equal(r.deadlines, 1);
  assert.equal(r.testPolicy, true);
  assert.equal(r.essaysRecs, false);
  assert.deepEqual(r.usage, { inputTokens: 1000, outputTokens: 200 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.college_id, "c1");
  assert.equal(writes[0]!.model, "haiku");
});

test("the strict deadlines are filed as official dates, with the page they were quoted from", async () => {
  const { d, official } = deps();
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.official, 1);
  assert.deepEqual(official, [
    [
      {
        college_id: "c1",
        admission_cycle: "2026-2027",
        round: "ED",
        deadline: "2026-11-01",
        source_url: "https://example.edu/apply",
        evidence: "Early Decision: November 1",
        checked_at: NOW.toISOString(),
      },
    ],
  ]);
});

test("a dry run counts official dates but files none", async () => {
  const { d, official } = deps();
  const r = await refreshSiteFacts(college, { force: false, dryRun: true }, d);
  assert.equal(r.official, 1);
  assert.equal(official.length, 0);
});

test("no model read, no official dates", async () => {
  const { d, official } = deps({ built: { info: info(), model: null, note: "AI off", readPages: PAGES } });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "saved");
  assert.equal(r.official, 0);
  assert.equal(official.length, 0);
});

test("a missing official table still saves the facts", async () => {
  const { d, writes } = deps({ writeOfficial: async () => "missing" });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "saved");
  assert.equal(r.official, 0);
  assert.match(r.note ?? "", /20261126100002/);
  assert.equal(writes.length, 1);
});

test("a fresh row with deadlines but no official dates is read again", async () => {
  const row = { ...savedRow(10, "haiku"), deadlines: [{ plan: "ED", date: "November 1", evidence: "Early Decision: November 1" }] };
  const { d, calls } = deps({ row });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "saved");
  assert.equal(calls().built, 1);

  const filed = deps({ row, hasOfficial: async () => true });
  assert.equal((await refreshSiteFacts(college, { force: false, dryRun: false }, filed.d)).status, "fresh");
});

test("facts a model read less than 30 days ago are left alone, without fetching", async () => {
  const { d, writes, calls } = deps({ row: savedRow(10, "haiku") });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "fresh");
  assert.deepEqual(calls(), { fetched: 0, built: 0 });
  assert.equal(writes.length, 0);
});

test("--force reads a fresh row again", async () => {
  const { d, writes } = deps({ row: savedRow(10, "haiku") });
  const r = await refreshSiteFacts(college, { force: true, dryRun: false }, d);
  assert.equal(r.status, "saved");
  assert.equal(writes.length, 1);
});

test("old facts are read again", async () => {
  const { d } = deps({ row: savedRow(40, "haiku") });
  assert.equal((await refreshSiteFacts(college, { force: false, dryRun: false }, d)).status, "saved");
});

test("a dry run reads but never writes", async () => {
  const { d, writes } = deps();
  const r = await refreshSiteFacts(college, { force: false, dryRun: true }, d);
  assert.equal(r.status, "dry-run");
  assert.equal(r.deadlines, 1);
  assert.equal(writes.length, 0);
});

test("a thin result never replaces facts a model read", async () => {
  const { d, writes } = deps({ row: savedRow(40, "haiku"), built: { info: info({ deadlines: [], testPolicy: null }), model: null, note: "x" } });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(r.status, "kept");
  assert.equal(writes.length, 0);
});

test("no website, an unreadable site, nothing found: reported, never thrown", async () => {
  const { d } = deps();
  assert.equal((await refreshSiteFacts({ ...college, website: null }, { force: false, dryRun: false }, d)).status, "no-website");

  const down = deps({ fetchHome: async () => Promise.reject(new Error("ECONNRESET")) });
  const r = await refreshSiteFacts(college, { force: false, dryRun: false }, down.d);
  assert.equal(r.status, "no-site");
  assert.match(r.note ?? "", /ECONNRESET/);

  const empty = deps({ built: { info: null, model: null, note: "Nothing usable was found on the school's pages." } });
  assert.equal((await refreshSiteFacts(college, { force: false, dryRun: false }, empty.d)).status, "nothing");

  const boom = deps({ writeRow: async () => Promise.reject(new Error("save failed: 500")) });
  const b = await refreshSiteFacts(college, { force: false, dryRun: false }, boom.d);
  assert.equal(b.status, "failed");
  assert.match(b.note ?? "", /save failed/);
});

test("a missing table is reported as such", async () => {
  const { d } = deps({ readRow: async () => ({ row: null, missing: true }) });
  assert.equal((await refreshSiteFacts(college, { force: false, dryRun: false }, d)).status, "missing-table");
});

test("a website without a scheme is read over https", async () => {
  let asked = "";
  const { d } = deps({
    fetchHome: async (url) => {
      asked = url;
      return home;
    },
  });
  await refreshSiteFacts(college, { force: false, dryRun: false }, d);
  assert.equal(asked, "https://example.edu");
});

test("runSiteFacts reads every college, a few at a time, in order", async () => {
  let running = 0;
  let peak = 0;
  const { d } = deps({
    fetchHome: async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return home;
    },
  });
  const seen: string[] = [];
  const colleges = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, name: `C${i}`, website: "example.edu" }));
  const out = await runSiteFacts(colleges, { force: false, dryRun: false, concurrency: 3 }, d, (r) => seen.push(r.collegeId));
  assert.deepEqual(out.map((r) => r.collegeId), colleges.map((c) => c.id));
  assert.equal(seen.length, 7);
  assert.ok(peak <= 3 && peak >= 2, `peak ${peak}`);
});

test("runSiteFacts stops before the next college once the budget is spent", async () => {
  const refusal = Object.assign(new Error("budget"), { code: "AI_BUDGET_EXCEEDED" });
  const { d, writes } = deps({
    buildInfo: async () => ({ outcome: { info: info({ deadlines: [] }), model: null, note: "x" }, usage: null, aiError: refusal }),
    isBudgetError: (e) => (e as { code?: string }).code === "AI_BUDGET_EXCEEDED",
  });
  const colleges = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `C${i}`, website: "example.edu" }));
  const out = await runSiteFacts(colleges, { force: false, dryRun: false, concurrency: 1 }, d);
  assert.equal(out[0]!.status, "stopped");
  assert.equal(out.length, 1);
  assert.equal(writes.length, 0);
});

test("formatSiteFacts sums the run in words", () => {
  const rows: SiteFactsResult[] = [
    { collegeId: "a", name: "A", status: "saved", deadlines: 3, testPolicy: true, essaysRecs: true, official: 2, note: null, usage: { inputTokens: 10, outputTokens: 2 } },
    { collegeId: "b", name: "B", status: "fresh", deadlines: 0, testPolicy: false, essaysRecs: false, official: 0, note: null, usage: null },
    { collegeId: "c", name: "C", status: "no-site", deadlines: 0, testPolicy: false, essaysRecs: false, official: 0, note: "timeout", usage: null },
  ];
  const text = formatSiteFacts(rows, 0.0123);
  assert.match(text, /Admissions facts: 3 colleges/);
  assert.match(text, /1 saved/);
  assert.match(text, /1 already fresh/);
  assert.match(text, /1 site not read/);
  assert.match(text, /3 deadlines/);
  assert.match(text, /2 filed as official dates/);
  assert.match(text, /\$0\.012/);
});

test("cycleOf turns over on August 1", () => {
  assert.equal(cycleOf(new Date("2026-07-31T12:00:00Z")), "2025-2026");
  assert.equal(cycleOf(new Date("2026-08-01T00:00:00Z")), "2026-2027");
});

test("parseDeadlineDate: plain dates only, placed in the cycle", () => {
  const c = "2026-2027";
  assert.equal(parseDeadlineDate("November 1", c), "2026-11-01");
  assert.equal(parseDeadlineDate("Nov. 1st, 2026", c), "2026-11-01");
  assert.equal(parseDeadlineDate("Friday, November 1", c), "2026-11-01");
  assert.equal(parseDeadlineDate("January 5", c), "2027-01-05");
  assert.equal(parseDeadlineDate("Sept 15", c), "2026-09-15");
  assert.equal(parseDeadlineDate("1/5", c), "2027-01-05");
  assert.equal(parseDeadlineDate("11/01/2026", c), "2026-11-01");
  assert.equal(parseDeadlineDate("1/5/27", c), "2027-01-05");
  // last year's page, a range, a vague date, an impossible day, a word that isn't a month
  assert.equal(parseDeadlineDate("November 1, 2025", c), null);
  assert.equal(parseDeadlineDate("November 1-15", c), null);
  assert.equal(parseDeadlineDate("early November", c), null);
  assert.equal(parseDeadlineDate("February 30", c), null);
  assert.equal(parseDeadlineDate("Novel 1", c), null);
  assert.equal(parseDeadlineDate("January 5, 2026", c), null);
});

test("officialRows keeps only first-year rounds, plain dates, quotes on a page, one date per round", () => {
  const pages = [
    {
      url: "https://example.edu/apply",
      text:
        "Early Decision: November 1. Early Action: November 15. Regular Decision: January 5. Regular Decision applications due January 15. " +
        "Financial aid priority deadline: February 1. Transfer applications: March 1. Rolling admission. Early Decision 2025: November 1.",
    },
  ];
  const d = (plan: string, date: string, evidence: string) => ({ plan, date, evidence }) as CollegeSiteInfo["deadlines"][number];
  const rows = officialRows(
    "c1",
    info({
      deadlines: [
        d("ED", "November 1", "Early Decision: November 1"),
        d("EA", "November 15", "Early Action: November 15"),
        d("RD", "January 5", "Regular Decision: January 5"),
        d("RD", "January 15", "Regular Decision applications due January 15"),
        d("Other", "February 1", "Financial aid priority deadline: February 1"),
        d("Transfer", "March 1", "Transfer applications: March 1"),
        d("ED2", "November 1", "Early Decision 2025: November 1"),
        d("REA", "November 1", "Restrictive Early Action: November 1"),
      ],
    }),
    pages,
    "2026-2027"
  );
  // RD has two dates: none filed. ED2's quote names 2025. REA's quote isn't on the pages.
  assert.deepEqual(
    rows.map((r) => [r.round, r.deadline, r.source_url]),
    [
      ["ED", "2026-11-01", "https://example.edu/apply"],
      ["EA", "2026-11-15", "https://example.edu/apply"],
    ]
  );
});

test("officialRows drops quotes about other kinds of dates", () => {
  const pages = [{ url: "https://example.edu/apply", text: "Early Decision applicants are notified by December 15." }];
  const rows = officialRows(
    "c1",
    info({ deadlines: [{ plan: "ED", date: "December 15", evidence: "Early Decision applicants are notified by December 15" }] }),
    pages,
    "2026-2027"
  );
  assert.deepEqual(rows, []);
});
