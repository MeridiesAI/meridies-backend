/**
 * List builder v2: the student form's answers and the preferences they become (spec "Student form", with the review's
 * form changes). Pure. The form PR (phase 3) stores and renders these; this file defines their shape and meaning.
 *
 * Storage (20261222000003):
 *   ListFormAnswers    student_list_preferences.answers (jsonb), the ordinary answers
 *   ListPrivateAnswers student_list_private_answers (income_band, support_services): SENSITIVE, the student and their
 *                      primary counselor only, never in a prompt, a log row or a written reason (lib/listPrivacy.ts)
 *
 * formAnswersToPreferences(answers, privateAnswers):
 *   importance        Dealbreaker -> weight 1.0 (+ a hard filter where allowed), Very 1.0, Somewhat 0.5, Don't care 0
 *                     (and its follow-up is skipped)
 *   unanswered        the review's defaults: universal 0.5, taste 0 (the three major parameters 0 without a major)
 *   every option      picked in a multi-select follow-up = Don't care (weight 0)
 *   slack             25% toward the student's average answered (non-zero) weight; Don't care stays 0
 *   top 3             the student's top-3 priorities x 1.5 (after the slack)
 *   undecided         raises Academic flexibility by 0.5 (to at most 1.0) unless the student said Don't care
 *   uniform           nearly every answer the same: flagged to the counselor, never corrected
 *
 * No form at all is not handled here: the list builder then keeps the card-sort path (lib/listV2Score.ts v2Weights).
 */

import { z } from "zod";
import {
  DEFAULT_WEIGHTS,
  FORM_CONFIG,
  IMPORTANCE_WEIGHT,
  MAJOR_PARAMS,
  PARAM_KEYS,
  PARAMS,
  type AttributeKey,
  type Importance,
  type ParamKey,
} from "./listV2Params.js";

// ---- The options ----

export const CLASS_SIZE_OPTIONS = ["mostly_under_20", "20_to_50", "mix", "big_lectures_fine"] as const;
export const FLEXIBILITY_OPTIONS = ["set_core", "some_requirements", "open_curriculum", "easy_switch"] as const;
/** Capstone/thesis removed (review: no data source). */
export const EXPERIENTIAL_OPTIONS = ["research_year1", "research_later", "study_abroad", "hands_on"] as const;
/** Work-study removed (review: no data source). */
export const AID_TYPE_OPTIONS = ["need", "merit", "athletic"] as const;
export const WORK_OPTIONS = ["required_coop", "optional_coop", "summer_internships", "not_needed"] as const;
/** US Census regions; a place answer may also be a two-letter state. */
export const REGION_OPTIONS = ["northeast", "midwest", "south", "west"] as const;
export const SETTING_OPTIONS = ["big_city", "small_city", "suburb", "college_town", "rural"] as const;
export const SIZE_OPTIONS = ["under_2k", "2k_5k", "5k_15k", "15k_30k", "30k_plus"] as const;
export const CULTURE_ANSWERS = ["want", "neutral", "avoid"] as const;
/** Arts scene and outdoors left the culture grid (review): the ideal-college sentence covers them. */
export const CULTURE_ROWS = ["greek_life", "big_sports"] as const;
export const HOUSING_OPTIONS = ["four_year_guarantee", "first_year_only", "off_campus_fine", "apartment_style"] as const;
/** The income ranges (student_list_private_answers.income_band) plus "prefer not to say". */
export const INCOME_OPTIONS = ["0-30k", "30-48k", "48-75k", "75-110k", "110k+", "prefer_not"] as const;
export const SUPPORT_OPTIONS = ["first_gen", "disability", "tutoring", "mental_health", "career_coaching"] as const;

export type RegionOption = (typeof REGION_OPTIONS)[number];
export type SettingOption = (typeof SETTING_OPTIONS)[number];
export type SizeOption = (typeof SIZE_OPTIONS)[number];
export type SupportOption = (typeof SUPPORT_OPTIONS)[number];

