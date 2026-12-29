/**
 * Reach / Target / Safety is served by the API only (20261229850001; spec decision table "Labels switch, database").
 *
 * A student whose counselor keeps labels hidden (lib/listV2Labels.ts studentHidesFit) gets `fit` null from every API
 * answer, but could read the stored tag straight from PostgREST with their own login: the list tables are theirs under
 * RLS. Postgres can't hide one column for some rows, and a counselor and a student are the same database role
 * (`authenticated`), so the migration takes the band columns away from every client: `authenticated` keeps SELECT on
 * every other column (a column grant) and no client can read `fit` at all. Writes are unchanged (a counselor still
 * sets fit through the API on their own client; the trigger still refuses a student).
 *
 *   HIDDEN_COLUMNS[table]    the columns no client can read (the band, and the odds on student_college_fit)
 *   CLIENT_COLUMNS[table]    every other column, comma-joined: what a caller-client read selects instead of `*`
 *                            (`*` is refused outright once one column isn't granted: 42501 for everyone)
 *   attachHidden(...)        the API puts the hidden columns back on rows the caller's own RLS read just returned,
 *                            read with the service role BY THOSE ROW IDS ONLY (so it never shows a row RLS hid), or
 *                            null when `hide` (the student's labels are hidden) or on any error (fail closed)
 *   hiddenFiller(...)        the same with the one labels decision taken once per request
 *
 * A new column on one of these tables needs its own `grant select (col) ... to authenticated` in the migration that
 * adds it, and a place here (test/unit/fit-columns.test.ts and test/integration/list-fit-db.test.mjs check both).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { studentHidesFit } from "./listV2Labels.js";

type Row = Record<string, unknown>;
type Log = { warn(obj: unknown, msg?: string): void };

export const FIT_TABLES = ["student_colleges", "student_college_recommendations", "college_list_items", "student_college_fit"] as const;
export type FitTable = (typeof FIT_TABLES)[number];

export const HIDDEN_COLUMNS: Record<FitTable, readonly string[]> = {
  student_colleges: ["fit"],
  student_college_recommendations: ["fit"],
  college_list_items: ["fit"],
  // The odds say the band as plainly as the band does.
  student_college_fit: ["fit", "admit_probability", "admit_prob_school", "admit_prob_region"],
};

/**
 * Every column a client may still read, in table order. Keep in step with the migration's column grants. Literal
 * strings on purpose: supabase-js types a select from its literal text, and a plain `string` types as an error.
 */
export const CLIENT_COLUMNS = {
  student_colleges:
    "id, student_id, college_id, name, initials, brand_color, round, status, binding, deadline, notes, added_by, sort_order, created_at, updated_at, custom_deadline, intended_major, recs_required, recs_in_hand, testing, application_fee_cents, decision_date",
  student_college_recommendations:
    "id, student_id, college_id, name, suggested_by, why, status, recommended_by, ai_run_id, created_at, updated_at",
  college_list_items: "id, variant_id, student_id, college_id, name, round, note, sort_order",
  student_college_fit:
    "id, student_id, college_id, student_college_id, combined_program_id, sample_size, why_fit, factors, citations, ai_run_id, computed_at",
} as const satisfies Record<FitTable, string>;

export const CLIENT_COLUMN_LIST: Record<FitTable, readonly string[]> = Object.fromEntries(
  FIT_TABLES.map((t) => [t, CLIENT_COLUMNS[t].split(", ")])
) as unknown as Record<FitTable, readonly string[]>;

export const isFitTable = (t: string): t is FitTable => (FIT_TABLES as readonly string[]).includes(t);

/** Ids per service read: keeps the request URL far under what PostgREST or the gateway refuse. */
const ID_BATCH = 150;

const codeOf = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown");

function blanked<T extends Row>(table: FitTable, rows: T[]): T[] {
  const cols = HIDDEN_COLUMNS[table];
  return rows.map((r) => ({ ...r, ...Object.fromEntries(cols.map((c) => [c, null])) }));
}

/**
 * The hidden columns put back on `rows` (each must carry its `id`). Call it only with rows the caller's own client
 * (RLS) returned. `hide`: the caller may not see the band, so every hidden column is null and nothing is read.
 * Never throws: a failed read leaves the columns null (logged by code).
 */
export async function attachHidden<T extends Row>(
  svc: Pick<SupabaseClient, "from"> | null,
  table: FitTable,
  rows: T[],
  log: Log,
  hide = false
): Promise<T[]> {
  if (rows.length === 0) return rows;
  if (hide || !svc) return blanked(table, rows);
  const ids = [...new Set(rows.map((r) => r.id).filter((v): v is string => typeof v === "string"))];
  const cols = HIDDEN_COLUMNS[table];
  const found = new Map<string, Row>();
  try {
    for (let i = 0; i < ids.length; i += ID_BATCH) {
      const { data, error } = await svc
        .from(table)
        .select(["id", ...cols].join(", "))
        .in("id", ids.slice(i, i + ID_BATCH));
      if (error) throw error;
      for (const r of (data ?? []) as unknown as Row[]) found.set(String(r.id), r);
    }
  } catch (err) {
    log.warn({ code: codeOf(err), table }, "The list's Reach / Target / Safety tags couldn't be read; shown without them");
    return blanked(table, rows);
  }
  return rows.map((r) => {
    const hit = found.get(String(r.id));
    return { ...r, ...Object.fromEntries(cols.map((c) => [c, hit ? (hit[c] ?? null) : null])) };
  });
}

export type HiddenFiller = (<T extends Row>(table: FitTable, rows: T[]) => Promise<T[]>) & {
  /** The band is hidden from this caller: a DTO that fills a missing fit with a default must say null instead. */
  hidden?: boolean;
};

/**
 * attachHidden with the labels decision taken once: a student whose v2 counselor keeps labels hidden gets nulls, and
 * everyone else (counselors, v1 students, v2 students allowed labels) the stored values. `studentId` is the student
 * whose rows these are; for a student caller it is themselves.
 */
export async function hiddenFiller(
  svc: Pick<SupabaseClient, "from"> | null,
  role: string | null | undefined,
  studentId: string,
  log: Log
): Promise<HiddenFiller> {
  const hide = await studentHidesFit(svc, role, studentId, log);
  const fill: HiddenFiller = (table, rows) => attachHidden(svc, table, rows, log, hide);
  fill.hidden = hide;
  return fill;
}
