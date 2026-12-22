/**
 * List builder v2 odds (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Scoring and ranking" step 1, with
 * the review's must-fix 7 and 8). Pure.
 *
 *   ratio = a/(1-a) · e^(0.35·s + 0.35·g),  odds = ratio/(1+ratio), capped at 90 %
 *
 * a is the admit rate clamped to 1-99 % (so 0 % and 100 % work), s = (student SAT − school SAT middle) / 80 when both
 * are known and scores count, g = (student unweighted GPA − school GPA middle) / 0.2 only when the school's GPA middle is
 * 4.0 or lower AND its source marks it unweighted (the Common Data Set doesn't say, so nothing does yet: g is 0 today).
 * Unlike v1's `admit × e^(...)`, the odds ratio never passes 100 %, which also lifts low-number students at easy schools
 * (the review accepted that side effect; the golden personas check it before launch).
 *
 * Bands: no admit rate → reach, labelled "no admit data"; under 25 % admitted or odds under 35 % → reach; under 70 % →
 * target; else likely. The constants are hand-set and get fitted later from the outcomes table.
 */

import type { Fit } from "./collegesV10.js";

export const ODDS_V2 = {
  satStep: 80,
  gpaStep: 0.2,
  coefficient: 0.35,
  admitFloor: 0.01,
  admitCeiling: 0.99,
  /** Odds never shown above this, %. */
  cap: 90,
  /** Admitted under this, % → reach whatever the numbers say. */
  reachAdmitBelow: 25,
  reachOddsBelow: 35,
  targetOddsBelow: 70,
  /** A GPA middle above this is weighted (or another scale): the GPA term is left out. */
  gpaMidMax: 4.0,
} as const;

export type OddsStudent = { sat: number | null; gpaUnweighted: number | null };
export type OddsSchool = {
  /** Admit rate, % (0-100), or null. */
  admit: number | null;
  satMid: number | null;
  gpaMid: number | null;
  /** True only when the GPA middle's source says it is unweighted. */
  gpaMidUnweighted?: boolean;
};

const known = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** The student's odds at one school, %, or null when the school publishes no admit rate. */
export function oddsV2(student: OddsStudent, school: OddsSchool, withScores: boolean): number | null {
  if (!known(school.admit)) return null;
  const a = Math.min(ODDS_V2.admitCeiling, Math.max(ODDS_V2.admitFloor, school.admit / 100));
  const s = withScores && known(student.sat) && known(school.satMid) && school.satMid > 0 ? (student.sat - school.satMid) / ODDS_V2.satStep : 0;
  const g =
    known(student.gpaUnweighted) && known(school.gpaMid) && school.gpaMid > 0 && school.gpaMid <= ODDS_V2.gpaMidMax && school.gpaMidUnweighted === true
      ? (student.gpaUnweighted - school.gpaMid) / ODDS_V2.gpaStep
      : 0;
  const ratio = (a / (1 - a)) * Math.exp(ODDS_V2.coefficient * s + ODDS_V2.coefficient * g);
  const odds = (100 * ratio) / (1 + ratio);
  return Math.min(ODDS_V2.cap, Math.round(odds * 100) / 100);
}

export type FitV2 = { fit: Fit; noAdmitData: boolean };

export function fitV2(school: OddsSchool, odds: number | null): FitV2 {
  if (!known(school.admit) || odds == null) return { fit: "reach", noAdmitData: true };
  if (school.admit < ODDS_V2.reachAdmitBelow || odds < ODDS_V2.reachOddsBelow) return { fit: "reach", noAdmitData: false };
  if (odds < ODDS_V2.targetOddsBelow) return { fit: "target", noAdmitData: false };
  return { fit: "likely", noAdmitData: false };
}
