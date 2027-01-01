/**
 * List builder v2: the 17 parameters (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Parameters and
 * attributes", with the review's defaults in "Changes after review"). The contract, plus the pure scoring of one
 * attribute by its type. Definitions and arithmetic only: lib/listV2Form.ts turns form answers into preferences,
 * lib/listV2Score.ts computes each school's values from the loaded data.
 *
 * Three levels:
 *   parameter   what the student weights ("Campus culture"); its value for a school is the average of its KNOWN
 *               attribute scores (unknown attributes skipped, never 0)
 *   attribute   a measurable trait (at most 2 per parameter), scored 0-1 by its type against the student's preference
 *   factor      a composite attribute blends up to 3 stored values with fixed internal weights (EQUAL, the review's
 *               default); unknown factors are skipped and the rest rescaled
 *
 * Attribute types:
 *   more        the school's 0-1 value, higher is better
 *   lower       1 - the school's 0-1 value (the value is the raw number's percentile across the list)
 *   closer      falls with the distance from the nearest target the student picked (multi-select: nearest option);
 *               no target = the attribute is skipped; every option picked = "don't care" (lib/listV2Form.ts)
 *   existence   no (0) = 0, unknown = skipped, yes = its strength (0.5 when the strength is unknown)
 *
 * Changing a key changes what logged rows mean: add keys, never rename or reuse one, and bump the scoring version.
 */

import { MAJOR_CREDIT } from "./cipMatch.js";

export type AttributeType = "more" | "lower" | "closer" | "existence";

/** Where a value comes from (the spec's Source column). `computed`: derived in code from official numbers. */
export type AttributeSource = "scorecard" | "ipeds" | "cds" | "clery" | "eada" | "computed" | "scraped" | "counselor" | "catalog";

export type AttributeDef = {
  label: string;
  type: AttributeType;
  sources: readonly AttributeSource[];
  /**
   * The stored values it reads: `college_feature_values.feature_key`s (through lib/featurePrecedence.ts), or a
   * `stats:` / `list:` / `programs:` / `computed:` input the loader fills. Two or three = a composite with EQUAL weights.
   */
  factors: readonly string[];
  /** Weights of `factors`, same order. Equal until the personas say otherwise (spec "Open decisions, defaults taken"). */
  factorWeights?: readonly number[];
  /** True when no source fills it yet (CDS for some colleges only, crawl v2 not built): always unknown until then. */
  noDataYet?: boolean;
};

export type ParamDef = {
  label: string;
  /** universal: more is better for nearly every student. taste: only the student's own preference sets the direction. */
  kind: "universal" | "taste";
  attributes: readonly string[];
  /** May the student mark it a dealbreaker (spec, Student form, Dealbreaker column). */
  dealbreakerAllowed: boolean;
};

/**
 * Every attribute. Factor names: a bare key is a `college_feature_values` key (core features and the CDS / official
 * ingests' keys); `stats:` is college_stats; `list:` is the candidate row; `programs:` is list_v2_programs; `computed:`
 * is worked out per request (it depends on the student).
 */
