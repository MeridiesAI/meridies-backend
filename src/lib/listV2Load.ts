/**
 * List builder v2's reads for one Build College Lists run (lib/listV2.ts decides; this only reads). Called by
 * POST /colleges/list-builder when `listMatchV2For` says this student's counselor has v2.
 *
 *   the student   the ranked majors (the request's criteria, up to 3, mapped to CIP groups in code), the income range
 *                 (student_list_private_answers) and home state (student_list_preferences), BOTH read on the caller's
 *                 own client: only the student and their primary counselor can read the range, so for anyone else it
 *                 is simply unknown and the school's average net price is used. The range stays in this process: it
 *                 is never logged, sent to a model or returned.
 *   the schools   college_stats (control, net price, graduation, retention), as the caller, and, in ONE call for every
 *                 candidate, list_v2_programs (20261227000001): each school's total bachelor's degrees and the rows for
 *                 the student's own CIP groups only (degrees awarded, earnings). A school with no bachelor's rows is
 *                 absent (unknown); before the migration every school's programs are unknown.
 *   CDS odds      the 'cds' (and official) college_feature_values rows admit_rate / sat_mid / gpa_mid, as the caller, in
 *                 parts of 100 colleges (lib/cds/cdsOdds.ts): the route applies them to the v2 candidates' odds inputs
 *                 where the CDS is newer than the official data. Absent before 20261222000001 or any import (none used).
 *   the rest      v1's loader (lib/listMatchLoad.ts loadListMatchRun): card weights, core feature values per source,
 *                 and the opportunity scores
 *
 * Never throws: a read that fails leaves that part unknown (logged by code only).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { majorToCips } from "./cipMatch.js";
import type { ListCriteria, ListSchool } from "./collegesV10.js";
import type { FeatureValues } from "./listMatch.js";
import { loadListMatchRun, type MatchLoadDeps, type MatchRun } from "./listMatchLoad.js";
import type { V2Context } from "./listV2.js";
import { CDS_ODDS_KEYS } from "./cds/cdsDerive.js";
import { cdsOddsOverrides, type OddsRow, type SchoolOddsOverrides } from "./cds/cdsOdds.js";
import type { V2School, V2Student } from "./listV2Score.js";

type Row = Record<string, unknown>;
type Db = Pick<SupabaseClient, "from" | "rpc">;
type Log = { warn(obj: unknown, msg?: string): void };

/** Colleges per college_stats read: 100 ids keep the request address under the gateway's 8 KB (414 past it). */
const STATS_CHUNK = 100;
/** Colleges per list_v2_programs call (the function refuses more than 2,000; one run has about 350). */
const PROGRAM_CALL_MAX = 2000;
export const MAX_RANKED_MAJORS = 3;

const codeOf = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown");
const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export type V2Load = {
  student: V2Student;
  ctx: V2Context;
  schools: ReadonlyMap<string, V2School>;
  /** v1's run (card weights, core values, opportunities); null when nothing could be read. */
  match: MatchRun | null;
  /** Per school, the reviewed CDS odds inputs (lib/cds/cdsOdds.ts); empty when none were read. */
  oddsOverrides: ReadonlyMap<string, SchoolOddsOverrides>;
};

async function soft<T>(log: Log, part: string, q: PromiseLike<{ data: unknown; error: unknown }>, fallback: T): Promise<T | unknown> {
  try {
    const { data, error } = await q;
    if (error) {
      log.warn({ part, code: codeOf(error) }, "List builder v2: a read failed; that part is unknown");
      return fallback;
    }
    return data;
  } catch (err) {
    log.warn({ part, code: codeOf(err) }, "List builder v2: a read failed; that part is unknown");
    return fallback;
  }
}

type SchoolPrograms = { totalAwards: number | null; programs: Map<string, { awards: number | null; earnings: number | null }> };

/** Each school's bachelor's programs for these CIP groups and its total degrees, from list_v2_programs; empty on failure. */
async function readPrograms(db: Db, log: Log, ids: string[], cips: string[]): Promise<Map<string, SchoolPrograms>> {
  const out = new Map<string, SchoolPrograms>();
  const parts = await Promise.all(
    chunks(ids, PROGRAM_CALL_MAX).map((part) => soft(log, "list_v2_programs", db.rpc("list_v2_programs", { p_college_ids: part, p_cips: cips }), []))
  );
  for (const part of parts) {
    for (const r of (Array.isArray(part) ? part : []) as Row[]) {
      const programs = new Map<string, { awards: number | null; earnings: number | null }>();
      for (const p of (Array.isArray(r.programs) ? r.programs : []) as Row[]) programs.set(String(p.cip), { awards: num(p.awards), earnings: num(p.earnings) });
      out.set(String(r.college_id), { totalAwards: num(r.total_awards), programs });
    }
  }
  return out;
}

