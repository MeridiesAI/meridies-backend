/**
 * List builder v2 scoring on data we already have (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
 * "Scoring and ranking" steps 2-4 with the review's must-fix 3 and 7 and the smaller fixes). Pure: the loader
 * (lib/listV2Load.ts) reads, this decides.
 *
 * Parameters (each 0-1 for a school, or unknown and skipped, never 0):
 *   net_cost         lower is better: the net price for the student's income range (else the school's average), as a
 *                    percentile across the candidates, inverted. A PUBLIC school is unknown unless the student's home
 *                    state is known and is the school's: federal net price is in-state only.
 *   graduation       mean of the on-time (else overall) graduation rate and first-year retention, as published
 *   career_outcomes  major #1's earnings at the school (best of its CIP groups), percentile; unknown when hidden
 *   program_quality  the major's share of the school's bachelor's degrees, best of the ranked majors weighted
 *                    #1 1.0, #2 0.7, #3 0.4, percentile; 0 when the school has degree data and no matching program
 *   + the ten core features (lib/listContract.ts), picked per source by lib/featurePrecedence.ts
 *
 * Weights: the card sort's (lib/listMatch.ts studentWeights) for the core features; the four official parameters are
 * universal at UNIVERSAL_DEFAULT_WEIGHT (career and program quality only when a major mapped to a CIP group). The form
 * (phase 3) replaces both. A negative (taste) weight scores 1 − v at |w|.
 *
 * Parameter score, pulled toward 0.5 when little is known: (Σ w·v + k·0.5) / (Σ w + k), k = MATCH_CONFIG.shrinkK.
 * Then the parameter score and the opportunity score are each percentile-ranked across the candidates and blended
 * 50/50 (or the one that exists).
 */

import { CORE_FEATURE_KEYS, MATCH_CONFIG, type CoreFeatureKey } from "./listContract.js";
import { UNIVERSAL_DEFAULT_WEIGHT, type FeatureValues, type FeatureWeights, type MatchScore, type TopOpportunity } from "./listMatch.js";

export const SCORING_VERSION_V2 = "v2-official-2026-12";
/**
 * The version logged when the student's PRIVATE income range priced the schools (review of #269). Which schools were
 * shown, and in what order, then depends on that range, so these rows are never used to learn weights: the learning
 * pipeline must skip any version ending "+private". (The logged scores, weights and attributes leave net cost out
 * either way.) Without a range, net cost is the school's published average and nothing private shaped the list.
 */
export const SCORING_VERSION_V2_PRIVATE = `${SCORING_VERSION_V2}+private`;

/**
 * The version an impression row logs: "+learned" when stored learned weights (lib/listLearnedWeights.ts) changed any of
 * the student's weights, then "+private" when the student's own income range priced the schools (always last, so
 * isLearnableScoringVersion keeps refusing it).
 */
export function scoringVersionV2(o: { learned: boolean; privateIncome: boolean }): string {
  return `${SCORING_VERSION_V2}${o.learned ? "+learned" : ""}${o.privateIncome ? "+private" : ""}`;
}

/** Whether learning may use an impression row of this scoring version: never one priced by a private income range. */
export const isLearnableScoringVersion = (version: string | null | undefined): boolean => !!version && !version.endsWith("+private");

/** True when the student's own income range (not the published average) priced the schools. */
export const usesPrivateIncome = (student: Pick<V2Student, "incomeBand">): boolean =>
  student.incomeBand != null && Object.prototype.hasOwnProperty.call(INCOME_BAND_KEYS, student.incomeBand);

export const V2_PARAMS = ["net_cost", "graduation", "career_outcomes", "program_quality"] as const;
export type V2Param = (typeof V2_PARAMS)[number];
export type V2Key = V2Param | CoreFeatureKey;

/** Never logged: a school's net cost for the student's range would reveal the range (spec must-fix 6). */
export const UNLOGGED_ATTRIBUTES: ReadonlySet<string> = new Set(["net_cost"]);