const importance = z.enum(["dealbreaker", "very", "somewhat", "dont_care"]);
const multi = <T extends readonly [string, ...string[]]>(xs: T) => z.array(z.enum(xs)).max(xs.length);
const text = z.string().max(300);

/** The ordinary answers (student_list_preferences.answers). Every field optional: a half-filled form is a form. */
export const listFormAnswersSchema = z
  .object({
    version: z.literal(1),
    importance: z.record(z.enum(PARAM_KEYS as [ParamKey, ...ParamKey[]]), importance).optional(),
    /** Up to 3 ranked majors (#2 and #3 optional). */
    majors: z.array(z.string().min(1).max(120)).max(3).optional(),
    undecided: z.boolean().optional(),
    /** Broad interest areas when undecided (embedded with the interest vector). */
    interestAreas: z.array(z.string().min(1).max(120)).max(5).optional(),
    classSize: multi(CLASS_SIZE_OPTIONS).optional(),
    /** Wants an honors program or college (back after review; academic environment's second attribute). */
    honors: z.boolean().optional(),
    flexibility: multi(FLEXIBILITY_OPTIONS).optional(),
    experiential: multi(EXPERIENTIAL_OPTIONS).optional(),
    aidTypes: multi(AID_TYPE_OPTIONS).optional(),
    /** The Net cost dealbreaker's ceiling, dollars a year (ranges only for income; this is a budget). */
    budgetMax: z.number().int().min(0).max(200_000).optional(),
    work: multi(WORK_OPTIONS).optional(),
    /** Regions (Census) or two-letter states. */
    places: z.array(z.union([z.enum(REGION_OPTIONS), z.string().regex(/^[A-Z]{2}$/)])).max(60).optional(),
    maxMilesFromHome: z.number().int().min(10).max(5000).optional(),
    settings: multi(SETTING_OPTIONS).optional(),
    sizes: multi(SIZE_OPTIONS).optional(),
    culture: z.object({ greek_life: z.enum(CULTURE_ANSWERS).optional(), big_sports: z.enum(CULTURE_ANSWERS).optional() }).strict().optional(),
    housing: multi(HOUSING_OPTIONS).optional(),
    /** Back after review, as the existing list criteria (test optional, diversity): the form PR maps them. */
    testOptional: z.boolean().optional(),
    diversity: z.boolean().optional(),
    topPriorities: z.array(z.enum(PARAM_KEYS as [ParamKey, ...ParamKey[]])).max(FORM_CONFIG.maxPriorities).optional(),
    /** "Programs, majors or opportunities not listed that you'd love": embedded, matched against the opportunity catalog. */
    lovePrograms: text.optional(),
    /** "Describe your ideal college in a sentence": embedded into the interest vector. */
    idealCollege: text.optional(),
  })
  .strict();

export type ListFormAnswers = z.infer<typeof listFormAnswersSchema>;

/** The private answers (student_list_private_answers). */
export type ListPrivateAnswers = {
  incomeBand: (typeof INCOME_OPTIONS)[number] | null;
  supportServices: SupportOption[];
};

/**
 * The stored answers as a form, or null when there is no usable form (no row, not an object, a version we don't know,
 * or no importance answer at all). Invalid stored jsonb is never trusted field by field: it is no form.
 */
export function parseFormAnswers(raw: unknown): ListFormAnswers | null {
  const parsed = listFormAnswersSchema.safeParse(raw);
  if (!parsed.success) return null;
  const answered = Object.values(parsed.data.importance ?? {}).length;
  return answered > 0 ? parsed.data : null;
}

/** The private answers from their row, dropping anything unknown. */
export function parsePrivateAnswers(row: { income_band?: unknown; support_services?: unknown } | null | undefined): ListPrivateAnswers {
  const band = typeof row?.income_band === "string" && (INCOME_OPTIONS as readonly string[]).includes(row.income_band) ? (row.income_band as ListPrivateAnswers["incomeBand"]) : null;
  const services = Array.isArray(row?.support_services)
    ? [...new Set(row!.support_services.filter((s): s is SupportOption => typeof s === "string" && (SUPPORT_OPTIONS as readonly string[]).includes(s)))]
    : [];
  return { incomeBand: band, supportServices: services };
}