export const ATTRIBUTES = {
  net_price: { label: "Net price for the student's income range", type: "lower", sources: ["scorecard"], factors: ["stats:net_price"] },
  aid_strength: {
    label: "% of need met, % given merit aid, average merit award",
    type: "more",
    sources: ["cds"],
    factors: ["pct_need_met", "merit_share", "merit_avg_award"],
  },
  major_match: {
    label: "Offers one of the student's majors (same 4-digit CIP group 1.0, same 2-digit family 0.4)",
    type: "existence",
    sources: ["ipeds", "scorecard"],
    factors: ["programs:cip"],
  },
  program_strength: {
    label: "The major's share of the school's degrees; earnings for the major",
    type: "more",
    sources: ["ipeds", "scorecard"],
    factors: ["computed:degree_share", "computed:major_earnings"],
  },
  class_size: {
    label: "% of classes under 20; student-faculty ratio",
    type: "closer",
    sources: ["cds", "ipeds", "scraped"],
    factors: ["small_classes", "stats:student_faculty_ratio"],
  },
  honors_program: { label: "Honors program or college", type: "existence", sources: ["scraped", "counselor"], factors: ["honors_program"] },
  curriculum_openness: { label: "How few required courses there are outside the major", type: "closer", sources: ["scraped"], factors: ["curriculum_flexibility"] },
  major_switching: { label: "How easy it is to switch majors", type: "closer", sources: ["scraped"], factors: ["major_switching"], noDataYet: true },
  research: { label: "Undergraduate research", type: "existence", sources: ["scraped", "counselor"], factors: ["undergrad_research"] },
  study_abroad: { label: "Study abroad", type: "existence", sources: ["scraped", "counselor"], factors: ["study_abroad"] },
  coop_internships: { label: "Co-ops and internships", type: "existence", sources: ["scraped", "counselor"], factors: ["coop_internships"] },
  major_earnings: { label: "Earnings for major #1", type: "more", sources: ["scorecard"], factors: ["computed:major_earnings"] },
  employment_rate: { label: "Employment rate after graduation", type: "more", sources: ["scraped"], factors: ["employment_rate"], noDataYet: true },
  grad_rate: { label: "4-year graduation rate (else the overall rate)", type: "more", sources: ["ipeds", "scorecard"], factors: ["stats:grad_rate"] },
  retention: { label: "First-year retention", type: "more", sources: ["ipeds", "scorecard"], factors: ["stats:retention"] },
  region: { label: "In a region or state the student picked", type: "closer", sources: ["catalog"], factors: ["list:state"] },
  // Home distance only: how far the nearest airport is never affects a score (Elvin, 2026-12-30).
  travel: { label: "Distance from home", type: "more", sources: ["computed"], factors: ["computed:home_distance"] },
  setting: { label: "City, suburb, college town or rural", type: "closer", sources: ["ipeds"], factors: ["list:setting"] },
  size: { label: "Undergraduate enrollment", type: "closer", sources: ["ipeds"], factors: ["list:undergrads"] },
  greek_life: { label: "Share of students in Greek life", type: "closer", sources: ["cds", "scraped"], factors: ["greek_life"] },
  athletics: { label: "Athletics division and sports culture", type: "closer", sources: ["eada", "scraped"], factors: ["athletics_division", "athletics_culture"] },
  campus_safety: {
    label: "Reported on-campus crimes per 1,000 students (stored inverted: 1 = fewest)",
    type: "more",
    sources: ["clery"],
    factors: ["campus_safety"],
  },
  on_campus_share: { label: "% of undergraduates living on campus", type: "closer", sources: ["cds", "scraped"], factors: ["residential"] },
  housing_guarantee: { label: "Years of guaranteed housing", type: "closer", sources: ["scraped"], factors: ["housing_guarantee"], noDataYet: true },
  support_programs: {
    label: "First-gen, disability, tutoring, mental health and career coaching programs",
    type: "existence",
    sources: ["scraped", "counselor"],
    factors: ["support_first_gen", "support_disability", "support_tutoring", "support_mental_health", "support_career_coaching"],
    noDataYet: true,
  },
} as const satisfies Record<string, AttributeDef>;

export type AttributeKey = keyof typeof ATTRIBUTES;
export const ATTRIBUTE_KEYS = Object.keys(ATTRIBUTES) as AttributeKey[];

