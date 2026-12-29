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
 * Two paths (2026-12-28): with form answers, the 17 parameters (lib/listV2Params.ts, preferences from
 * lib/listV2Form.ts, values from `v2FormValues`); without, the card-sort path above (`v2Values` / `v2Weights`), plus
 * program availability (CIP credit: same 4-digit group 1.0, same 2-digit family 0.4) when a major mapped.
 *
 * Parameter score, pulled toward 0.5 when little is known: (Σ w·v + k·0.5) / (Σ w + k), k = MATCH_CONFIG.shrinkK.
 * Then the parameter score and the opportunity score are each percentile-ranked across the candidates and blended
 * 50/50 (or the one that exists).
 */

import { milesBetween } from "./collegesV10.js";
import { CORE_FEATURE_KEYS, MATCH_CONFIG, type CoreFeatureKey } from "./listContract.js";
import { UNIVERSAL_DEFAULT_WEIGHT, type FeatureValues, type FeatureWeights, type MatchScore, type TopOpportunity } from "./listMatch.js";
import { preferenceWeights, REGION_OPTIONS, SETTING_OPTIONS, type ListPreferences } from "./listV2Form.js";
import {
  ATTRIBUTES,
  CIP_CREDIT,
  composite,
  existenceOf,
  MAJOR_RANK_WEIGHT,
  paramValue,
  PARAMS,
  PARAM_KEYS,
  PRIVATE_ATTRIBUTES,
  PRIVATE_PARAMS,
  RATIO_SCALE,
  scoreCloser,
  scoreLower,
  scoreMore,
  scoreOrdinal,
  type AttributeKey,
  type ParamKey,
} from "./listV2Params.js";

export { MAJOR_RANK_WEIGHT };

/**
 * The card-sort path (no form answers): the core features by card weight, the four official parameters and program
 * availability (CIP match credit, 2026-12-28). Bumped from "v2-official-2026-12" when program availability was added.
 */
export const SCORING_VERSION_V2 = "v2-cards-2026-12";
/** The 17-parameter path (the student has form answers; lib/listV2Form.ts, lib/listV2Params.ts). */
export const SCORING_VERSION_V2_FORM = "v2-form-2026-12";
/**
 * The version logged when the student's PRIVATE income range priced the schools (review of #269). Which schools were
 * shown, and in what order, then depends on that range, so these rows are never used to learn weights: the learning
 * pipeline must skip any version ending "+private". (The logged scores, weights and attributes leave net cost out
 * either way.) Without a range, net cost is the school's published average and nothing private shaped the list.
 */
export const SCORING_VERSION_V2_PRIVATE = `${SCORING_VERSION_V2}+private`;
export const SCORING_VERSION_V2_FORM_PRIVATE = `${SCORING_VERSION_V2_FORM}+private`;

/**
 * The version an impression row logs: the path's base (card sort "v2-cards-…", or form "v2-form-…"), then "+learned"
 * when stored learned weights (lib/listLearnedWeights.ts) changed any of the student's weights, then "+private" when a
 * private answer shaped the list (the student's own income range priced the schools, or, on the form path, the support
 * services picked count). "+private" is always last, so isLearnableScoringVersion keeps refusing it.
 */
export function scoringVersionV2(o: { path?: "cards" | "form"; learned: boolean; privateIncome: boolean; privateSupport?: boolean }): string {
  const base = o.path === "form" ? SCORING_VERSION_V2_FORM : SCORING_VERSION_V2;
  return `${base}${o.learned ? "+learned" : ""}${o.privateIncome || o.privateSupport ? "+private" : ""}`;
}

/** Whether learning may use an impression row of this scoring version: never one priced by a private income range. */
export const isLearnableScoringVersion = (version: string | null | undefined): boolean => !!version && !version.endsWith("+private");

/** True when the student's own income range (not the published average) priced the schools. */
export const usesPrivateIncome = (student: Pick<V2Student, "incomeBand">): boolean =>
  student.incomeBand != null && Object.prototype.hasOwnProperty.call(INCOME_BAND_KEYS, student.incomeBand);