// ---- Preferences ----

/** One parameter's preference: its weight, whether it filters, and the per-attribute targets (closer) or picks. */
export type ParamPreference = {
  weight: number;
  dealbreaker: boolean;
  /** Closer-to-target attributes: the target positions (0-1, or ordinal indexes for setting/size/region). */
  targets?: Partial<Record<AttributeKey, readonly number[]>>;
  /** Which attributes count; absent = all of the parameter's attributes. */
  only?: readonly AttributeKey[];
  /** Composite factors kept (aid types, support services); absent = all. */
  factors?: Partial<Record<AttributeKey, readonly string[]>>;
};

export type ListPreferences = {
  params: Record<ParamKey, ParamPreference>;
  /** Nearly every importance answer is the same: shown to the counselor, never corrected. */
  uniform: boolean;
  /** The Net cost dealbreaker's ceiling (dollars), when the student set one. */
  budgetMax: number | null;
  /** Places the student picked (Census regions, states), for the region attribute. */
  places: readonly string[];
  maxMilesFromHome: number | null;
  /** True when a private answer (support services picked) shapes the scores: the run is logged "+private". */
  usesPrivateSupport: boolean;
  /**
   * The parameters the student stated on the form: every importance answered (any level, "Don't care" included), every
   * follow-up that turned a parameter to Don't care (all options picked), and every top priority. Learned weights
   * (lib/listLearnedWeights.ts applyLearned, via lib/listV2Plan.ts) never replace one of these (student first).
   */
  stated: ReadonlySet<ParamKey>;
};

/** Options -> targets. Closer attributes are on a 0-1 scale; setting and size use ordinal indexes. */
const CLASS_SIZE_TARGET: Record<(typeof CLASS_SIZE_OPTIONS)[number], number | null> = {
  mostly_under_20: 1,
  mix: 0.6,
  "20_to_50": 0.4,
  // "Big lectures fine" is not a wish for big lectures: no target (it constrains nothing).
  big_lectures_fine: null,
};
const OPENNESS_TARGET = { set_core: 0, some_requirements: 0.5, open_curriculum: 1 } as const;
const CULTURE_TARGET = { want: 1, avoid: 0, neutral: null } as const;
const ON_CAMPUS_TARGET = { four_year_guarantee: 1, first_year_only: 0.5 } as const;

const allPicked = (picked: readonly string[] | undefined, options: readonly string[]) => !!picked && options.every((o) => picked.includes(o));
const nums = (xs: (number | null | undefined)[]) => [...new Set(xs.filter((x): x is number => typeof x === "number"))].sort((a, b) => a - b);

/**
 * Preferences from the form. `hasMajor`: at least one ranked major mapped to a CIP group (else the major parameters
 * are weight 0). The private answers only choose which support services count; they never change a weight.
 */