/** The 17 parameters, in the spec's order. */
export const PARAMS = {
  net_cost: { label: "Net cost", kind: "universal", attributes: ["net_price"], dealbreakerAllowed: true },
  financial_aid: { label: "Financial aid", kind: "universal", attributes: ["aid_strength"], dealbreakerAllowed: false },
  program_availability: { label: "Program availability", kind: "universal", attributes: ["major_match"], dealbreakerAllowed: true },
  program_quality: { label: "Program quality", kind: "universal", attributes: ["program_strength"], dealbreakerAllowed: false },
  academic_environment: { label: "Academic environment", kind: "taste", attributes: ["class_size", "honors_program"], dealbreakerAllowed: false },
  academic_flexibility: { label: "Academic flexibility", kind: "taste", attributes: ["curriculum_openness", "major_switching"], dealbreakerAllowed: false },
  experiential_learning: { label: "Experiential learning", kind: "universal", attributes: ["research", "study_abroad"], dealbreakerAllowed: false },
  internships_coop: { label: "Internships and co-op", kind: "universal", attributes: ["coop_internships"], dealbreakerAllowed: false },
  career_outcomes: { label: "Career outcomes and networking", kind: "universal", attributes: ["major_earnings", "employment_rate"], dealbreakerAllowed: false },
  graduation: { label: "Graduation and success", kind: "universal", attributes: ["grad_rate", "retention"], dealbreakerAllowed: false },
  location: { label: "Location and transportation", kind: "taste", attributes: ["region", "travel"], dealbreakerAllowed: true },
  setting: { label: "Setting", kind: "taste", attributes: ["setting"], dealbreakerAllowed: true },
  size: { label: "Size", kind: "taste", attributes: ["size"], dealbreakerAllowed: false },
  culture: { label: "Culture", kind: "taste", attributes: ["greek_life", "athletics"], dealbreakerAllowed: false },
  safety: { label: "Safety", kind: "universal", attributes: ["campus_safety"], dealbreakerAllowed: false },
  housing: { label: "Housing and dining", kind: "taste", attributes: ["on_campus_share", "housing_guarantee"], dealbreakerAllowed: false },
  support: { label: "Support services", kind: "universal", attributes: ["support_programs"], dealbreakerAllowed: false },
} as const satisfies Record<string, ParamDef>;

export type ParamKey = keyof typeof PARAMS;
export const PARAM_KEYS = Object.keys(PARAMS) as ParamKey[];

/** Parameters that need a major mapped to a CIP group; without one they are weight 0 (nothing to score against). */
export const MAJOR_PARAMS: ReadonlySet<ParamKey> = new Set(["program_availability", "program_quality", "career_outcomes"]);

/**
 * The parameters whose student-side inputs are PRIVATE (spec must-fix 6): net cost (the income range) and support
 * services (which services). Their values and scores are never logged; only the run's version says "+private" when a
 * private answer shaped the list.
 */
export const PRIVATE_PARAMS: ReadonlySet<ParamKey> = new Set(["net_cost", "support"]);
/** The attributes under PRIVATE_PARAMS: never in a logged row. */
export const PRIVATE_ATTRIBUTES: ReadonlySet<string> = new Set(["net_price", "support_programs"]);

/** The review's defaults: weights with no answer for a parameter (no form at all goes to the card-sort fallback). */
export const DEFAULT_WEIGHTS = { universal: 0.5, taste: 0 } as const;

/** Importance answer -> weight (spec, Student form). A dealbreaker also filters (where allowed) and weighs as Very. */
export const IMPORTANCE_WEIGHT = { dealbreaker: 1.0, very: 1.0, somewhat: 0.5, dont_care: 0 } as const;
export type Importance = keyof typeof IMPORTANCE_WEIGHT;

export const FORM_CONFIG = {
  /** "25% slack toward the student's average": w' = (1 - slack) * w + slack * mean(answered non-zero weights). */
  slack: 0.25,
  /** The top-3 priorities' weights are multiplied by this (breaks ties when everything is Very important). */
  priorityBoost: 1.5,
  maxPriorities: 3,
  /** "Undecided" raises the flexibility weight by this (to at most 1.0), unless the student said Don't care. */
  undecidedFlexibilityRaise: 0.5,
  /** Uniform answers: at least this many importance answers, and the most common one is at least this share. */
  uniformMinAnswers: 6,
  uniformShare: 0.85,
} as const;