/** The income ranges of student_list_private_answers, and the Scorecard band each reads. */
export const INCOME_BAND_KEYS: Readonly<Record<string, string>> = {
  "0-30k": "0-30000",
  "30-48k": "30001-48000",
  "48-75k": "48001-75000",
  "75-110k": "75001-110000",
  "110k+": "110001-plus",
};

/** Program quality credit by the major's rank. */
export const MAJOR_RANK_WEIGHT = [1, 0.7, 0.4] as const;

export type V2Student = {
  /** CIP groups per ranked major (up to 3), each possibly empty when that major mapped to nothing. */
  majors: string[][];
  incomeBand: string | null;
  homeState: string | null;
};

export type V2School = {
  collegeId: string;
  control: string | null;
  state: string | null;
  netPriceByIncome: Readonly<Record<string, number>>;
  avgNetPrice: number | null;
  gradRate: number | null;
  retention: number | null;
  /**
   * Bachelor's programs by 4-digit CIP: degrees awarded and earnings. The loader fills only the student's own groups;
   * when `totalAwards` is absent this map is taken to hold every program (the total is summed from it).
   */
  programs: ReadonlyMap<string, { awards: number | null; earnings: number | null }>;
  /** The school's total bachelor's degrees awarded; null = no program data (unknown). Absent: sum `programs`. */
  totalAwards?: number | null;
  core: FeatureValues;
};

const known = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const round4 = (v: number | null) => (v == null ? null : Math.round(v * 10_000) / 10_000);

/** Mid-rank percentile of each known value, 0-1 (a lone value 0.5). Unknown ids are left out. */
export function percentileRank(raw: ReadonlyMap<string, number | null>): Map<string, number> {
  const vals = [...raw].filter((e): e is [string, number] => known(e[1]));
  const out = new Map<string, number>();
  if (vals.length === 1) out.set(vals[0]![0], 0.5);
  if (vals.length <= 1) return out;
  const sorted = vals.map(([, v]) => v).sort((a, b) => a - b);
  for (const [id, v] of vals) {
    let less = 0;
    let equal = 0;
    for (const s of sorted) {
      if (s < v) less++;
      else if (s === v) equal++;
    }
    out.set(id, (less + (equal - 1) / 2) / (vals.length - 1));
  }
  return out;
}

/** The net price that applies to this student at this school, dollars, or null when it can't be known. */
export function netPriceFor(student: V2Student, school: V2School): number | null {
  if (school.control === "public" && (!student.homeState || !school.state || student.homeState !== school.state)) return null;
  const band = student.incomeBand ? INCOME_BAND_KEYS[student.incomeBand] : undefined;
  const byBand = band ? school.netPriceByIncome[band] : undefined;
  return known(byBand) ? byBand : known(school.avgNetPrice) ? school.avgNetPrice : null;
}