export function formAnswersToPreferences(answers: ListFormAnswers, privateAnswers: ListPrivateAnswers | null, opts: { hasMajor: boolean }): ListPreferences {
  const imp = answers.importance ?? {};
  const raw = {} as Record<ParamKey, number>;
  const said = new Set<ParamKey>();
  for (const k of PARAM_KEYS) {
    const a = imp[k] as Importance | undefined;
    if (a) {
      said.add(k);
      raw[k] = IMPORTANCE_WEIGHT[a];
    } else raw[k] = DEFAULT_WEIGHTS[PARAMS[k].kind];
  }

  const params = {} as Record<ParamKey, ParamPreference>;
  for (const k of PARAM_KEYS) params[k] = { weight: raw[k], dealbreaker: imp[k] === "dealbreaker" && PARAMS[k].dealbreakerAllowed };

  // Follow-ups: targets and picks; every option picked = Don't care.
  const dontCare = (k: ParamKey) => {
    params[k].weight = 0;
    params[k].dealbreaker = false;
    said.add(k);
  };
  const env = params.academic_environment;
  if (allPicked(answers.classSize, CLASS_SIZE_OPTIONS) && !answers.honors) dontCare("academic_environment");
  else {
    const sizes = allPicked(answers.classSize, CLASS_SIZE_OPTIONS) ? [] : (answers.classSize ?? []);
    env.targets = { class_size: nums(sizes.map((o) => CLASS_SIZE_TARGET[o])) };
    // Honors counts only when the student asked for it.
    env.only = answers.honors ? ["class_size", "honors_program"] : ["class_size"];
  }

  const flex = params.academic_flexibility;
  if (allPicked(answers.flexibility, FLEXIBILITY_OPTIONS)) dontCare("academic_flexibility");
  else {
    const f = answers.flexibility ?? [];
    flex.targets = {
      curriculum_openness: nums(f.map((o) => (o in OPENNESS_TARGET ? OPENNESS_TARGET[o as keyof typeof OPENNESS_TARGET] : null))),
      major_switching: f.includes("easy_switch") ? [1] : [],
    };
  }

  const exp = answers.experiential ?? [];
  if (allPicked(exp, EXPERIENTIAL_OPTIONS)) params.experiential_learning.only = undefined;
  else if (exp.length) {
    const only = new Set<AttributeKey>();
    if (exp.includes("research_year1") || exp.includes("research_later") || exp.includes("hands_on")) only.add("research");
    if (exp.includes("study_abroad")) only.add("study_abroad");
    params.experiential_learning.only = [...only];
  }

  const aid = answers.aidTypes ?? [];
  if (aid.length && !allPicked(aid, AID_TYPE_OPTIONS)) {
    const factors: string[] = [];
    if (aid.includes("need")) factors.push("pct_need_met");
    if (aid.includes("merit")) factors.push("merit_share", "merit_avg_award");
    // Athletic aid alone: no data source, so the composite keeps every factor.
    if (factors.length) params.financial_aid.factors = { aid_strength: factors };
  }

  const work = answers.work ?? [];
  if (work.length && (work.every((w) => w === "not_needed") || allPicked(work, WORK_OPTIONS))) dontCare("internships_coop");

  const places = (answers.places ?? []).filter((p, i, a) => a.indexOf(p) === i);
  if (REGION_OPTIONS.every((r) => places.includes(r))) dontCare("location");

  if (allPicked(answers.settings, SETTING_OPTIONS)) dontCare("setting");
  else params.setting.targets = { setting: nums((answers.settings ?? []).map((o) => SETTING_OPTIONS.indexOf(o))) };

  if (allPicked(answers.sizes, SIZE_OPTIONS)) dontCare("size");
  else params.size.targets = { size: nums((answers.sizes ?? []).map((o) => SIZE_OPTIONS.indexOf(o))) };

  const culture = answers.culture ?? {};
  params.culture.targets = {
    greek_life: nums([culture.greek_life ? CULTURE_TARGET[culture.greek_life] : null]),
    athletics: nums([culture.big_sports ? CULTURE_TARGET[culture.big_sports] : null]),
  };

  const housing = answers.housing ?? [];
  if (allPicked(housing, HOUSING_OPTIONS)) dontCare("housing");
  else {
    params.housing.targets = {
      on_campus_share: nums(housing.map((o) => (o in ON_CAMPUS_TARGET ? ON_CAMPUS_TARGET[o as keyof typeof ON_CAMPUS_TARGET] : null))),
      housing_guarantee: housing.includes("four_year_guarantee") ? [1] : housing.includes("first_year_only") ? [0.25] : [],
    };
  }

  const support = privateAnswers?.supportServices ?? [];
  let usesPrivateSupport = false;
  if (support.length && !SUPPORT_OPTIONS.every((s) => support.includes(s))) {
    params.support.factors = { support_programs: support.map((s) => `support_${s}`) };
    usesPrivateSupport = params.support.weight > 0;
  }

  // Without a mapped major there is nothing to score the major parameters against.
  if (!opts.hasMajor) for (const k of MAJOR_PARAMS) params[k].weight = 0;

  // Undecided raises flexibility, unless the student said Don't care.
  if ((answers.undecided || (!opts.hasMajor && (answers.interestAreas?.length ?? 0) > 0)) && imp.academic_flexibility !== "dont_care" && params.academic_flexibility.weight < 1) {
    params.academic_flexibility.weight = Math.min(1, params.academic_flexibility.weight + FORM_CONFIG.undecidedFlexibilityRaise);
  }

  // What the student stated (for learned weights' student-first rule): every importance answered, any level.
  const stated = new Set<ParamKey>([...PARAM_KEYS.filter((k) => imp[k] !== undefined), ...said, ...(answers.topPriorities ?? [])]);

  // 25% slack toward the student's own average answered weight; zero stays zero.
  const answeredNonZero = PARAM_KEYS.filter((k) => imp[k] !== undefined && params[k].weight > 0).map((k) => params[k].weight);
  if (answeredNonZero.length) {
    const avg = answeredNonZero.reduce((a, b) => a + b, 0) / answeredNonZero.length;
    for (const k of PARAM_KEYS) if (imp[k] !== undefined && params[k].weight > 0) params[k].weight = (1 - FORM_CONFIG.slack) * params[k].weight + FORM_CONFIG.slack * avg;
  }

  // Top-3 priorities: boosted (only those with a weight; a boosted 0 is still 0).
  for (const k of new Set(answers.topPriorities ?? [])) params[k].weight *= FORM_CONFIG.priorityBoost;

  for (const k of PARAM_KEYS) params[k].weight = Math.round(params[k].weight * 10_000) / 10_000;

  // Uniform answers: flagged only.
  const levels = Object.values(imp) as Importance[];
  const counts = new Map<Importance, number>();
  for (const l of levels) counts.set(l, (counts.get(l) ?? 0) + 1);
  const top = Math.max(0, ...counts.values());
  const uniform = levels.length >= FORM_CONFIG.uniformMinAnswers && top / levels.length >= FORM_CONFIG.uniformShare;

  return {
    params,
    uniform,
    budgetMax: params.net_cost.dealbreaker && answers.budgetMax != null ? answers.budgetMax : null,
    places,
    maxMilesFromHome: answers.maxMilesFromHome ?? null,
    usesPrivateSupport,
    stated,
  };
}

/**
 * The weights the same student gets with no form answer at all (the review's defaults; the major parameters 0 without a
 * mapped major): learned weights' "default" on the form path, so applyLearned can tell a default from an answer.
 */
export const formDefaultWeights = (opts: { hasMajor: boolean }): Record<ParamKey, number> =>
  Object.fromEntries(PARAM_KEYS.map((k) => [k, !opts.hasMajor && MAJOR_PARAMS.has(k) ? 0 : DEFAULT_WEIGHTS[PARAMS[k].kind]])) as Record<ParamKey, number>;

/** The weights alone (parameter -> weight), what scoring and the logs use. */
export const preferenceWeights = (p: ListPreferences): Record<ParamKey, number> =>
  Object.fromEntries(PARAM_KEYS.map((k) => [k, p.params[k].weight])) as Record<ParamKey, number>;

/** Free text the form adds to the interest vector (embedded in this process only; never stored or sent). */
export const formInterestText = (a: ListFormAnswers | null): { wouldLove: string | null; idealCollege: string | null; interestAreas: string[] } => ({
  wouldLove: a?.lovePrograms?.trim() || null,
  idealCollege: a?.idealCollege?.trim() || null,
  interestAreas: a?.interestAreas ?? [],
});
