/**
 * Runs one persona through v1 and v2 exactly as POST /colleges/list-builder does, with the database reads replaced by
 * the fixture (in the shapes lib/listV2Load.ts produces) and no model call.
 *
 * KEEP IN STEP WITH THE ROUTE: the v2 glue below (weights, the logged weights without net cost, the score callback, the
 * scoring version, the band quotas and the shown slice) mirrors the `if (v2)` branch of the list-builder route in
 * src/routes/collegesV10.ts. Every decision itself is the real library code (lib/listV2.ts, listV2Odds.ts,
 * listV2Score.ts, cipMatch.ts); only the wiring is repeated here. When that branch changes, change this file too (or,
 * better, move the glue into a lib function both call).
 */

import { buildList, type Fit, type ListCriteria, type ListPick, type ListSchool } from "../../src/lib/collegesV10.js";
import { majorToCips } from "../../src/lib/cipMatch.js";
import { studentWeights, type MatchScore } from "../../src/lib/listMatch.js";
import { bandCounts, buildListV2, type V2Constraint, type V2Context } from "../../src/lib/listV2.js";
import { MAX_RANKED_MAJORS } from "../../src/lib/listV2Load.js";
import {
  loggedAttributes,
  SCORING_VERSION_V2,
  SCORING_VERSION_V2_PRIVATE,
  scoreV2,
  UNLOGGED_ATTRIBUTES,
  usesPrivateIncome,
  v2Values,
  v2Weights,
  type V2School,
  type V2Student,
} from "../../src/lib/listV2Score.js";
import type { FixtureSchool } from "./fixture.js";
import type { Persona } from "./personas.js";

export const FITS: readonly Fit[] = ["reach", "target", "likely"];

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
  loggedMatch: Map<string, MatchScore>;
  scoringVersion: string;
  impressions: ImpressionRow[];
};

export type V1Run = { picks: ListPick[]; relaxed: string[]; shown: Record<Fit, ListPick[]> };

/** The fixture school as list_v2_programs + college_stats + the feature reads give it to v2. */
export function toV2School(s: FixtureSchool, cips: readonly string[]): V2School {
  const programs = new Map<string, { awards: number | null; earnings: number | null }>();
  let totalAwards: number | null = null;
  if (s.programs) {
    totalAwards = Object.values(s.programs).reduce((a, p) => a + p.awards, 0);
    // The loader reads only the student's own groups (list_v2_programs(p_cips)).
    for (const c of cips) if (s.programs[c]) programs.set(c, { awards: s.programs[c]!.awards, earnings: s.programs[c]!.earnings });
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
    core: s.core,
  };
}

export type RunOptions = {
  /** Override the persona's income range (null = none). */
  incomeBand?: string | null;
  /** Feed the schools in this order instead of the fixture's (the database guarantees no order). */
  order?: readonly FixtureSchool[];
};

export function runV2(persona: Persona, catalog: readonly FixtureSchool[], opts: RunOptions = {}): V2Run {
  const schools = opts.order ?? catalog;
  const criteria: ListCriteria = persona.criteria;
  // lib/listV2Load.ts loadListV2: the ranked majors to CIP groups, the private answers, the schools.
  const majors = criteria.majors.slice(0, MAX_RANKED_MAJORS).map(majorToCips);
  const cips = [...new Set(majors.flat())];
  const student: V2Student = {
    majors,
    incomeBand: opts.incomeBand !== undefined ? opts.incomeBand : persona.incomeBand,
    homeState: persona.homeState,
  };
  const bySchool = new Map(schools.map((s) => [s.list.collegeId, toV2School(s, cips)]));
  const unmapped = criteria.majors.slice(0, MAX_RANKED_MAJORS).filter((_, i) => majors[i]!.length === 0);
  const schoolCips = new Map<string, ReadonlySet<string>>();
  for (const s of schools) if (s.programs) schoolCips.set(s.list.collegeId, new Set(cips.filter((c) => s.programs![c])));
  const ctx: V2Context = { cips, unmapped, schoolCips };

  // The route's v2 branch (src/routes/collegesV10.ts). No opportunities: they need embeddings of the student's interests.
  const weights = v2Weights(studentWeights(persona.cards ?? []), student) as Record<string, number>;
  const opps = new Map();
  let values = new Map<string, Record<string, number | undefined>>();
  let loggedMatch = new Map<string, MatchScore>();
  const loggedWeights = Object.fromEntries(Object.entries(weights).filter(([k]) => !UNLOGGED_ATTRIBUTES.has(k)));
  const listSchools: ListSchool[] = schools.map((s) => ({ ...s.list, fields: [...s.list.fields] }));
  const built = buildListV2(persona.numbers, listSchools, criteria, ctx, (ids) => {
    values = v2Values(student, ids.map((id) => bySchool.get(id)!).filter(Boolean));
    loggedMatch = scoreV2(loggedWeights, values, opps, ids);
    return scoreV2(weights, values, opps, ids);
  });
  const scoringVersion = usesPrivateIncome(student) ? SCORING_VERSION_V2_PRIVATE : SCORING_VERSION_V2;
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
        attributes: loggedAttributes(values.get(p.school.collegeId) ?? {}),
        matchScore: m?.matchScore ?? null,
        coreScore: m?.coreScore ?? null,
      };
    })
  );
  return { student, ctx, picks: built.picks, relaxed: built.relaxed, counts, shown, values, weights, loggedWeights, loggedMatch, scoringVersion, impressions };
}

/** v1 as every user without the v2 flag sees it (LIST_MATCH_ENABLED off: odds order, 4 a band). */
export function runV1(persona: Persona, catalog: readonly FixtureSchool[]): V1Run {
  const { picks, relaxed } = buildList(persona.numbers, catalog.map((s) => ({ ...s.list, fields: [...s.list.fields] })), persona.criteria);
  const shown = Object.fromEntries(FITS.map((f) => [f, picks.filter((p) => p.fit === f).slice(0, 4)])) as Record<Fit, ListPick[]>;
  return { picks, relaxed, shown };
}

/** The shown list in display order: reaches, targets, likelies. */
export const displayOrder = (shown: Record<Fit, ListPick[]>): ListPick[] => FITS.flatMap((f) => shown[f]);
