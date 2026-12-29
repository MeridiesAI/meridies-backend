/**
 * Runs one persona through v1 and v2 exactly as POST /colleges/list-builder does, with the database reads replaced by
 * the fixture (in the shapes lib/listV2Load.ts produces) and no model call.
 *
 * The scoring wiring (weights, logged weights, the score callback, the version) is lib/listV2Plan.ts, the same function
 * the route calls. KEEP IN STEP WITH THE ROUTE what is still repeated here: the loader's shapes (toV2School, the form
 * and private answers -> preferences, as lib/listV2Load.ts does; the CDS odds rows, cdsOddsRows), the reviewed CDS odds
 * applied to the candidates before buildListV2 (applyCdsOdds, as the route does), the band quotas and the shown slice.
 */

import { buildList, type Fit, type ListCriteria, type ListPick, type ListSchool } from "../../src/lib/collegesV10.js";
import { applyCdsOdds, cdsOddsOverrides, type OddsRow, type SchoolOddsOverrides } from "../../src/lib/cds/cdsOdds.js";
import { majorToCip6s, majorToCips } from "../../src/lib/cipMatch.js";
import { studentWeights, type MatchScore } from "../../src/lib/listMatch.js";
import { applyFormDealbreakers, bandCounts, buildListV2, type V2Constraint, type V2Context } from "../../src/lib/listV2.js";
import { formAnswersToPreferences, type ListPreferences } from "../../src/lib/listV2Form.js";
import { completionCodesFor, MAX_RANKED_MAJORS } from "../../src/lib/listV2Load.js";
import { planV2Scoring } from "../../src/lib/listV2Plan.js";
import { loggedAttributes, netPriceFor, type V2School, type V2Student } from "../../src/lib/listV2Score.js";
import type { FixtureSchool } from "./fixture.js";
import type { Persona } from "./personas.js";

export const FITS: readonly Fit[] = ["reach", "target", "likely"];

/** The fixture school offers a student code: the 4-digit group, or for a broad major any group of its 2-digit family. */
export const offersCip = (s: FixtureSchool, cip: string): boolean =>
  !!s.programs && (cip.length === 2 ? Object.keys(s.programs).some((g) => g.startsWith(cip)) : !!s.programs[cip]);

/** What one impression row would hold for a shown school (lib/listLearning.ts logImpressions, v2 fields). */
export type ImpressionRow = {
  collegeId: string;
  fit: Fit;
  bandRank: number;
  scoringVersion: string;
  weights: Record<string, number>;
  attributes: Record<string, number>;
  matchScore: number | null;
  coreScore: number | null;
};

export type V2Run = {
  student: V2Student;
  ctx: V2Context;
  picks: ListPick[];
  relaxed: V2Constraint[];
  counts: Record<Fit, number>;
  shown: Record<Fit, ListPick[]>;
  /** Every list school's parameter values (0-1 or absent), as scoring saw them. */
  values: Map<string, Record<string, number | undefined>>;
  weights: Record<string, number>;
  loggedWeights: Record<string, number>;
  loggedMatch: ReadonlyMap<string, MatchScore>;
  /** The form's preferences, or null on the card-sort path. */
  prefs: ListPreferences | null;
  path: "form" | "cards";
  scoringVersion: string;
  impressions: ImpressionRow[];
  /** The reviewed CDS odds overrides the run applied (lib/cds/cdsOdds.ts), from the fixture's `cds`. */
  oddsOverrides: ReadonlyMap<string, SchoolOddsOverrides>;
};

export type V1Run = { picks: ListPick[]; relaxed: string[]; shown: Record<Fit, ListPick[]> };

/**
 * The fixture school as list_v2_programs + college_stats + the feature reads give it to v2. `codes6` = the 6-digit codes
 * the loader asks list_v2_completions for (completionCodesFor); empty = no call, so no `completions` at all.
 */
