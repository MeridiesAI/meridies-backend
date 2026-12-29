/**
 * From one college's reviewed CDS numbers (one year) to the attribute values list builder v2 reads, stored in
 * college_feature_values with source_type 'cds' and source_year = the fall the CDS describes. Never college_core_features.
 * lib/featurePrecedence.ts then ranks CDS with the other official sources, above counselor notes and scrapes.
 *
 * `raw` keeps the number in its natural unit (%, $, SAT points), `value` is the 0-1 scale scoring reads. The scales are
 * fixed anchors here (`CDS_ANCHORS`), not percentiles across the imported colleges, so a value doesn't move when another
 * college is imported; scoring can re-rank from `raw` later without re-extracting.
 *
 *   small_classes     share of I-3 class sections with fewer than 20 students            (core feature, scored today)
 *   greek_life        mean of % men in fraternities and % women in sororities, /40        (core feature, scored today)
 *   residential       % undergraduates in college housing                                 (core feature, scored today)
 *   pct_need_met      H2 line i, undergraduates (else first-years)                        (financial aid factor)
 *   merit_share       H2A line n / H2 line a: undergraduates with no need given merit aid (financial aid factor)
 *   merit_avg_award   H2A line o, $ / 40,000                                              (financial aid factor)
 *   financial_aid     the known factors above, equal weights (spec default)               (parameter 2, read in phase 3)
 *   admit_rate        C1 admitted / applied, %                                            (odds input; raw read)
 *   sat_mid           C9 composite 50th, else mean of 25th and 75th, else section sums    (odds input; raw read)
 *   gpa_mid           C12 average high school GPA                                         (odds input; raw read)
 *
 * Pure: no I/O.
 */

import type { CdsFieldKey } from "./cdsFields.js";

export const CDS_ANCHORS = {
  /** % of men and women in Greek life at which greek_life reads 1 ("a large part of social life"). */
  greekFull: 40,
  /** Average merit award at which merit_avg_award reads 1, $. */
  meritAwardFull: 40_000,
} as const;

/** The attributes this module writes; an existing 'cds' row of any of these that a newer CDS no longer supports is removed. */
export const CDS_DERIVED_KEYS = [
  "small_classes",
  "greek_life",
  "residential",
  "pct_need_met",
  "merit_share",
  "merit_avg_award",
  "financial_aid",
  "admit_rate",
  "sat_mid",
  "gpa_mid",
] as const;
export type CdsDerivedKey = (typeof CDS_DERIVED_KEYS)[number];

/** The odds inputs: their `raw` is what v2 odds read (lib/listV2Load.ts), in ListSchool's units. */
export const CDS_ODDS_KEYS = ["admit_rate", "sat_mid", "gpa_mid"] as const;

export type DerivedValue = { featureKey: CdsDerivedKey; value: number; raw: number; quote: string };

type Nums = Partial<Record<CdsFieldKey, number>>;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const round = (x: number, dp = 4) => Math.round(x * 10 ** dp) / 10 ** dp;
const known = (x: number | undefined): x is number => typeof x === "number" && Number.isFinite(x);

