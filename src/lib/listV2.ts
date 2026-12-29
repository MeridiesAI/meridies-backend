/**
 * List builder v2: the list for one student (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md; plan
 * docs/superpowers/plans/2026-12-22-list-builder-v2-phase2-odds-scoring.md). Pure.
 *
 *   1. Dealbreakers answer pass, fail or unknown. A school whose data is unknown for one stays on the list, marked
 *      `notVerified` (never removed for unknown data). Majors pass only on the same 4-digit CIP group
 *      (lib/cipMatch.ts); a major that maps to no group keeps v1's field test.
 *   2. When nothing passes, constraints are relaxed in RELAX_ORDER_V2: preferences first, then Majors, then Region
 *      (the miles limit, never relaxed in v1, and the form's Location dealbreaker), then Budget (the form's Net cost
 *      dealbreaker) last. `applyFormDealbreakers` turns the form's dealbreakers into criteria and context.
 *   3. Odds (lib/listV2Odds.ts) decide the band; no school is removed or moved for its score.
 *   4. Scores (lib/listV2Score.ts) order each band; schools without one keep the odds order after the rest.
 *   5. `bandCounts` gives how many of each band to show: 4 reach, 5 target, 4 likely, a short band topped up from
 *      the nearest one, so lists stay balanced and repeatable. Code picks the list; the model only writes reasons.
 */

import {
  AID_FLOOR,
  DIVERSE_MAX,
  fieldFor,
  milesBetween,
  sizeLabel,
  type Fit,
  type ListCriteria,
  type ListPick,
  type ListSchool,
  type StudentNumbers,
} from "./collegesV10.js";
import { meetsLearningSupport } from "./collegeAccessibility.js";
import { offersGroup } from "./cipMatch.js";
import { rankWithinBands, type MatchScore } from "./listMatch.js";
import { fitV2, oddsV2 } from "./listV2Odds.js";

export type V2Constraint = "Diversity" | "Financial aid" | "Location type" | "School size" | "Test optional" | "Learning support" | "Majors" | "Region" | "Budget";

/** The review's relax order: preferences first, then Majors, Region just before Budget, Budget last. */
export const RELAX_ORDER_V2: readonly V2Constraint[] = ["Diversity", "Financial aid", "Location type", "School size", "Test optional", "Learning support", "Majors", "Region", "Budget"];

/** true pass, false fail, null unknown. */
type Verdict = boolean | null;

export type V2Context = {
  /** The student's majors as 4-digit CIP groups (all ranked majors together); empty when none mapped. */
  cips: readonly string[];
  /** The typed majors that mapped to no group: they keep v1's field test, beside the groups. */
  unmapped?: readonly string[];
  /**
   * Each school's bachelor's CIP groups among the student's (the loader reads only those). Present means the school has
   * program data, so an empty set fails the Majors test; absent means no data (unknown).
   */
  schoolCips: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The form's Net cost dealbreaker (phase 3): the student's ceiling and the net price that applies to them at a school
   * (lib/listV2Score.ts netPriceFor; null = unknown, so "not verified"). Absent = no budget dealbreaker.
   */
  budget?: { max: number; priceOf: (collegeId: string) => number | null };
  /** The form's Location dealbreaker: the regions (Census) and states picked. A school passes in one; unknown state = not verified. */
  places?: readonly string[];
};

type Candidate = { school: ListSchool; miles: number | null };

