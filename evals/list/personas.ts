/**
 * The golden personas: made-up students, each run through the v1 and v2 list builders over the fixture catalog. No
 * real student data, ever.
 *
 * To add a persona: append an object to PERSONAS. `criteria` is exactly what POST /colleges/list-builder takes;
 * `incomeBand` / `homeState` are what student_list_private_answers / student_list_preferences would hold; `cards` is
 * the card sort. `expect` turns on the persona-specific checks in checks.ts.
 */

import type { ListCriteria } from "../../src/lib/collegesV10.js";
import type { CardRating } from "../../src/lib/listMatch.js";
import type { ListFormAnswers, SupportOption } from "../../src/lib/listV2Form.js";
import type { V2Constraint } from "../../src/lib/listV2.js";
import { REGIONS } from "./fixture.js";

export type Persona = {
  id: string;
  label: string;
  numbers: { sat: number | null; gpaUnweighted: number | null };
  criteria: ListCriteria;
  incomeBand: string | null;
  homeState: string | null;
  cards?: CardRating[];
  /** The student form (student_list_preferences.answers): turns on the 17-parameter path. */
  form?: ListFormAnswers;
  /** The PRIVATE support services picked (student_list_private_answers.support_services). */
  supportServices?: readonly SupportOption[];
  expect?: {
    /** A strong student: the list must still have reaches. */
    strong?: boolean;
    /** The relaxed constraints, exactly and in order. */
    relaxed?: V2Constraint[];
    /** The student's budget ceiling, dollars a year (the phase 3 form's budget dealbreaker). */
    budgetMax?: number;
    /** A major whose 4-digit group few schools have, but whose 2-digit family many do (family credit check). */
    familyMajor?: boolean;
    /** A broad major that must map to this whole 2-digit family (e.g. "14" for "Engineering"). */
    broadMajor?: string;
    /** A school whose newer reviewed CDS odds must move its band away from v1's (official numbers) band. */
    cdsMovesBand?: string;
    /** A major that names this 6-digit program (e.g. "261302"): the 6-digit tiers check (1.0 / 0.7 / 0.4). */
    sixDigit?: string;
  };
};

const base: ListCriteria = {
  majors: [],
  sizes: [],
  settings: [],
  testOptional: null,
  miles: 3000,
  origin: null,
  aid: "No preference",
  diversity: "No preference",
};

const near = (region: keyof typeof REGIONS, miles: number) => ({ origin: { ...REGIONS[region].hub }, miles });