export function deriveCds(n: Nums, cdsYear: string): DerivedValue[] {
  const out: DerivedValue[] = [];
  const put = (featureKey: CdsDerivedKey, value: number, raw: number, sections: string) =>
    out.push({ featureKey, value: round(clamp01(value)), raw: round(raw, 2), quote: `Common Data Set ${cdsYear}, ${sections}` });

  // Class size: sections under 20 of all sections.
  const bins = [n.i3_sections_2_9, n.i3_sections_10_19, n.i3_sections_20_29, n.i3_sections_30_39, n.i3_sections_40_49, n.i3_sections_50_99, n.i3_sections_100_plus];
  if (bins.every(known)) {
    const total = (bins as number[]).reduce((a, b) => a + b, 0);
    if (total > 0) {
      const share = (100 * ((bins[0] as number) + (bins[1] as number))) / total;
      put("small_classes", share / 100, share, "I-3");
    }
  }

  const greek = [n.f1_pct_fraternity_ug, n.f1_pct_sorority_ug].filter(known);
  if (greek.length) {
    const pct = greek.reduce((a, b) => a + b, 0) / greek.length;
    put("greek_life", pct / CDS_ANCHORS.greekFull, pct, "F1");
  }

  if (known(n.f1_pct_housing_ug)) put("residential", n.f1_pct_housing_ug / 100, n.f1_pct_housing_ug, "F1");

  const aid: number[] = [];
  const needMet = known(n.h2_pct_need_met_ug) ? n.h2_pct_need_met_ug : n.h2_pct_need_met_fy;
  if (known(needMet)) {
    put("pct_need_met", needMet / 100, needMet, "H2 line i");
    aid.push(clamp01(needMet / 100));
  }
  if (known(n.h2a_merit_count_ug) && known(n.h2_ft_undergrads) && n.h2_ft_undergrads > 0 && n.h2a_merit_count_ug <= n.h2_ft_undergrads) {
    const pct = (100 * n.h2a_merit_count_ug) / n.h2_ft_undergrads;
    put("merit_share", pct / 100, pct, "H2 line a, H2A line n");
    aid.push(clamp01(pct / 100));
  }
  if (known(n.h2a_merit_avg_ug)) {
    put("merit_avg_award", n.h2a_merit_avg_ug / CDS_ANCHORS.meritAwardFull, n.h2a_merit_avg_ug, "H2A line o");
    aid.push(clamp01(n.h2a_merit_avg_ug / CDS_ANCHORS.meritAwardFull));
  }
  if (aid.length) {
    const v = aid.reduce((a, b) => a + b, 0) / aid.length;
    put("financial_aid", v, v, "H2/H2A (equal-weight composite)");
  }

  if (known(n.c1_applied) && known(n.c1_admitted) && n.c1_applied > 0 && n.c1_admitted <= n.c1_applied) {
    const pct = (100 * n.c1_admitted) / n.c1_applied;
    put("admit_rate", pct / 100, pct, "C1");
  }

  const satMid = known(n.c9_sat_composite_50)
    ? n.c9_sat_composite_50
    : known(n.c9_sat_composite_25) && known(n.c9_sat_composite_75)
      ? (n.c9_sat_composite_25 + n.c9_sat_composite_75) / 2
      : [n.c9_sat_ebrw_25, n.c9_sat_ebrw_75, n.c9_sat_math_25, n.c9_sat_math_75].every(known)
        ? ((n.c9_sat_ebrw_25 as number) + (n.c9_sat_ebrw_75 as number) + (n.c9_sat_math_25 as number) + (n.c9_sat_math_75 as number)) / 2
        : null;
  if (satMid != null && satMid >= 400 && satMid <= 1600) put("sat_mid", (satMid - 400) / 1200, satMid, "C9");

  if (known(n.c12_avg_gpa) && n.c12_avg_gpa > 0) put("gpa_mid", n.c12_avg_gpa / 5, n.c12_avg_gpa, "C12");

  return out;
}

/** Consistency warnings a reviewer should look at (not errors: a college's own CDS can be odd). */
export function cdsWarnings(n: Nums): string[] {
  const w: string[] = [];
  const order = (a: CdsFieldKey, b: CdsFieldKey) => {
    if (known(n[a]) && known(n[b]) && (n[a] as number) > (n[b] as number)) w.push(`${a} (${n[a]}) is above ${b} (${n[b]})`);
  };
  order("c1_admitted", "c1_applied");
  order("c21_ed_admitted", "c21_ed_applied");
  order("c9_sat_composite_25", "c9_sat_composite_50");
  order("c9_sat_composite_50", "c9_sat_composite_75");
  order("c9_act_composite_25", "c9_act_composite_50");
  order("c9_act_composite_50", "c9_act_composite_75");
  order("c9_sat_ebrw_25", "c9_sat_ebrw_75");
  order("c9_sat_math_25", "c9_sat_math_75");
  order("h2a_merit_count_ug", "h2_ft_undergrads");
  const c11 = (["c11_pct_gpa_400", "c11_pct_gpa_375", "c11_pct_gpa_350", "c11_pct_gpa_325", "c11_pct_gpa_300", "c11_pct_gpa_250", "c11_pct_gpa_200", "c11_pct_gpa_100", "c11_pct_gpa_below_100"] as const).map((k) => n[k]);
  if (c11.every(known)) {
    const sum = (c11 as number[]).reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 100) > 3) w.push(`C11 percentages add up to ${round(sum, 1)}, not about 100`);
  }
  return w;
}