export function toV2School(s: FixtureSchool, cips: readonly string[], codes6: readonly string[] = []): V2School {
  const programs = new Map<string, { awards: number | null; earnings: number | null }>();
  let totalAwards: number | null = null;
  if (s.programs) {
    totalAwards = Object.values(s.programs).reduce((a, p) => a + p.awards, 0);
    // The loader reads only the student's own groups (list_v2_programs(p_cips)).
    // A broad major (a 2-digit family) gets every row of its family (20261229810003).
    for (const [g, p] of Object.entries(s.programs)) if (cips.includes(g) || cips.includes(g.slice(0, 2))) programs.set(g, { awards: p.awards, earnings: p.earnings });
  }
  return {
    collegeId: s.list.collegeId,
    control: s.control,
    state: s.list.state,
    netPriceByIncome: s.netPriceByIncome,
    avgNetPrice: s.avgNetPrice,
    gradRate: s.gradRate,
    retention: s.retention,
    programs,
    totalAwards,
    // list_v2_programs' `families` (20261229800001): every 2-digit family the school has.
    families: s.programs ? new Set(Object.keys(s.programs).map((g) => g.slice(0, 2))) : null,
    // list_v2_completions (20261229400002): the asked codes the school reported; a school without rows = null (unknown).
    ...(codes6.length ? { completions: s.completions ? new Set(codes6.filter((c) => c in s.completions!)) : null } : {}),
    core: s.core,
    // The attribute read: core features plus the CDS / official keys, one winner per key.
    features: { ...(Object.fromEntries(Object.entries(s.core).filter((e): e is [string, number] => typeof e[1] === "number"))), ...s.features },
    studentFacultyRatio: s.studentFacultyRatio,
    undergrads: s.list.undergrads,
    setting: s.list.setting,
    lat: s.list.lat,
    lng: s.list.lng,
  };
}

/**
 * The fixture's CDS odds inputs as the college_feature_values rows loadCdsOddsOverrides reads: one 'cds' row per value,
 * and the official ('ipeds') row of the same key in the year it is compared with, when the school has an official value.
 */
export function cdsOddsRows(catalog: readonly FixtureSchool[]): OddsRow[] {
  const rows: OddsRow[] = [];
  const keys = [["admit", "admit_rate"], ["satMid", "sat_mid"], ["gpaMid", "gpa_mid"]] as const;
  for (const s of catalog) {
    if (!s.cds) continue;
    for (const [field, featureKey] of keys) {
      const raw = s.cds[field];
      if (raw == null) continue;
      rows.push({ collegeId: s.list.collegeId, featureKey, sourceType: "cds", sourceYear: s.cds.year, raw });
      if (s.cds.officialYear != null && s.list[field] != null) rows.push({ collegeId: s.list.collegeId, featureKey, sourceType: "ipeds", sourceYear: s.cds.officialYear, raw: s.list[field] });
    }
  }
  return rows;
}

export type RunOptions = {
  /** Override the persona's income range (null = none). */
  incomeBand?: string | null;
  /** Feed the schools in this order instead of the fixture's (the database guarantees no order). */
  order?: readonly FixtureSchool[];
  /** Override the persona's private support-service picks. */
  supportServices?: Persona["supportServices"];
  /** Drop every school's completions rows (as before the IPEDS data is loaded). */
  stripCompletions?: boolean;
  /** Map no major to a 6-digit program (the 4-digit-only behavior, before this matching existed). */
  noCip6?: boolean;
};

