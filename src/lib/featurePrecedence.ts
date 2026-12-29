/**
 * Which value a college attribute takes when several sources speak to it (list builder v2, spec
 * docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Changes after review", must-fix 2).
 *
 * `college_feature_values` keeps one row per (college, attribute, source), so a scrape never overwrites official
 * data and a source can be corrected without losing the others. The order is decided here, in code, on every read:
 *
 *   official (ipeds, scorecard, clery, eada, cds, computed)  >  the practice's counselor note  >  licensed  >  scraped_v2
 *   >  scraped
 *
 * `eada` is the Equity in Athletics file (Department of Education); `computed` is a value worked out only from
 * official numbers and a fixed public list, never a model or a page (airport distance from the Scorecard coordinates).
 * Both added by 20261229820001. `scraped_v2` is crawl v2's own row (20261229830001; quote-grounded, newer), `scraped`
 * the v1 crawl's (mirrored from college_core_features). v1 lists never see `scraped_v2` rows: lib/listMatchLoad.ts
 * drops them unless the student's counselor has list builder v2.
 *
 * Inside a tier the newer `source_year` wins (a row with no year counts as older than any year), then the newer
 * `extracted_at`. A null value is "the source doesn't say" and is skipped, never read as 0. Pure: no I/O.
 */

export const SOURCE_TYPES = ["ipeds", "scorecard", "clery", "eada", "cds", "computed", "licensed", "scraped", "scraped_v2"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export type FeatureRow = {
  collegeId: string;
  featureKey: string;
  sourceType: SourceType;
  sourceYear: number | null;
  value: number | null;
  extractedAt: string;
};

export type Picked = { value: number; sourceType: SourceType | "counselor" };

/** Higher wins. The counselor note sits between official and licensed; crawl v2's scrape just above v1's. */
const TIER: Record<SourceType | "counselor", number> = {
  ipeds: 4,
  scorecard: 4,
  clery: 4,
  eada: 4,
  cds: 4,
  computed: 4,
  counselor: 3,
  licensed: 2,
  scraped_v2: 1.5,
  scraped: 1,
};

export const isSourceType = (v: unknown): v is SourceType => typeof v === "string" && (SOURCE_TYPES as readonly string[]).includes(v);

const usable = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * True when `a` should win over `b` (both same tier): newer year, then newer extraction, then a fixed order (the
 * position in SOURCE_TYPES), so equal rows never flip between reads.
 */
function newer(a: FeatureRow, b: FeatureRow): boolean {
  const ay = a.sourceYear ?? -Infinity;
  const by = b.sourceYear ?? -Infinity;
  if (ay !== by) return ay > by;
  const at = Date.parse(a.extractedAt) || 0;
  const bt = Date.parse(b.extractedAt) || 0;
  if (at !== bt) return at > bt;
  return SOURCE_TYPES.indexOf(a.sourceType) < SOURCE_TYPES.indexOf(b.sourceType);
}

/**
 * The winning value among one attribute's rows (all for the same college and key), with the practice's own
 * counselor value if it has one. Null when nobody knows.
 */
export function pickFeature(rows: readonly FeatureRow[], counselorValue?: number | null): Picked | null {
  let best: FeatureRow | null = null;
  for (const r of rows) {
    if (!usable(r.value)) continue;
    if (!best || TIER[r.sourceType] > TIER[best.sourceType] || (TIER[r.sourceType] === TIER[best.sourceType] && newer(r, best))) best = r;
  }
  if (usable(counselorValue) && (!best || TIER.counselor > TIER[best.sourceType])) return { value: counselorValue, sourceType: "counselor" };
  return best ? { value: best.value as number, sourceType: best.sourceType } : null;
}

/** Every college's winning values, keyed college -> attribute -> value. Attributes nobody knows are left out. */
export function pickAll(rows: readonly FeatureRow[]): Map<string, Record<string, number>> {
  const grouped = new Map<string, FeatureRow[]>();
  for (const r of rows) {
    const k = `${r.collegeId}\u0000${r.featureKey}`;
    const list = grouped.get(k);
    if (list) list.push(r);
    else grouped.set(k, [r]);
  }
  const out = new Map<string, Record<string, number>>();
  for (const list of grouped.values()) {
    const picked = pickFeature(list);
    if (!picked) continue;
    const { collegeId, featureKey } = list[0]!;
    out.set(collegeId, { ...(out.get(collegeId) ?? {}), [featureKey]: picked.value });
  }
  return out;
}
