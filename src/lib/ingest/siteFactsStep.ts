/**
 * The college features ingest's admissions-facts step (`npm run ingest:features`, after the features pass): for each
 * college, the same read as College Search's "Look up info & photo" (lib/collegeSiteInfo.ts: the home page, up to
 * three admissions/apply pages, one Haiku read, every fact kept only with a quote the pages contain), saved in
 * `college_site_info`, so every college the job reads has its deadlines, test policy and essay requirements without
 * anyone pressing Look up.
 *
 * Then the strictest of those deadlines are filed as OFFICIAL dates in `college_round_deadlines`
 * (20261126100002), the table a student's college list fills its "Due" date from (lib/officialDeadlines.ts).
 * `officialRows` keeps a deadline only when every one of these holds:
 *   - its plan is ED, ED2, EA, REA or RD (Rolling has no date; Transfer and Other aren't first-year rounds);
 *   - its date is a plain calendar date ("November 1", "Nov. 1, 2026", "11/1/2026", a weekday in front is fine),
 *     which becomes a real date in the current admission cycle (July-December the cycle's first year, January-June
 *     its second; a year written on the page must be one of the two);
 *   - its quote names no other kind of date (financial aid, scholarships, notification, deposits, housing,
 *     interviews, portfolios, transfer, international or graduate applicants) and no year before the cycle
 *     (last year's page);
 *   - its quote is found on one of the pages read, which becomes `source_url`;
 *   - no other quote on the pages gives the same round a different date (ambiguous: none is filed).
 * Anything else stays only in `college_site_info`, where it was before.
 *
 * Rules here, I/O handed in, so it is tested with stand-ins (test/unit/site-facts-step.test.ts). Never throws: a
 * college's failure is its own result; only a budget refusal of the model call stops the run.
 */
import { isFresh, normalizeForQuote, toSiteInfo, toSiteInfoRow, type CollegeSiteInfo, type SiteInfoOutcome, type SiteInfoRow } from "../collegeSiteInfo.js";
import type { SitePage } from "../links.js";

export type SiteFactsStatus = "saved" | "fresh" | "dry-run" | "kept" | "no-website" | "no-site" | "nothing" | "failed" | "missing-table" | "stopped";

export type OfficialRow = {
  college_id: string;
  admission_cycle: string;
  round: "ED" | "ED2" | "EA" | "REA" | "RD";
  deadline: string;
  source_url: string;
  evidence: string;
  checked_at: string;
};

export type SiteFactsResult = {
  collegeId: string;
  name: string;
  status: SiteFactsStatus;
  /** Deadlines read (every plan), test policy and essay requirements found. */
  deadlines: number;
  testPolicy: boolean;
  essaysRecs: boolean;
  /** Official dates filed (or, in a dry run, that would be). */
  official: number;
  note: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
};

export type SiteFactsDeps = {
  now?: () => Date;
  /** The saved `college_site_info` row; `missing` when the table isn't there. Never throws. */
  readRow(collegeId: string): Promise<{ row: SiteInfoRow | null; missing: boolean }>;
  writeRow(row: SiteInfoRow): Promise<"ok" | "missing">;
  fetchHome(url: string): Promise<SitePage>;
  /** buildSiteInfo, plus the model call's tokens and the error it threw, if any (buildSiteInfo swallows it). */
  buildInfo(college: { id: string; name: string; website: string }, home: SitePage): Promise<{ outcome: SiteInfoOutcome; usage: { inputTokens: number; outputTokens: number } | null; aiError?: unknown }>;
  /** Whether the college has any official date this cycle; null when the table isn't there. Optional. */
  hasOfficial?(collegeId: string, cycle: string): Promise<boolean | null>;
  /** Upserts official dates; "missing" when the table isn't there. Optional: without it nothing is filed. */
  writeOfficial?(rows: OfficialRow[]): Promise<"ok" | "missing">;
  /** A model error that should end the run (the AI budget's refusal). */
  isBudgetError?(err: unknown): boolean;
  log?: { warn(o: object, m?: string): void };
};

const message = (err: unknown) => (err instanceof Error ? err.message : "failed");

/** "2026-2027": the cycle turns over August 1 (the same key as lib/supplementDocs.ts's currentCycle). */
export function cycleOf(now: Date): string {
  const y = now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return `${y}-${y + 1}`;
}

// ---- Which deadlines are official ---------------------------------------------------------

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function monthIndex(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w === "sept") return 8;
  const i = MONTHS.findIndex((m) => m === w || (w.length === 3 && m.startsWith(w)));
  return i;
}

