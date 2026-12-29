/**
 * The Reach / Target / Safety tag on a school a student added from Build College Lists.
 *
 * A student can't set a school's `fit` (private.student_colleges_counselor_columns refuses it: fit is the
 * counselor's judgement), yet the counselor reads the same board and expects a tag on every card. So the SERVER
 * works it out, with the Builder's own rules (lib/collegesV10.ts studentOdds + fitFor: the school's published
 * admit rate moved by where the student's SAT and unweighted GPA sit against the school's middle; under 15%
 * admitted is a reach for anyone; no published rate is a reach) from the student's numbers on file, and writes it
 * with the service client. Nothing here takes a tag from the request.
 *
 * It is always read WITH scores, even when the student built a test-optional list: the tag on the board means
 * "your odds given your scores", and it can differ from the tier the Builder showed for a test-optional run.
 *
 * List builder v2 (the student's counselor has list_match_v2, lib/listMatchLoad.ts listMatchV2For): the caller passes
 * `v2: true` and the reviewed CDS odds overrides (lib/listV2Load.ts loadCdsOddsOverrides). The tag is then worked out
 * exactly as the v2 list bands a school (lib/listV2.ts buildListV2): the CDS overrides applied
 * (lib/cds/cdsOdds.ts applyCdsOdds), then v2's odds and bands (lib/listV2Odds.ts oddsV2 + fitV2: odds ratio capped at
 * 90, under 25% admitted is a reach). So the tag matches the band the list showed, with scores (a test-optional v2 run
 * can still differ, as in v1). v1 (no `v2` flag): v1's rules, overrides ignored, unchanged.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fitFor, studentOdds, type Fit, type ListSchool, type StudentNumbers } from "./collegesV10.js";
import { applyCdsOdds, type SchoolOddsOverrides } from "./cds/cdsOdds.js";
import { fitV2, oddsV2 } from "./listV2Odds.js";

/** Reach / Target / Safety by catalog college id, one answer per school. */
export function fitsForSchools(numbers: StudentNumbers, schools: ListSchool[]): Map<string, Fit> {
  const fits = new Map<string, Fit>();
  for (const s of schools) {
    if (fits.has(s.collegeId)) continue;
    fits.set(s.collegeId, fitFor(s, studentOdds(numbers, s, true)));
  }
  return fits;
}

type Log = { warn(obj: unknown, msg?: string): void };

/**
 * Writes `fit` (and only `fit`) on rows the student has just added. The update is keyed on the row, the student
 * AND `added_by = the student`, so it can never touch a row the counselor added or a tag the counselor set on a
 * school that was already there. A row with no catalog school (typed in by hand) has no odds to read and is left
 * alone. Never throws: a row whose write fails simply has no tag, and the counselor can set it. Returns how many
 * rows were tagged.
 */
export async function stampFits(
  svc: Pick<SupabaseClient, "from"> | null,
  opts: {
    studentId: string;
    numbers: StudentNumbers;
    rows: { rowId: string; school: ListSchool | null }[];
    log: Log;
    /** The student's lists use list builder v2: tag with v2's odds and bands, as the v2 list does. Absent = v1. */
    v2?: boolean;
    /** v2 only (ignored without `v2`): the reviewed CDS odds overrides the v2 list used. Absent or empty = official. */
    oddsOverrides?: ReadonlyMap<string, SchoolOddsOverrides>;
  }
): Promise<number> {
  if (!svc) return 0;
  let stamped = 0;
  for (const { rowId, school: listed } of opts.rows) {
    if (!listed) continue;
    let fit: Fit;
    if (opts.v2) {
      const school = opts.oddsOverrides?.size ? applyCdsOdds([listed], opts.oddsOverrides)[0]! : listed;
      fit = fitV2(school, oddsV2(opts.numbers, school, true)).fit;
    } else {
      fit = fitFor(listed, studentOdds(opts.numbers, listed, true));
    }
    try {
      const { error } = await svc
        .from("student_colleges")
        .update({ fit })
        .eq("id", rowId)
        .eq("student_id", opts.studentId)
        .eq("added_by", opts.studentId);
      if (error) {
        opts.log.warn({ code: (error as { code?: string }).code }, "Couldn't tag a school the student added; it stays untagged");
        continue;
      }
      stamped++;
    } catch (err) {
      opts.log.warn({ err: err instanceof Error ? err.message : String(err) }, "Couldn't tag a school the student added; it stays untagged");
    }
  }
  return stamped;
}