export const PERSONAS: readonly Persona[] = [
  {
    id: "broad-engineering",
    label: "Broad major: 1400 / 3.70, \"Engineering\" (the whole 14.xx family)",
    numbers: { sat: 1400, gpaUnweighted: 3.7 },
    criteria: { ...base, majors: ["Engineering"] },
    incomeBand: null,
    homeState: "PA",
    expect: { broadMajor: "14" },
  },
  {
    id: "strong-stem",
    label: "Strong STEM: 1550 / 3.97, computer science, no limits",
    numbers: { sat: 1550, gpaUnweighted: 3.97 },
    criteria: { ...base, majors: ["Computer Science"] },
    incomeBand: "110k+",
    homeState: "MA",
    cards: [{ cardKey: "research", rating: "love" }, { cardKey: "large-lecture", rating: "bad" }],
    expect: { strong: true },
  },
  {
    id: "strong-humanities-ne",
    label: "Strong humanities near Boston: 1520 / 3.95, English + History, 400 miles",
    numbers: { sat: 1520, gpaUnweighted: 3.95 },
    criteria: { ...base, majors: ["English", "History"], ...near("northeast", 400) },
    incomeBand: null,
    homeState: "NY",
    expect: { strong: true },
  },
  {
    id: "average",
    label: "Average student: 1180 / 3.40, psychology",
    numbers: { sat: 1180, gpaUnweighted: 3.4 },
    criteria: { ...base, majors: ["Psychology"] },
    incomeBand: "75-110k",
    homeState: "OH",
  },
  {
    id: "low-income-first-gen",
    label: "Low-income first-gen: 1290 / 3.75, biology, aid Limited, $0-30k",
    numbers: { sat: 1290, gpaUnweighted: 3.75 },
    criteria: { ...base, majors: ["Biology"], aid: "Limited" },
    incomeBand: "0-30k",
    homeState: "GA",
  },
  {
    id: "test-optional",
    label: "Test optional: no SAT, 3.80 GPA, business",
    numbers: { sat: null, gpaUnweighted: 3.8 },
    criteria: { ...base, majors: ["Business"], testOptional: "Yes" },
    incomeBand: "48-75k",
    homeState: "TX",
  },
  {
    id: "undecided",
    label: "Undecided major: 1350 / 3.60",
    numbers: { sat: 1350, gpaUnweighted: 3.6 },
    criteria: { ...base },
    incomeBand: null,
    homeState: "IL",
  },
  {
    id: "strict-region",
    label: "Strict region: 1300 / 3.60, economics, within 250 miles of Chicago",
    numbers: { sat: 1300, gpaUnweighted: 3.6 },
    criteria: { ...base, majors: ["Economics"], ...near("midwest", 250) },
    incomeBand: "75-110k",
    homeState: "IL",
    expect: { relaxed: [] },
  },
  {
    id: "tight-budget",
    label: "Tight budget: 1250 / 3.50, nursing, $30-48k, at most $15k a year",
    numbers: { sat: 1250, gpaUnweighted: 3.5 },
    criteria: { ...base, majors: ["Nursing"], aid: "Lenient" },
    incomeBand: "30-48k",
    homeState: "CA",
    // The form's Net cost dealbreaker with a ceiling (phase 3): the budget dealbreaker.
    form: { version: 1, importance: { net_cost: "dealbreaker" }, budgetMax: 15000 },
    expect: { budgetMax: 15000 },
  },
  {
    id: "artsy-small",
    label: "Artsy, small college: 1280 / 3.70, studio art + theatre, small, college town or rural",
    numbers: { sat: 1280, gpaUnweighted: 3.7 },
    criteria: { ...base, majors: ["Studio Art", "Theatre"], sizes: ["Small"], settings: ["College town", "Rural"] },
    incomeBand: null,
    homeState: "OR",
    cards: [
      { cardKey: "large-lecture", rating: "really-bad" },
      { cardKey: "greek", rating: "really-bad" },
      { cardKey: "sports", rating: "bad" },
      { cardKey: "core", rating: "bad" },
    ],
  },
  {
    id: "athlete",
    label: "Athlete: 1150 / 3.30, kinesiology, large or very large, loves game days",
    numbers: { sat: 1150, gpaUnweighted: 3.3 },
    criteria: { ...base, majors: ["Kinesiology"], sizes: ["Large", "Very large"] },
    incomeBand: "48-75k",
    homeState: "FL",
    cards: [{ cardKey: "sports", rating: "love" }, { cardKey: "greek", rating: "good" }, { cardKey: "research", rating: "okay" }],
  },
  {
    id: "impossible-combo",
    label: "Impossible combo: marine biology, small, rural, diverse, test optional, within 100 miles of Denver",
    numbers: { sat: 1200, gpaUnweighted: 3.5 },
    criteria: { ...base, majors: ["Marine Biology"], sizes: ["Small"], settings: ["Rural"], testOptional: "Yes", diversity: "Yes", ...near("mountain", 100) },
    incomeBand: null,
    homeState: "CO",
    // Only Timberline (the edge school) is small, rural, near Denver, test optional and has marine biology, and it isn't
    // diverse: relaxing Diversity alone is enough.
    expect: { relaxed: ["Diversity"] },
  },
  {
    id: "low-stats",
    label: "Low stats: 980 / 2.80, business",
    numbers: { sat: 980, gpaUnweighted: 2.8 },
    criteria: { ...base, majors: ["Business"] },
    incomeBand: "30-48k",
    homeState: "TX",
  },
  {
    id: "in-state-public",
    label: "In-state public seeker: 1300 / 3.70, mechanical engineering, Texas resident, 300 miles of Austin",
    numbers: { sat: 1300, gpaUnweighted: 3.7 },
    criteria: { ...base, majors: ["Mechanical Engineering"], ...near("southcentral", 300) },
    incomeBand: "48-75k",
    homeState: "TX",
  },
  {
    id: "software-family",
    label: "Software engineering (CIP 14.09), where most schools only have other engineering (14.xx)",
    numbers: { sat: 1400, gpaUnweighted: 3.8 },
    criteria: { ...base, majors: ["Software Engineering"] },
    incomeBand: null,
    homeState: "IL",
    expect: { familyMajor: true },
  },
  {
    id: "marine-bio-6digit",
    label: "Marine biology (CIP 26.1302, a 6-digit program): exact program 1.0, ecology-only 0.7, biology-only 0.4",
    numbers: { sat: 1250, gpaUnweighted: 3.6 },
    criteria: { ...base, majors: ["Marine Biology"] },
    incomeBand: null,
    homeState: "NC",
    expect: { sixDigit: "261302" },
  },
  // ---- With the student form (the 17-parameter path) ----
  {
    id: "form-small-rural",
    label: "Form: small, rural or college town, small classes, no Greek life; English; size, setting, classes top 3",
    numbers: { sat: 1300, gpaUnweighted: 3.7 },
    criteria: { ...base, majors: ["English"] },
    incomeBand: null,
    homeState: "VT",
    form: {
      version: 1,
      importance: { size: "very", setting: "very", academic_environment: "very", culture: "somewhat", safety: "dont_care", graduation: "somewhat" },
      sizes: ["under_2k", "2k_5k"],
      settings: ["rural", "college_town"],
      classSize: ["mostly_under_20"],
      culture: { greek_life: "avoid", big_sports: "neutral" },
      topPriorities: ["size", "setting", "academic_environment"],
    },
  },
  {
    id: "form-everything-very",
    label: "Form: everything Very important (uniform, flagged), computer science, big city or suburb",
    numbers: { sat: 1450, gpaUnweighted: 3.85 },
    criteria: { ...base, majors: ["Computer Science"] },
    incomeBand: "75-110k",
    homeState: "CA",
    form: {
      version: 1,
      importance: {
        net_cost: "very", financial_aid: "very", program_availability: "very", program_quality: "very", academic_environment: "very",
        academic_flexibility: "very", experiential_learning: "very", internships_coop: "very", career_outcomes: "very", graduation: "very",
        location: "very", setting: "very", size: "very", culture: "very", safety: "very", housing: "very", support: "very",
      },
      settings: ["big_city", "suburb"],
      sizes: ["15k_30k", "30k_plus"],
      classSize: ["mix"],
      flexibility: ["some_requirements"],
      experiential: ["research_year1"],
      work: ["required_coop"],
      places: ["west"],
      culture: { big_sports: "want" },
      housing: ["first_year_only"],
      topPriorities: ["career_outcomes", "program_quality", "internships_coop"],
    },
  },
  {
    id: "form-support-private",
    label: "Form: support services matter (first-gen, tutoring: PRIVATE picks), biology, aid need-based",
    numbers: { sat: 1220, gpaUnweighted: 3.6 },
    criteria: { ...base, majors: ["Biology"] },
    incomeBand: "0-30k",
    homeState: "GA",
    supportServices: ["first_gen", "tutoring"],
    form: {
      version: 1,
      importance: { support: "very", financial_aid: "very", net_cost: "very", experiential_learning: "somewhat", location: "dont_care" },
      aidTypes: ["need"],
      experiential: ["study_abroad"],
    },
  },
  {
    id: "form-undecided",
    label: "Form: undecided (interest areas), open curriculum, Don't care about size and setting",
    numbers: { sat: 1340, gpaUnweighted: 3.65 },
    criteria: { ...base },
    incomeBand: null,
    homeState: "IL",
    form: {
      version: 1,
      importance: { academic_flexibility: "somewhat", size: "dont_care", setting: "dont_care", housing: "very", internships_coop: "dont_care" },
      undecided: true,
      interestAreas: ["environment", "writing"],
      flexibility: ["open_curriculum"],
      housing: ["four_year_guarantee"],
    },
  },
  {
    id: "form-picks-everything",
    label: "Form: every size and setting picked (= Don't care), honors wanted, near Chicago",
    numbers: { sat: 1260, gpaUnweighted: 3.55 },
    criteria: { ...base, majors: ["Economics"], ...near("midwest", 600) },
    incomeBand: "48-75k",
    homeState: "IL",
    form: {
      version: 1,
      importance: { size: "very", setting: "very", academic_environment: "somewhat", location: "somewhat" },
      sizes: ["under_2k", "2k_5k", "5k_15k", "15k_30k", "30k_plus"],
      settings: ["big_city", "small_city", "suburb", "college_town", "rural"],
      honors: true,
      classSize: ["big_lectures_fine"],
      places: ["midwest", "IL"],
      maxMilesFromHome: 300,
    },
  },
  {
    id: "cds-newer-odds",
    label: "CDS odds: 1200 / 3.50 near Chicago, a school whose newer reviewed CDS is far more selective than its official numbers",
    numbers: { sat: 1200, gpaUnweighted: 3.5 },
    criteria: { ...base, ...near("midwest", 500) },
    incomeBand: null,
    homeState: "IL",
    expect: { cdsMovesBand: "edge-cds-newer" },
  },
];