function verdicts(c: ListCriteria, ctx: V2Context): Record<V2Constraint, { on: boolean; test: (x: Candidate) => Verdict }> {
  // A major that maps to CIP groups is checked on the groups; one that maps to none keeps v1's field test. The school
  // passes when either test passes, fails only when every test that can be run fails, else is unknown.
  const fieldMajors = ctx.cips.length > 0 ? (ctx.unmapped ?? []) : c.majors;
  const fields = fieldMajors.map(fieldFor).filter((f): f is NonNullable<ReturnType<typeof fieldFor>> => f !== null);
  return {
    Majors: {
      on: ctx.cips.length > 0 || fields.length > 0,
      test: ({ school }) => {
        const results: Verdict[] = [];
        if (ctx.cips.length > 0) {
          const own = ctx.schoolCips.get(school.collegeId);
          results.push(own ? offersGroup(ctx.cips, own) : null);
        }
        if (fields.length > 0) results.push(school.fields.length ? fields.some((f) => school.fields.includes(f as never)) : null);
        if (results.includes(true)) return true;
        return results.includes(null) ? null : false;
      },
    },
    "School size": {
      on: c.sizes.length > 0,
      test: ({ school }) => (school.undergrads == null ? null : c.sizes.includes(sizeLabel(school.undergrads) ?? "")),
    },
    "Location type": { on: c.settings.length > 0, test: ({ school }) => (school.setting == null ? null : c.settings.includes(school.setting)) },
    "Learning support": {
      on: c.learningSupport === "enhanced" || c.learningSupport === "comprehensive",
      test: ({ school }) => (school.supportLevel == null ? null : meetsLearningSupport(school.supportLevel, c.learningSupport)),
    },
    "Test optional": {
      on: c.testOptional === "Yes",
      test: ({ school }) => (school.testPolicy == null ? null : school.testPolicy === "optional" || school.testPolicy === "blind"),
    },
    "Financial aid": { on: c.aid in AID_FLOOR, test: ({ school }) => (school.needRating == null ? null : school.needRating >= AID_FLOOR[c.aid]!) },
    Diversity: { on: c.diversity === "Yes", test: ({ school }) => (school.largestGroupPct == null ? null : school.largestGroupPct <= DIVERSE_MAX) },
    // The miles limit (the request's origin) and the form's Location dealbreaker (places) are one constraint, Region.
    Region: {
      on: c.origin !== null || (ctx.places?.length ?? 0) > 0,
      test: ({ school, miles }) => {
        const results: Verdict[] = [];
        if (c.origin !== null) results.push(miles == null ? null : miles <= c.miles);
        if (ctx.places?.length) results.push(school.state ? inPlaces(school.state, ctx.places) : null);
        if (results.includes(false)) return false;
        return results.includes(null) ? null : true;
      },
    },
    Budget: {
      on: ctx.budget != null,
      test: ({ school }) => {
        const price = ctx.budget!.priceOf(school.collegeId);
        return price == null ? null : price <= ctx.budget!.max;
      },
    },
  };
}

/** US Census regions by state (DC in the South), for the form's Location dealbreaker. */
const REGION_OF: Readonly<Record<string, string>> = Object.fromEntries([
  ...["CT", "ME", "MA", "NH", "RI", "VT", "NJ", "NY", "PA"].map((x) => [x, "northeast"]),
  ...["IL", "IN", "MI", "OH", "WI", "IA", "KS", "MN", "MO", "NE", "ND", "SD"].map((x) => [x, "midwest"]),
  ...["DE", "DC", "FL", "GA", "MD", "NC", "SC", "VA", "WV", "AL", "KY", "MS", "TN", "AR", "LA", "OK", "TX"].map((x) => [x, "south"]),
  ...["AZ", "CO", "ID", "MT", "NV", "NM", "UT", "WY", "AK", "CA", "HI", "OR", "WA"].map((x) => [x, "west"]),
]);
/** True when a school's state is one of the places, or in one of the picked regions. */
export const inPlaces = (state: string, places: readonly string[]) => places.includes(state) || (REGION_OF[state] != null && places.includes(REGION_OF[state]!));

/** The form's setting keys as the list builder's location types. */
const SETTING_LABEL: Readonly<Record<string, string>> = { big_city: "Major city", small_city: "Small city", suburb: "Suburban", college_town: "College town", rural: "Rural" };

/**
 * The form's dealbreakers applied to one Build College Lists request (phase 3; spec "Student form", Dealbreaker column).
 * The request's own criteria always win; the form fills only what the request leaves open:
 *   Majors    the form's ranked majors, when the request has none and the student marked Program availability a dealbreaker
 *   Setting   the form's settings, when the request has none and Setting is a dealbreaker (not all five picked)
 *   Test optional / Diversity  the form's yes, when the request says nothing (the existing list criteria, back after review)
 *   Location  the places picked, when Location is a dealbreaker (joins Region)
 *   Budget    the ceiling, when Net cost is a dealbreaker with a budget (relaxed last)
 * Pure. Without form answers the criteria come back unchanged and nothing is added.
 */