/**
 * A written date as an ISO day in `cycle`, or null. Only plain dates: "November 1", "Nov. 1st, 2026",
 * "Friday, November 1", "11/1", "11/01/2026". Ranges, "early November" and anything else are null.
 */
export function parseDeadlineDate(text: string, cycle: string): string | null {
  const [start, end] = cycle.split("-").map(Number) as [number, number];
  const t = text.trim().replace(/\s+/g, " ");
  let month = -1;
  let day = 0;
  let year: number | null = null;
  const named = /^(?:[a-z]+day,? )?([a-z]+\.?) (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?\.?$/i.exec(t);
  const numeric = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/.exec(t);
  if (named) {
    month = monthIndex(named[1]!);
    day = Number(named[2]);
    year = named[3] ? Number(named[3]) : null;
  } else if (numeric) {
    month = Number(numeric[1]) - 1;
    day = Number(numeric[2]);
    year = numeric[3] ? (numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3])) : null;
  } else {
    return null;
  }
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const inferred = month >= 6 ? start : end;
  if (year !== null && year !== start && year !== end) return null;
  const y = year ?? inferred;
  const d = new Date(Date.UTC(y, month, day));
  if (d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
  // The table's own rule: July 1 of the first year to August 31 of the second.
  if (d < new Date(Date.UTC(start, 6, 1)) || d > new Date(Date.UTC(end, 7, 31))) return null;
  return d.toISOString().slice(0, 10);
}

/** A quote about some other date than a first-year application deadline. */
const OTHER_DATE =
  /financial aid|fafsa|css profile|scholarship|notif|release|deposit|reply|housing|interview|portfolio|audition|transfer|international|graduate|visit|tour|open house|enroll|orientation/;

const ROUND_OF: Partial<Record<string, OfficialRow["round"]>> = { ED: "ED", ED2: "ED2", EA: "EA", REA: "REA", RD: "RD" };

/** The deadlines that may be filed as official, by the rules in this file's header. */
export function officialRows(
  collegeId: string,
  info: CollegeSiteInfo,
  pages: Array<{ url: string; text: string }>,
  cycle: string
): OfficialRow[] {
  const [start] = cycle.split("-").map(Number) as [number, number];
  const folded = pages.map((p) => ({ url: p.url, hay: normalizeForQuote(p.text) }));
  const byRound = new Map<OfficialRow["round"], OfficialRow | null>();
  for (const d of info.deadlines) {
    const round = ROUND_OF[d.plan];
    if (!round) continue;
    const quote = normalizeForQuote(d.evidence);
    if (OTHER_DATE.test(quote)) continue;
    if ((quote.match(/(?<!\d)(?:19|20)\d\d(?!\d)/g) ?? []).some((y) => Number(y) < start)) continue;
    const deadline = parseDeadlineDate(d.date, cycle);
    if (!deadline) continue;
    const page = folded.find((p) => p.hay.includes(quote));
    if (!page) continue;
    const row: OfficialRow = {
      college_id: collegeId,
      admission_cycle: cycle,
      round,
      deadline,
      source_url: page.url,
      evidence: d.evidence.slice(0, 300),
      checked_at: info.fetchedAt,
    };
    if (!byRound.has(round)) byRound.set(round, row);
    else if (byRound.get(round)?.deadline !== deadline) byRound.set(round, null);
  }
  return [...byRound.values()].filter((r): r is OfficialRow => r !== null);
}

// ---- One college --------------------------------------------------------------------------