export function runV2(persona: Persona, catalog: readonly FixtureSchool[], opts: RunOptions = {}): V2Run {
  const schools = (opts.order ?? catalog).map((s) => (opts.stripCompletions ? { ...s, completions: null } : s));
  const criteria: ListCriteria = persona.criteria;
  // lib/listV2Load.ts loadListV2: the ranked majors to CIP groups, the private answers, the schools.
  const majorTexts = (criteria.majors.length ? criteria.majors : (persona.form?.majors ?? [])).slice(0, MAX_RANKED_MAJORS);
  const majors = majorTexts.map(majorToCips);
  const cips = [...new Set(majors.flat())];
  const majors6 = opts.noCip6 ? majorTexts.map(() => []) : majorTexts.map(majorToCip6s);
  const codes6 = completionCodesFor(majors6);
  const student: V2Student = {
    majors,
    ...(majors6.some((c) => c.length) ? { majors6 } : {}),
    incomeBand: opts.incomeBand !== undefined ? opts.incomeBand : persona.incomeBand,
    homeState: persona.homeState,
    origin: criteria.origin ? { lat: criteria.origin.lat, lng: criteria.origin.lng } : null,
  };
  const bySchool = new Map(schools.map((s) => [s.list.collegeId, toV2School(s, cips, codes6)]));
  const support = opts.supportServices !== undefined ? opts.supportServices : (persona.supportServices ?? []);
  const prefs = persona.form
    ? formAnswersToPreferences(persona.form, { incomeBand: null, supportServices: [...support] }, { hasMajor: majors.some((m) => m.length > 0) })
    : null;
  // lib/listV2Load.ts: the form's dealbreakers join the request's criteria where it leaves them open.
  const applied = applyFormDealbreakers(criteria, persona.form ?? null, prefs);
  const dealMajors = applied.criteria.majors.slice(0, MAX_RANKED_MAJORS);
  const dealCips = [...new Set(dealMajors.map(majorToCips).flat())];
  const unmapped = dealMajors.filter((m) => majorToCips(m).length === 0);
  const schoolCips = new Map<string, ReadonlySet<string>>();
  for (const s of schools) if (s.programs) schoolCips.set(s.list.collegeId, new Set(dealCips.filter((c) => offersCip(s, c))));
  const ctx: V2Context = {
    cips: dealCips,
    unmapped,
    schoolCips,
    ...(applied.budgetMax != null ? { budget: { max: applied.budgetMax, priceOf: (id: string) => (bySchool.has(id) ? netPriceFor(student, bySchool.get(id)!) : null) } } : {}),
    ...(applied.places.length ? { places: applied.places } : {}),
  };

  // lib/listV2Plan.ts, exactly as the route. No opportunities: they need embeddings of the student's interests.
  const plan = planV2Scoring({ student, schools: bySchool, cardWeights: studentWeights(persona.cards ?? []), prefs, opportunities: new Map() });
  const listSchools: ListSchool[] = schools.map((s) => ({ ...s.list, fields: [...s.list.fields] }));
  // As the route: reviewed CDS admit rate / SAT / GPA middles replace older official ones for v2 odds only.
  const oddsOverrides = cdsOddsOverrides(cdsOddsRows(schools));
  const built = buildListV2(persona.numbers, applyCdsOdds(listSchools, oddsOverrides), applied.criteria, ctx, plan.score);
  const values = plan.values();
  const loggedMatch = plan.loggedMatch();
  const loggedWeights = plan.loggedWeights;
  const scoringVersion = plan.version;
  const loggedAttrs = plan.loggedAttributes();
  const available: Record<Fit, number> = { reach: 0, target: 0, likely: 0 };
  for (const p of built.picks) available[p.fit]++;
  const counts = bandCounts(available);
  const shown = Object.fromEntries(FITS.map((f) => [f, built.picks.filter((p) => p.fit === f).slice(0, counts[f])])) as Record<Fit, ListPick[]>;
  const impressions: ImpressionRow[] = FITS.flatMap((f) =>
    shown[f].map((p, i) => {
      const m = loggedMatch.get(p.school.collegeId);
      return {
        collegeId: p.school.collegeId,
        fit: f,
        bandRank: i + 1,
        scoringVersion,
        weights: loggedWeights,
        attributes: loggedAttrs.get(p.school.collegeId) ?? loggedAttributes({}),
        matchScore: m?.matchScore ?? null,
        coreScore: m?.coreScore ?? null,
      };
    })
  );
  return { student, ctx, picks: built.picks, relaxed: built.relaxed, counts, shown, values, weights: plan.weights, loggedWeights, loggedMatch, scoringVersion, impressions, prefs, path: plan.path, oddsOverrides };
}

/** v1 as every user without the v2 flag sees it (LIST_MATCH_ENABLED off: odds order, 4 a band). */
export function runV1(persona: Persona, catalog: readonly FixtureSchool[]): V1Run {
  const { picks, relaxed } = buildList(persona.numbers, catalog.map((s) => ({ ...s.list, fields: [...s.list.fields] })), persona.criteria);
  const shown = Object.fromEntries(FITS.map((f) => [f, picks.filter((p) => p.fit === f).slice(0, 4)])) as Record<Fit, ListPick[]>;
  return { picks, relaxed, shown };
}

/** The shown list in display order: reaches, targets, likelies. */
export const displayOrder = (shown: Record<Fit, ListPick[]>): ListPick[] => FITS.flatMap((f) => shown[f]);