export function applyFormDealbreakers(
  c: ListCriteria,
  form: { majors?: readonly string[]; settings?: readonly string[]; testOptional?: boolean; diversity?: boolean } | null,
  prefs: { params: Record<string, { dealbreaker: boolean }>; budgetMax: number | null; places: readonly string[] } | null
): { criteria: ListCriteria; budgetMax: number | null; places: string[] } {
  if (!form || !prefs) return { criteria: c, budgetMax: null, places: [] };
  const out: ListCriteria = { ...c };
  if (!c.majors.length && prefs.params.program_availability?.dealbreaker && form.majors?.length) out.majors = [...form.majors].slice(0, 3);
  const settings = (form.settings ?? []).map((k) => SETTING_LABEL[k]).filter((x): x is string => !!x);
  if (!c.settings.length && prefs.params.setting?.dealbreaker && settings.length > 0 && settings.length < 5) out.settings = settings as ListCriteria["settings"];
  if (c.testOptional == null && form.testOptional === true) out.testOptional = "Yes";
  if (c.diversity === "No preference" && form.diversity === true) out.diversity = "Yes";
  const places = prefs.params.location?.dealbreaker ? [...prefs.places] : [];
  return { criteria: out, budgetMax: prefs.budgetMax, places };
}

export const BAND_QUOTA: Readonly<Record<Fit, number>> = { reach: 4, target: 5, likely: 4 };
const NEAREST: Readonly<Record<Fit, readonly Fit[]>> = { reach: ["target", "likely"], target: ["likely", "reach"], likely: ["target", "reach"] };

/** How many of each band to show: the quotas, with a short band's shortfall taken from the nearest band that has more. */
export function bandCounts(available: Readonly<Record<Fit, number>>): Record<Fit, number> {
  const counts: Record<Fit, number> = { reach: 0, target: 0, likely: 0 };
  for (const f of ["reach", "target", "likely"] as const) counts[f] = Math.min(BAND_QUOTA[f], available[f]);
  for (const f of ["reach", "target", "likely"] as const) {
    let short = BAND_QUOTA[f] - counts[f];
    for (const n of NEAREST[f]) {
      if (short <= 0) break;
      const extra = Math.min(short, available[n] - counts[n]);
      if (extra > 0) {
        counts[n] += extra;
        short -= extra;
      }
    }
  }
  return counts;
}

/**
 * The v2 list: candidates that pass (or can't be checked against) the active dealbreakers, banded by v2 odds and
 * ordered inside each band by `score(ids)` (computed over exactly the schools on the list, so percentiles are this
 * list's). Returns the picks and the constraints relaxed.
 */
export function buildListV2(
  student: StudentNumbers,
  schools: readonly ListSchool[],
  c: ListCriteria,
  ctx: V2Context,
  score: (ids: string[]) => ReadonlyMap<string, MatchScore>
): { picks: ListPick[]; relaxed: V2Constraint[] } {
  const withScores = c.testOptional !== "Yes";
  const all: Candidate[] = schools.map((school) => ({
    school,
    miles: c.origin ? Math.round(milesBetween(c.origin, { lat: school.lat, lng: school.lng })) : null,
  }));
  const checks = verdicts(c, ctx);
  const relaxed: V2Constraint[] = [];
  for (;;) {
    const active = RELAX_ORDER_V2.filter((k) => checks[k].on && !relaxed.includes(k));
    const kept: { cand: Candidate; unknown: V2Constraint[] }[] = [];
    for (const cand of all) {
      const unknown: V2Constraint[] = [];
      let ok = true;
      for (const k of active) {
        const v = checks[k].test(cand);
        if (v === false) {
          ok = false;
          break;
        }
        if (v === null) unknown.push(k);
      }
      if (ok) kept.push({ cand, unknown });
    }
    if (kept.length > 0 || active.length === 0) {
      const picks: ListPick[] = kept.map(({ cand, unknown }) => {
        const odds = oddsV2(student, cand.school, withScores);
        const { fit, noAdmitData } = fitV2(cand.school, odds);
        return { school: cand.school, miles: cand.miles, odds, fit, noAdmitData, notVerified: unknown };
      });
      picks.sort((a, b) => (b.odds ?? -1) - (a.odds ?? -1) || (a.school.admit ?? 100) - (b.school.admit ?? 100));
      const scores = score(picks.map((p) => p.school.collegeId));
      const scored = picks.map((p) => ({ ...p, match: scores.get(p.school.collegeId) }));
      return { picks: rankWithinBands(scored, (p) => p.match?.matchScore ?? null), relaxed };
    }
    relaxed.push(active[0]!);
  }
}