export async function refreshSiteFacts(
  college: { id: string; name: string; website: string | null },
  o: { force: boolean; dryRun: boolean },
  d: SiteFactsDeps
): Promise<SiteFactsResult> {
  const result: SiteFactsResult = {
    collegeId: college.id,
    name: college.name,
    status: "failed",
    deadlines: 0,
    testPolicy: false,
    essaysRecs: false,
    official: 0,
    note: null,
    usage: null,
  };
  const done = (status: SiteFactsStatus, note: string | null = null) => ({ ...result, status, note });
  if (!college.website) return done("no-website");
  const now = d.now?.() ?? new Date();
  const cycle = cycleOf(now);

  try {
    const stored = await d.readRow(college.id);
    if (stored.missing) return done("missing-table", "Apply the college_site_info migration first.");
    if (!o.force && isFresh(stored.row, now)) {
      // A fresh read is enough, unless it found deadlines that never reached the official table.
      const saved = toSiteInfo(stored.row);
      const needsOfficial = Boolean(d.writeOfficial && saved?.deadlines.length) && (await d.hasOfficial?.(college.id, cycle)) === false;
      if (!needsOfficial) return done("fresh");
    }

    const url = /^https?:\/\//i.test(college.website) ? college.website : `https://${college.website}`;
    let home: SitePage;
    try {
      home = await d.fetchHome(url);
    } catch (err) {
      return done("no-site", message(err));
    }

    const built = await d.buildInfo({ id: college.id, name: college.name, website: college.website }, home);
    result.usage = built.usage;
    if (built.aiError !== undefined && d.isBudgetError?.(built.aiError)) return done("stopped", message(built.aiError));
    const info = built.outcome.info;
    if (!info) return done("nothing", built.outcome.note);
    result.deadlines = info.deadlines.length;
    result.testPolicy = Boolean(info.testPolicy);
    result.essaysRecs = Boolean(info.essaysRecs);
    // Only the description was kept (no model read): never trade facts a model read for it.
    if (built.outcome.model === null && stored.row?.model) return done("kept", built.outcome.note);

    const rows = built.outcome.model ? officialRows(college.id, info, built.outcome.readPages ?? [], cycle) : [];
    result.official = rows.length;
    if (o.dryRun) return done("dry-run", built.outcome.note);

    if ((await d.writeRow(toSiteInfoRow(college.id, info, built.outcome.model))) === "missing") {
      return done("missing-table", "Apply the college_site_info migration first.");
    }
    if (rows.length && d.writeOfficial) {
      const wrote = await d.writeOfficial(rows);
      if (wrote === "missing") {
        result.official = 0;
        return done("saved", "official dates not filed: apply 20261126100002 first");
      }
    } else {
      result.official = 0;
    }
    return done("saved", built.outcome.note);
  } catch (err) {
    d.log?.warn({ college: college.id, err: message(err) }, "college site facts: failed");
    return done("failed", message(err));
  }
}

// ---- The run ------------------------------------------------------------------------------

/** Every college, `concurrency` at a time, results in the colleges' order. A budget refusal stops before the next. */
export async function runSiteFacts(
  colleges: Array<{ id: string; name: string; website: string | null }>,
  o: { force: boolean; dryRun: boolean; concurrency?: number },
  d: SiteFactsDeps,
  onResult?: (r: SiteFactsResult) => void
): Promise<SiteFactsResult[]> {
  const results: Array<SiteFactsResult | undefined> = new Array(colleges.length);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < colleges.length) {
      const i = next++;
      const r = await refreshSiteFacts(colleges[i]!, o, d);
      results[i] = r;
      if (r.status === "stopped") stopped = true;
      onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 3, 8)) }, worker));
  return results.filter((r): r is SiteFactsResult => r !== undefined);
}

/** The run in a few lines for the script's report. `usd`: the model calls' estimated cost, null when unpriced. */
export function formatSiteFacts(results: SiteFactsResult[], usd: number | null): string {
  const count = (s: SiteFactsStatus) => results.filter((r) => r.status === s).length;
  const parts: Array<[number, string]> = [
    [count("saved"), "saved"],
    [count("dry-run"), "read (dry run, nothing saved)"],
    [count("fresh"), "already fresh"],
    [count("kept"), "kept (no model read)"],
    [count("no-website"), "no website"],
    [count("no-site"), "site not read"],
    [count("nothing"), "nothing found"],
    [count("failed"), "failed"],
    [count("missing-table"), "table missing"],
    [count("stopped"), "stopped by the AI budget"],
  ];
  const sum = (f: (r: SiteFactsResult) => number) => results.reduce((n, r) => n + f(r), 0);
  const read = results.filter((r) => r.usage);
  const cost = usd === null ? "unpriced" : `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
  return [
    `Admissions facts: ${results.length} colleges: ${parts.filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}`).join(", ") || "none"}.`,
    `  found ${sum((r) => r.deadlines)} deadlines, ${sum((r) => (r.testPolicy ? 1 : 0))} test policies, ${sum((r) => (r.essaysRecs ? 1 : 0))} essay/rec requirements; ` +
      `${sum((r) => r.official)} filed as official dates.`,
    `  ${read.length} model reads, ${sum((r) => r.usage?.inputTokens ?? 0).toLocaleString("en-US")} in / ${sum((r) => r.usage?.outputTokens ?? 0).toLocaleString("en-US")} out tokens, ${cost}.`,
  ].join("\n");
}