function graduationOf(s: V2School): number | null {
  const xs = [s.gradRate, s.retention].filter(known);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function earningsOf(student: V2Student, s: V2School): number | null {
  let best: number | null = null;
  for (const c of student.majors[0] ?? []) {
    const e = s.programs.get(c)?.earnings;
    if (known(e) && (best == null || e > best)) best = e;
  }
  return best;
}

function qualityOf(student: V2Student, s: V2School): number | null {
  if (!student.majors.some((m) => m.length)) return null;
  let total = 0;
  if (s.totalAwards !== undefined) total = s.totalAwards ?? 0;
  else for (const p of s.programs.values()) if (known(p.awards)) total += p.awards;
  if (!(total > 0)) return null;
  let best = 0;
  student.majors.slice(0, MAJOR_RANK_WEIGHT.length).forEach((cips, i) => {
    let awards = 0;
    for (const c of cips) awards = Math.max(awards, s.programs.get(c)?.awards ?? 0);
    best = Math.max(best, MAJOR_RANK_WEIGHT[i]! * (awards / total));
  });
  return best;
}

/** Each school's parameter values (0-1 or absent), with the per-list parameters percentile-ranked across `schools`. */
export function v2Values(student: V2Student, schools: readonly V2School[]): Map<string, Partial<Record<V2Key, number>>> {
  const net = percentileRank(new Map(schools.map((s) => [s.collegeId, netPriceFor(student, s)])));
  const career = percentileRank(new Map(schools.map((s) => [s.collegeId, earningsOf(student, s)])));
  const quality = percentileRank(new Map(schools.map((s) => [s.collegeId, qualityOf(student, s)])));
  const out = new Map<string, Partial<Record<V2Key, number>>>();
  for (const s of schools) {
    const v: Partial<Record<V2Key, number>> = {};
    for (const k of CORE_FEATURE_KEYS) {
      const x = s.core[k];
      if (known(x)) v[k] = Math.min(1, Math.max(0, x));
    }
    if (net.has(s.collegeId)) v.net_cost = 1 - net.get(s.collegeId)!;
    const g = graduationOf(s);
    if (known(g)) v.graduation = Math.min(1, Math.max(0, g));
    if (career.has(s.collegeId)) v.career_outcomes = career.get(s.collegeId)!;
    if (quality.has(s.collegeId)) v.program_quality = quality.get(s.collegeId)!;
    out.set(s.collegeId, v);
  }
  return out;
}

/** The v2 weights: the card sort's core weights plus the official parameters' defaults. */
export function v2Weights(core: FeatureWeights, student: V2Student): Record<V2Key, number> {
  const hasMajor = student.majors.some((m) => m.length > 0);
  return {
    ...core,
    net_cost: UNIVERSAL_DEFAULT_WEIGHT,
    graduation: UNIVERSAL_DEFAULT_WEIGHT,
    career_outcomes: hasMajor ? UNIVERSAL_DEFAULT_WEIGHT : 0,
    program_quality: hasMajor ? UNIVERSAL_DEFAULT_WEIGHT : 0,
  };
}

/** The thin-data-safe parameter score, or null when no weighted parameter is known. */
export function parameterScore(weights: Readonly<Record<string, number>>, values: Readonly<Record<string, number | undefined>>, k: number = MATCH_CONFIG.shrinkK): number | null {
  let num = 0;
  let den = 0;
  for (const [key, w] of Object.entries(weights)) {
    const v = values[key];
    if (!w || !known(v)) continue;
    const value = w < 0 ? 1 - v : v;
    num += Math.abs(w) * value;
    den += Math.abs(w);
  }
  return den === 0 ? null : (num + k * 0.5) / (den + k);
}

export type V2Opportunity = { raw: number | null; top: TopOpportunity[] };

/** Every school's v2 scores: parameter and opportunity scores percentile-ranked across the list, then blended. */
export function scoreV2(
  weights: Readonly<Record<string, number>>,
  values: ReadonlyMap<string, Readonly<Record<string, number | undefined>>>,
  opportunities: ReadonlyMap<string, V2Opportunity>,
  ids: readonly string[]
): Map<string, MatchScore> {
  const param = new Map(ids.map((id) => [id, parameterScore(weights, values.get(id) ?? {})] as const));
  const paramPct = percentileRank(param);
  const oppPct = percentileRank(new Map(ids.map((id) => [id, opportunities.get(id)?.raw ?? null] as const)));
  const out = new Map<string, MatchScore>();
  for (const id of ids) {
    const p = paramPct.get(id) ?? null;
    const o = oppPct.get(id) ?? null;
    const blended = p == null ? o : o == null ? p : MATCH_CONFIG.coreShare * p + MATCH_CONFIG.opportunityShare * o;
    out.set(id, {
      matchScore: round4(blended),
      coreScore: round4(param.get(id) ?? null),
      opportunityScore: round4(o),
      topOpportunities: opportunities.get(id)?.top ?? [],
    });
  }
  return out;
}

/** What a logged impression keeps of a school's values: everything but the ones that could reveal a private answer. */
export function loggedAttributes(values: Readonly<Record<string, number | undefined>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(values)) if (known(v) && !UNLOGGED_ATTRIBUTES.has(k)) out[k] = Math.round(v * 10_000) / 10_000;
  return out;
}
