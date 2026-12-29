/**
 * List builder v2 odds inputs from the Common Data Set (phase 4). The admit rate, SAT middle and GPA middle a school's
 * odds use come from college_stats / the curated list profile; when that school has a reviewed CDS that is NEWER than
 * the official admissions data, v2 odds use the CDS numbers instead (`raw` of the 'cds' rows admit_rate, sat_mid,
 * gpa_mid that lib/cds/cdsDerive.ts writes). v1 never reads them. Pure.
 *
 * "Newer": the CDS's fall (CDS 2024-2025 -> 2024) is after the official row's `source_year` for that attribute in
 * college_feature_values ('ipeds' or 'scorecard'), else after OFFICIAL_ODDS_FALL, the fall Scorecard's "latest" release
 * carries (college_stats.data_year is only the label "Scorecard latest"). A school with no value at all (most catalog
 * schools have no GPA middle) takes the CDS value whatever its year.
 */

import type { ListSchool } from "../collegesV10.js";

/**
 * The entering fall the official admissions numbers in college_stats describe. Scorecard's latest release carries IPEDS
 * admissions about two cycles back; update this when the Scorecard load is refreshed with a newer release.
 */
export const OFFICIAL_ODDS_FALL = 2023;

export type OddsRow = { collegeId: string; featureKey: string; sourceType: string; sourceYear: number | null; raw: number | null };

type Key = "admit_rate" | "sat_mid" | "gpa_mid";
const FIELD: Record<Key, "admit" | "satMid" | "gpaMid"> = { admit_rate: "admit", sat_mid: "satMid", gpa_mid: "gpaMid" };
const OFFICIAL = new Set(["ipeds", "scorecard"]);

export type OddsOverride = { value: number; newer: boolean; year: number };
export type SchoolOddsOverrides = Partial<Record<"admit" | "satMid" | "gpaMid", OddsOverride>>;

/** Per school, each CDS odds input and whether it is newer than the official one. */
export function cdsOddsOverrides(rows: readonly OddsRow[]): Map<string, SchoolOddsOverrides> {
  const official = new Map<string, number>();
  for (const r of rows) {
    if (!OFFICIAL.has(r.sourceType) || r.sourceYear == null) continue;
    const k = `${r.collegeId}|${r.featureKey}`;
    official.set(k, Math.max(official.get(k) ?? -Infinity, r.sourceYear));
  }
  const out = new Map<string, SchoolOddsOverrides>();
  for (const r of rows) {
    if (r.sourceType !== "cds" || r.sourceYear == null || r.raw == null || !Number.isFinite(r.raw) || !(r.featureKey in FIELD)) continue;
    const officialYear = official.get(`${r.collegeId}|${r.featureKey}`) ?? OFFICIAL_ODDS_FALL;
    const o = out.get(r.collegeId) ?? {};
    o[FIELD[r.featureKey as Key]] = { value: r.raw, newer: r.sourceYear > officialYear, year: r.sourceYear };
    out.set(r.collegeId, o);
  }
  return out;
}

/** Copies of the schools with the CDS odds inputs applied where they win; the originals are untouched. */
export function applyCdsOdds(schools: readonly ListSchool[], overrides: ReadonlyMap<string, SchoolOddsOverrides>): ListSchool[] {
  if (!overrides.size) return [...schools];
  return schools.map((s) => {
    const o = overrides.get(s.collegeId);
    if (!o) return s;
    const next = { ...s };
    for (const f of ["admit", "satMid", "gpaMid"] as const) {
      const c = o[f];
      if (c && (c.newer || next[f] == null)) next[f] = c.value;
    }
    return next;
  });
}
