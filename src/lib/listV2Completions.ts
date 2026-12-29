/**
 * List builder v2: each candidate school's 6-digit bachelor's programs (IPEDS Completions) in one call,
 * public.list_v2_completions (20261229400002), the 6-digit twin of list_v2_programs. Called by lib/listV2Load.ts when a
 * ranked major names a 6-digit program, for the 6-digit tiers (spec "Majors": same 6-digit code 1.0, 4-digit group 0.7,
 * family 0.4; lib/listV2Score.ts majorMatchOf).
 *
 *   readCompletions(db, log, collegeIds, cip6s) -> Map<collegeId, { dataYear, totalAwards, programs: Map<cip6, ...> }>
 *
 * A school with no completions rows is absent (unknown, never "offers nothing"). Each school's newest data year only.
 * Never throws: a failed call (or the migration not applied yet, PGRST202) leaves that part unknown, logged by code.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCip6 } from "./cip6.js";

type Row = Record<string, unknown>;
type Db = Pick<SupabaseClient, "rpc">;
type Log = { warn(obj: unknown, msg?: string): void };

/** The function refuses more than 2,000 colleges or 50 codes a call. */
export const COMPLETIONS_COLLEGES_MAX = 2000;
export const COMPLETIONS_CIPS_MAX = 50;

export type CompletionProgram = { awards: number | null; secondMajorAwards: number | null };
export type SchoolCompletions = { dataYear: number | null; totalAwards: number | null; programs: Map<string, CompletionProgram> };

const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const codeOf = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown");
const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export async function readCompletions(db: Db, log: Log, collegeIds: readonly string[], cips: readonly string[]): Promise<Map<string, SchoolCompletions>> {
  const out = new Map<string, SchoolCompletions>();
  const ids = [...new Set(collegeIds)];
  const codes = [...new Set(cips.map(normalizeCip6).filter((c): c is string => c !== null))].slice(0, COMPLETIONS_CIPS_MAX);
  if (!ids.length) return out;
  const parts = await Promise.all(
    chunks(ids, COMPLETIONS_COLLEGES_MAX).map(async (part) => {
      try {
        const { data, error } = await db.rpc("list_v2_completions", { p_college_ids: part, p_cips: codes });
        if (error) {
          log.warn({ part: "list_v2_completions", code: codeOf(error) }, "List builder v2: a read failed; that part is unknown");
          return [];
        }
        return Array.isArray(data) ? (data as Row[]) : [];
      } catch (err) {
        log.warn({ part: "list_v2_completions", code: codeOf(err) }, "List builder v2: a read failed; that part is unknown");
        return [];
      }
    })
  );
  for (const rows of parts) {
    for (const r of rows) {
      const programs = new Map<string, CompletionProgram>();
      for (const p of (Array.isArray(r.programs) ? r.programs : []) as Row[]) {
        programs.set(String(p.cip), { awards: num(p.awards), secondMajorAwards: num(p.second_major_awards) });
      }
      out.set(String(r.college_id), { dataYear: num(r.data_year), totalAwards: num(r.total_awards), programs });
    }
  }
  return out;
}