/**
 * CIP match credits (spec "Majors"): same 4-digit group 1.0, same 2-digit family 0.4; when the major names a 6-digit
 * program and the school has IPEDS completions rows, same 6-digit code 1.0, same group only 0.7, same family 0.4.
 */
export const CIP_CREDIT = MAJOR_CREDIT;

/** Ranked majors: #1 x 1.0, #2 x 0.7, #3 x 0.4 (program availability and quality take the best). */
export const MAJOR_RANK_WEIGHT = [1, 0.7, 0.4] as const;

/** A closer-to-target attribute: credit = max(0, 1 - CLOSER_FALLOFF x distance), distance on the attribute's 0-1 scale. */
export const CLOSER_FALLOFF = 2;
/** Ordinal options (size bins, settings): credit by steps away from the nearest picked option. */
export const ORDINAL_CREDIT = [1, 0.6, 0.2] as const;

/** Student-faculty ratio scaled to 0-1 for class size: 1 at 5:1 or lower, 0 at 25:1 or higher. */
export const RATIO_SCALE = { best: 5, worst: 25 } as const;

// ---- Scoring one attribute ----

const known = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Composite: the weighted mean of the KNOWN factors, rescaled over them; null when none is known. */
export function composite(values: readonly (number | null | undefined)[], weights?: readonly number[]): number | null {
  let num = 0;
  let den = 0;
  values.forEach((v, i) => {
    const w = weights?.[i] ?? 1;
    if (!known(v) || !(w > 0)) return;
    num += w * clamp01(v);
    den += w;
  });
  return den === 0 ? null : num / den;
}

export const scoreMore = (v: number | null | undefined): number | null => (known(v) ? clamp01(v) : null);
export const scoreLower = (v: number | null | undefined): number | null => (known(v) ? 1 - clamp01(v) : null);

/**
 * Closer to target: 1 at a picked target, falling with the distance to the NEAREST picked target. No targets (the
 * student picked nothing) or an unknown value: null (skipped).
 */
export function scoreCloser(v: number | null | undefined, targets: readonly number[] | undefined, falloff: number = CLOSER_FALLOFF): number | null {
  if (!known(v) || !targets?.length) return null;
  const d = Math.min(...targets.map((t) => Math.abs(clamp01(v) - t)));
  return clamp01(1 - falloff * d);
}

/** Ordinal closer: credit by the number of steps between the school's option and the nearest picked one. */
export function scoreOrdinal(position: number | null | undefined, picked: readonly number[] | undefined): number | null {
  if (!known(position) || !picked?.length) return null;
  const steps = Math.min(...picked.map((p) => Math.abs(position - p)));
  return ORDINAL_CREDIT[steps] ?? 0;
}

/**
 * Existence + strength: no (false) = 0, unknown (null) = skipped, yes = the strength (0.5 when it isn't known). A stored
 * 0-1 value reads as exists = value > 0, strength = value (`existenceOf`).
 */
export function scoreExistence(exists: boolean | null | undefined, strength?: number | null): number | null {
  if (exists == null) return null;
  if (!exists) return 0;
  return known(strength) ? clamp01(strength) : 0.5;
}

export const existenceOf = (v: number | null | undefined): number | null => (known(v) ? scoreExistence(v > 0, v) : null);

/** A parameter's value: the mean of its known attribute scores; null when none is known. */
export function paramValue(scores: readonly (number | null | undefined)[]): number | null {
  const xs = scores.filter(known);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** The feature keys (college_feature_values) the form path reads: every attribute factor that is a bare key. */
export const PARAM_FEATURE_KEYS: readonly string[] = [
  ...new Set(ATTRIBUTE_KEYS.flatMap((a) => (ATTRIBUTES[a].factors as readonly string[]).filter((f) => !f.includes(":")))),
];
