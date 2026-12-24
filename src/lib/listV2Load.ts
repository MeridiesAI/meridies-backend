/**
 * List builder v2's reads for one Build College Lists run (lib/listV2.ts decides; this only reads). Called by
 * POST /colleges/list-builder when `listMatchV2For` says this student's counselor has v2.
 *
 *   the student   the ranked majors (the request's criteria, up to 3, mapped to CIP groups in code), the income range
 *                 (student_list_private_answers) and home state (student_list_preferences), BOTH read on the caller's
 *                 own client: only the student and their primary counselor can read the range, so for anyone else it
 *                 is simply unknown and the school's average net price is used. The range stays in this process: it
 *                 is never logged, sent to a model or returned.
 *   the schools   college_stats (control, net price, graduation, retention) and bachelor's college_fields_of_study
 *                 (CIP groups, degrees awarded, earnings), as the caller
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
import type { V2School, V2Student } from "./listV2Score.js";

type Row = Record<string, unknown>;
type Db = Pick<SupabaseClient, "from" | "rpc">;
type Log = { warn(obj: unknown, msg?: string): void };

/**
 * Colleges per fields-of-study read. A large university has up to ~200 bachelor's CIP groups, so 4 stay under
 * PostgREST's 1,000-row cap; a read that still returns the cap is treated as cut off and its schools as unknown.
 */
const PROGRAM_CHUNK = 4;
const ROW_CAP = 1000;
const STATS_CHUNK = 200;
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

export async function loadListV2(deps: MatchLoadDeps, studentId: string, criteria: ListCriteria, candidates: readonly ListSchool[]): Promise<V2Load> {
  const { db, log } = deps;
  const ids = [...new Set(candidates.map((s) => s.collegeId))];
  const majors = criteria.majors.slice(0, MAX_RANKED_MAJORS).map(majorToCips);

  const [privateRow, prefsRow, stats, programs, match] = await Promise.all([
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
    Promise.all(
      chunks(ids, PROGRAM_CHUNK).map(async (part) => {
        const rows = await soft(
          log,
          "college_fields_of_study",
          db
            .from("college_fields_of_study")
            .select("college_id, cip_code, awards, earnings_4yr")
            .eq("credential_level", 3)
            .in("college_id", part)
            .order("college_id")
            .order("cip_code")
            .limit(ROW_CAP),
          []
        );
        if (Array.isArray(rows) && rows.length >= ROW_CAP) {
          log.warn({ part: "college_fields_of_study", colleges: part.length }, "List builder v2: a program read hit the row cap; those schools are unknown");
          return [];
        }
        return rows;
      })
    ),
    ids.length ? loadListMatchRun(deps, studentId, ids) : Promise.resolve(null),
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
  const programsBy = new Map<string, Map<string, { awards: number | null; earnings: number | null }>>();
  for (const part of programs as unknown[]) {
    for (const r of (Array.isArray(part) ? part : []) as Row[]) {
      const id = String(r.college_id);
      const m = programsBy.get(id) ?? new Map();
      m.set(String(r.cip_code), { awards: num(r.awards), earnings: num(r.earnings_4yr) });
      programsBy.set(id, m);
    }
  }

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
      programs: programsBy.get(s.collegeId) ?? new Map(),
      core: (match?.values.get(s.collegeId) ?? {}) as FeatureValues,
    });
  }

  const cips = [...new Set(majors.flat())];
  const unmapped = criteria.majors.slice(0, MAX_RANKED_MAJORS).filter((_, i) => majors[i]!.length === 0);
  const ctx: V2Context = { cips, unmapped, schoolCips: new Map([...programsBy].map(([id, m]) => [id, new Set(m.keys())])) };
  return { student, ctx, schools, match };
}