export async function loadListV2(deps: MatchLoadDeps, studentId: string, criteria: ListCriteria, candidates: readonly ListSchool[]): Promise<V2Load> {
  const { db, log } = deps;
  const ids = [...new Set(candidates.map((s) => s.collegeId))];
  const majors = criteria.majors.slice(0, MAX_RANKED_MAJORS).map(majorToCips);
  const cips = [...new Set(majors.flat())];

  const [privateRow, prefsRow, stats, programs, match, oddsParts] = await Promise.all([
    soft(log, "private_answers", db.from("student_list_private_answers").select("income_band").eq("student_id", studentId).maybeSingle(), null),
    soft(log, "preferences", db.from("student_list_preferences").select("home_state").eq("student_id", studentId).maybeSingle(), null),
    Promise.all(
      chunks(ids, STATS_CHUNK).map((part) =>
        soft(
          log,
          "college_stats",
          db.from("college_stats").select("college_id, control, avg_net_price, net_price_by_income, grad_rate, grad_rate_on_time, retention_rate").in("college_id", part),
          []
        )
      )
    ),
    ids.length ? readPrograms(db, log, ids, cips) : Promise.resolve(new Map<string, SchoolPrograms>()),
    ids.length ? loadListMatchRun(deps, studentId, ids) : Promise.resolve(null),
    Promise.all(
      chunks(ids, STATS_CHUNK).map((part) =>
        soft(
          log,
          "cds_odds",
          db
            .from("college_feature_values")
            .select("college_id, feature_key, source_type, source_year, raw")
            .in("college_id", part)
            .in("feature_key", [...CDS_ODDS_KEYS])
            .in("source_type", ["cds", "ipeds", "scorecard"])
            .limit(1000),
          []
        )
      )
    ),
  ]);

  const income = (privateRow as Row | null)?.income_band;
  const home = (prefsRow as Row | null)?.home_state;
  const student: V2Student = {
    majors,
    incomeBand: typeof income === "string" ? income : null,
    homeState: typeof home === "string" && /^[A-Z]{2}$/.test(home) ? home : null,
  };

  const statsBy = new Map<string, Row>();
  for (const part of stats as unknown[]) for (const r of (Array.isArray(part) ? part : []) as Row[]) statsBy.set(String(r.college_id), r);
  const programsBy = programs as Map<string, SchoolPrograms>;

  const schools = new Map<string, V2School>();
  for (const s of candidates) {
    const st = statsBy.get(s.collegeId);
    const npi = st?.net_price_by_income;
    schools.set(s.collegeId, {
      collegeId: s.collegeId,
      control: typeof st?.control === "string" ? st.control : null,
      state: s.state,
      netPriceByIncome: npi && typeof npi === "object" && !Array.isArray(npi) ? (npi as Record<string, number>) : {},
      avgNetPrice: num(st?.avg_net_price),
      gradRate: num(st?.grad_rate_on_time) ?? num(st?.grad_rate),
      retention: num(st?.retention_rate),
      programs: programsBy.get(s.collegeId)?.programs ?? new Map(),
      totalAwards: programsBy.get(s.collegeId)?.totalAwards ?? null,
      core: (match?.values.get(s.collegeId) ?? {}) as FeatureValues,
    });
  }

  const unmapped = criteria.majors.slice(0, MAX_RANKED_MAJORS).filter((_, i) => majors[i]!.length === 0);
  const ctx: V2Context = { cips, unmapped, schoolCips: new Map([...programsBy].map(([id, p]) => [id, new Set(p.programs.keys())])) };
  const oddsRows: OddsRow[] = [];
  for (const part of oddsParts as unknown[])
    for (const r of (Array.isArray(part) ? part : []) as Row[])
      oddsRows.push({ collegeId: String(r.college_id), featureKey: String(r.feature_key), sourceType: String(r.source_type), sourceYear: num(r.source_year), raw: num(r.raw) });
  return { student, ctx, schools, match, oddsOverrides: cdsOddsOverrides(oddsRows) };
}