export const V2_PARAMS = ["net_cost", "graduation", "career_outcomes", "program_quality"] as const;
export type V2Param = (typeof V2_PARAMS)[number];
export type V2Key = V2Param | CoreFeatureKey | "program_availability";

/**
 * Never logged: a school's net cost for the student's range would reveal the range, and its support score which
 * services were picked (spec must-fix 6). Parameter keys (net_cost, support) and their attributes (net_price,
 * support_programs): the logged weights drop the parameters, the logged attributes drop both.
 */
export const UNLOGGED_ATTRIBUTES: ReadonlySet<string> = new Set([...PRIVATE_PARAMS, ...PRIVATE_ATTRIBUTES]);

/** The income ranges of student_list_private_answers, and the Scorecard band each reads. */
export const INCOME_BAND_KEYS: Readonly<Record<string, string>> = {
  "0-30k": "0-30000",
  "30-48k": "30001-48000",
  "48-75k": "48001-75000",
  "75-110k": "75001-110000",
  "110k+": "110001-plus",
};


export type V2Student = {
  /** CIP groups per ranked major (up to 3), each possibly empty when that major mapped to nothing. */
  majors: string[][];
  /**
   * Per ranked major (same order as `majors`), the 6-digit programs it names (lib/cipMatch.ts majorToCip6s), each
   * inside one of that major's groups; empty or absent = a group-level major, matched at 4 digits as before.
   */
  majors6?: string[][];
  incomeBand: string | null;
  homeState: string | null;
  /** Where the student lives (the request's origin), for the distance-from-home attribute; absent = unknown. */
  origin?: { lat: number; lng: number } | null;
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
  /**
   * The 2-digit CIP families of ALL the school's bachelor's programs (list_v2_programs' `families`, 20261229800001),
   * for the 0.4 family credit. Absent or null = not known (before the migration): no family credit.
   */
  families?: ReadonlySet<string> | null;
  /**
   * The 6-digit codes the school reported bachelor's completions for (IPEDS, list_v2_completions, newest year), among
   * the ones asked for: the student's 6-digit programs and the other programs of their groups. Absent or null = no
   * completions data for this school (or none asked): the 4-digit match decides, exactly as before.
   */
  completions?: ReadonlySet<string> | null;
  core: FeatureValues;
  /** The 17-parameter path: every attribute feature value (lib/listV2Params.ts PARAM_FEATURE_KEYS), per-source winner. */
  features?: Readonly<Record<string, number>>;
  studentFacultyRatio?: number | null;
  undergrads?: number | null;
  setting?: string | null;
  lat?: number | null;
  lng?: number | null;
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

/**
 * The school's program rows for one student code: the group's own row, or for a broad major (a 2-digit family, review
 * follow-up 1) every row of the family that list_v2_programs returned (20261229810003).
 */
function rowsFor(s: V2School, cip: string): { awards: number | null; earnings: number | null }[] {
  if (cip.length !== 2) {
    const r = s.programs.get(cip);
    return r ? [r] : [];
  }
  return [...s.programs].filter(([k]) => k.startsWith(cip)).map(([, r]) => r);
}

function earningsOf(student: V2Student, s: V2School): number | null {
  let best: number | null = null;
  for (const c of student.majors[0] ?? []) {
    for (const r of rowsFor(s, c)) if (known(r.earnings) && (best == null || r.earnings > best)) best = r.earnings;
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
    // A group: its degrees; a broad major: the degrees of its whole family.
    for (const c of cips) awards = Math.max(awards, rowsFor(s, c).reduce((a, r) => a + (known(r.awards) ? r.awards : 0), 0));
    best = Math.max(best, MAJOR_RANK_WEIGHT[i]! * (awards / total));
  });
  return best;
}

function totalAwardsOf(s: V2School): number {
  if (s.totalAwards !== undefined) return s.totalAwards ?? 0;
  let total = 0;
  for (const p of s.programs.values()) if (known(p.awards)) total += p.awards;
  return total;
}

/**
 * Program availability (spec "Majors"): per ranked major, 1.0 when the school offers the same 4-digit CIP group, 0.4
 * when it offers only the same 2-digit family (needs `families`), else 0; times the major's rank weight (#1 1.0, #2
 * 0.7, #3 0.4), the best of the three. Null without a mapped major or without program data (college_fields_of_study).
 *
 * 6-digit tiers: when that major names 6-digit programs (`majors6`) AND the school has completions data
 * (`completions`), the same 6-digit code earns 1.0, the same group only (a 4-digit row, or another completions code of
 * the group) 0.7, the family 0.4. Otherwise the 4-digit credit above, so before completions are loaded nothing changes.
 * A broad major (2-digit family) is never 6-digit. The Majors dealbreaker stays 4-digit (lib/listV2.ts).
 */
export function majorMatchOf(student: V2Student, s: V2School): number | null {
  if (!student.majors.some((m) => m.length)) return null;
  if (!(totalAwardsOf(s) > 0)) return null;
  let best = 0;
  student.majors.slice(0, MAJOR_RANK_WEIGHT.length).forEach((cips, i) => {
    if (!cips.length) return;
    const six = (student.majors6?.[i] ?? []).filter((c) => c.length === 6);
    const done = s.completions ?? null;
    const sixDigit = six.length > 0 && done !== null;
    let credit = 0;
    // A broad major (2-digit family) is fully met by any program of the family.
    const hasGroup = (c: string) =>
      c.length === 2 ? rowsFor(s, c).length > 0 || !!s.families?.has(c) : s.programs.has(c) || (sixDigit && [...done!].some((d) => d.startsWith(c)));
    if (sixDigit && six.some((c) => done!.has(c))) credit = CIP_CREDIT.cip6;
    else if (cips.some(hasGroup)) credit = sixDigit ? CIP_CREDIT.group6 : CIP_CREDIT.group;
    else if (s.families && cips.some((c) => s.families!.has(c.slice(0, 2)))) credit = CIP_CREDIT.family;
    best = Math.max(best, MAJOR_RANK_WEIGHT[i]! * credit);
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
    const match = majorMatchOf(student, s);
    if (known(match)) v.program_availability = match;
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
    program_availability: hasMajor ? UNIVERSAL_DEFAULT_WEIGHT : 0,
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

// ---- The 17-parameter path (the student has form answers) ----

/** US Census regions by state (DC in the South), for the region attribute. */
export const STATE_REGION: Readonly<Record<string, (typeof REGION_OPTIONS)[number]>> = Object.fromEntries([
  ...["CT", "ME", "MA", "NH", "RI", "VT", "NJ", "NY", "PA"].map((s) => [s, "northeast"]),
  ...["IL", "IN", "MI", "OH", "WI", "IA", "KS", "MN", "MO", "NE", "ND", "SD"].map((s) => [s, "midwest"]),
  ...["DE", "DC", "FL", "GA", "MD", "NC", "SC", "VA", "WV", "AL", "KY", "MS", "TN", "AR", "LA", "OK", "TX"].map((s) => [s, "south"]),
  ...["AZ", "CO", "ID", "MT", "NV", "NM", "UT", "WY", "AK", "CA", "HI", "OR", "WA"].map((s) => [s, "west"]),
]);
/** Regions that share a border: half credit for a school next to a picked place's region. */
const ADJACENT: Readonly<Record<string, readonly string[]>> = {
  northeast: ["midwest", "south"],
  midwest: ["northeast", "south", "west"],
  south: ["northeast", "midwest", "west"],
  west: ["midwest", "south"],
};

/** 1 in a picked state or region, 0.5 in a region next to one, else 0; null without picks or a known state. */
export function regionScore(state: string | null | undefined, places: readonly string[]): number | null {
  if (!places.length || !state) return null;
  const region = STATE_REGION[state];
  if (places.includes(state) || (region && places.includes(region))) return 1;
  if (!region) return 0;
  const picked = new Set(places.map((p) => (p.length === 2 ? STATE_REGION[p] : p)).filter(Boolean));
  return [...picked].some((r) => ADJACENT[r!]?.includes(region)) ? 0.5 : 0;
}

/** Index of a size bin (SIZE_OPTIONS): under 2k, 2-5k, 5-15k, 15-30k, 30k+. */
export function sizeIndex(undergrads: number | null | undefined): number | null {
  if (!known(undergrads)) return null;
  return undergrads < 2000 ? 0 : undergrads < 5000 ? 1 : undergrads < 15000 ? 2 : undergrads < 30000 ? 3 : 4;
}

const SETTING_OF: Readonly<Record<string, (typeof SETTING_OPTIONS)[number]>> = {
  "Major city": "big_city",
  "Small city": "small_city",
  Suburban: "suburb",
  "College town": "college_town",
  Rural: "rural",
};
/** Index of a school's setting among SETTING_OPTIONS (big city ... rural), or null. */
export const settingIndex = (setting: string | null | undefined): number | null =>
  setting && SETTING_OF[setting] ? SETTING_OPTIONS.indexOf(SETTING_OF[setting]!) : null;

/** Student-faculty ratio on 0-1: 1 at RATIO_SCALE.best or lower, 0 at .worst or higher. */
export const ratioValue = (ratio: number | null | undefined): number | null =>
  known(ratio) && ratio > 0 ? Math.min(1, Math.max(0, (RATIO_SCALE.worst - ratio) / (RATIO_SCALE.worst - RATIO_SCALE.best))) : null;

/** Distance from home against the student's max: 1 within it, falling to 0 at twice it. Null when anything is unknown. */
export function homeDistanceScore(student: V2Student, s: V2School, maxMiles: number | null): number | null {
  if (!student.origin || !maxMiles || !known(s.lat) || !known(s.lng)) return null;
  const miles = milesBetween(student.origin, { lat: s.lat, lng: s.lng });
  return miles <= maxMiles ? 1 : Math.max(0, 1 - (miles - maxMiles) / maxMiles);
}

export type FormValues = {
  /** Each school's parameter values, 0-1 and already oriented to the student (higher = better fit); unknown absent. */
  params: Map<string, Partial<Record<ParamKey, number>>>;
  /** Each school's attribute values as scoring used them (the school's side, 0-1), for the learning log. */
  attributes: Map<string, Partial<Record<AttributeKey, number>>>;
};

/**
 * The 17 parameters for each school. Per attribute: its factors (feature values picked by lib/featurePrecedence.ts,
 * college_stats, the candidate row, programs), a composite when there are several (equal weights, unknown skipped and
 * rescaled), then scored by its type against the preference. A parameter is the mean of the attributes it counts that
 * are known. Net price, degree share and earnings are percentile-ranked across `schools` (this list).
 */
export function v2FormValues(student: V2Student, prefs: ListPreferences, schools: readonly V2School[]): FormValues {
  const net = percentileRank(new Map(schools.map((s) => [s.collegeId, netPriceFor(student, s)])));
  const career = percentileRank(new Map(schools.map((s) => [s.collegeId, earningsOf(student, s)])));
  const quality = percentileRank(new Map(schools.map((s) => [s.collegeId, qualityOf(student, s)])));
  const P = prefs.params;
  const out: FormValues = { params: new Map(), attributes: new Map() };
  for (const s of schools) {
    const feat = (k: string): number | null => {
      const f = s.features?.[k];
      if (known(f)) return f;
      const c = (s.core as Record<string, number | null | undefined>)[k];
      return known(c) ? c : null;
    };
    const factorsOf = (a: AttributeKey, p: ParamKey) => (P[p].factors?.[a] as readonly string[] | undefined) ?? (ATTRIBUTES[a].factors as readonly string[]);
    const t = (p: ParamKey, a: AttributeKey) => P[p].targets?.[a];
    const school: Partial<Record<AttributeKey, number | null>> = {};
    const score: Partial<Record<AttributeKey, number | null>> = {};
    const put = (a: AttributeKey, value: number | null, scored: number | null) => {
      school[a] = value;
      score[a] = scored;
    };

    const netPct = net.get(s.collegeId) ?? null;
    put("net_price", netPct, scoreLower(netPct));
    const aid = composite(factorsOf("aid_strength", "financial_aid").map(feat));
    put("aid_strength", aid, scoreMore(aid));
    const match = majorMatchOf(student, s);
    put("major_match", match, match);
    const strength = composite([quality.get(s.collegeId), career.get(s.collegeId)]);
    put("program_strength", strength, scoreMore(strength));
    const classSize = composite([feat("small_classes"), ratioValue(s.studentFacultyRatio)]);
    put("class_size", classSize, scoreCloser(classSize, t("academic_environment", "class_size")));
    const honors = feat("honors_program");
    put("honors_program", honors, existenceOf(honors));
    const openness = feat("curriculum_flexibility");
    put("curriculum_openness", openness, scoreCloser(openness, t("academic_flexibility", "curriculum_openness")));
    const switching = feat("major_switching");
    put("major_switching", switching, scoreCloser(switching, t("academic_flexibility", "major_switching")));
    for (const [a, k] of [["research", "undergrad_research"], ["study_abroad", "study_abroad"], ["coop_internships", "coop_internships"]] as const) {
      const v = feat(k);
      put(a, v, existenceOf(v));
    }
    const earn = career.get(s.collegeId) ?? null;
    put("major_earnings", earn, scoreMore(earn));
    const employ = feat("employment_rate");
    put("employment_rate", employ, scoreMore(employ));
    put("grad_rate", known(s.gradRate) ? s.gradRate : null, scoreMore(s.gradRate));
    put("retention", known(s.retention) ? s.retention : null, scoreMore(s.retention));
    const region = regionScore(s.state, prefs.places);
    put("region", region, region);
    const travel = composite([homeDistanceScore(student, s, prefs.maxMilesFromHome), feat("airport_access")]);
    put("travel", travel, scoreMore(travel));
    const setting = settingIndex(s.setting);
    put("setting", setting == null ? null : setting / (SETTING_OPTIONS.length - 1), scoreOrdinal(setting, t("setting", "setting")));
    const size = sizeIndex(s.undergrads);
    put("size", size == null ? null : size / 4, scoreOrdinal(size, t("size", "size")));
    const greek = feat("greek_life");
    put("greek_life", greek, scoreCloser(greek, t("culture", "greek_life")));
    const athletics = composite(ATTRIBUTES.athletics.factors.map(feat));
    put("athletics", athletics, scoreCloser(athletics, t("culture", "athletics")));
    const safety = feat("campus_safety");
    put("campus_safety", safety, scoreMore(safety));
    const onCampus = feat("residential");
    put("on_campus_share", onCampus, scoreCloser(onCampus, t("housing", "on_campus_share")));
    const guarantee = feat("housing_guarantee");
    put("housing_guarantee", guarantee, scoreCloser(guarantee, t("housing", "housing_guarantee")));
    const support = composite(factorsOf("support_programs", "support").map((f) => existenceOf(feat(f))));
    put("support_programs", support, support);

    const params: Partial<Record<ParamKey, number>> = {};
    const attrs: Partial<Record<AttributeKey, number>> = {};
    for (const p of PARAM_KEYS) {
      const counted = (P[p].only ?? (PARAMS[p].attributes as readonly AttributeKey[])).filter((a) => (PARAMS[p].attributes as readonly string[]).includes(a));
      const v = paramValue(counted.map((a) => score[a]));
      if (known(v)) params[p] = Math.min(1, Math.max(0, v));
      if (P[p].weight > 0) for (const a of counted) if (known(score[a]) && known(school[a])) attrs[a] = round4(school[a]!)!;
    }
    out.params.set(s.collegeId, params);
    out.attributes.set(s.collegeId, attrs);
  }
  return out;
}

/** The form path's weights: one per parameter (lib/listV2Form.ts). */
export const v2FormWeights = (prefs: ListPreferences): Record<ParamKey, number> => preferenceWeights(prefs);
