/**
 * One student's data in one trip to the database.
 *
 * A student route used to ask "may the caller see this student?", wait, and only then read, table by table: two to
 * five waves of round trips. PostgREST can answer both in one GET: the student's `profiles` row with the tables that
 * hang off it embedded. The query runs on the caller's own client, so RLS filters the row and every embedded table
 * exactly as it filters the separate reads.
 *
 * The rule that keeps access as it was: a one-trip answer is used only when its own `profiles` row settles the view
 * check (the student themselves, or their primary counselor: guards.ts settlesViewAccess). In every other case, a
 * collaborator, a stranger, a row RLS hid or a query that failed, the answer is thrown away and `null` comes back:
 * the route then runs its separate path, check first, which decides and words the refusal as it always did.
 *
 * A failure is also how a database without a newer table or column shows up. The separate reads degrade one by one
 * there, so the one-trip read steps aside, and isn't tried again for MISSING_TTL_MS.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { FastifyRequest } from "fastify";
import { settlesViewAccess } from "./guards.js";
import { serializeErr } from "./requestLog.js";

type Row = Record<string, unknown>;
type Log = { warn: (obj: unknown, msg?: string) => void };

/** How long a one-trip read the database can't answer is skipped before it is tried again. */
export const MISSING_TTL_MS = 60_000;
/** A table, column or relationship PostgREST or Postgres doesn't know (PGRST201: more than one relationship fits). */
const MISSING = new Set(["PGRST200", "PGRST201", "PGRST204", "PGRST205", "42P01", "42703"]);
const missingUntil = new Map<string, number>();
/**
 * How long the one-trip read may take. It is a shortcut with a fallback behind it, so it neither retries nor waits out
 * the client's own deadline: with the database down, the separate reads then do both once, not a second time.
 */
export const ONE_TRIP_MS = 8_000;

/** For tests. */
export function resetStudentReads(): void {
  missingUntil.clear();
}

/**
 * An embedded table of the student's rows: `alias:table!<its student_id key>(columns)`. The key is named because
 * most of these tables reference `profiles` more than once (who added the row, who it is about).
 */
export const ofStudent = (alias: string, table: string, columns = "*"): string =>
  `${alias}:${table}!${table}_student_id_fkey(${columns})`;

/** An embedded list, or [] when it holds nothing. */
export const many = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : v && typeof v === "object" ? [v as Row] : []);
/** An embedded single row (PostgREST gives an object for a one-to-one table, a list otherwise), or null. */
export const one = (v: unknown): Row | null => many(v)[0] ?? null;

/** The query being built. Its type can't be inferred from a select put together at run time. */
export type StudentQuery = ReturnType<ReturnType<SupabaseClient["from"]>["select"]>;

export type StudentRead = {
  /** Names the read in the log and in the "not there yet" memory. */
  name: string;
  /** Columns and embedded tables. `id` and `counselor_id` are always read as well, for the access check. */
  select: string;
  /** Filters, orders and limits on the embedded tables, by alias. */
  shape?: (q: StudentQuery) => StudentQuery;
};

/** The student's row with what `read` embeds, as the caller may see it; null when there is none or it failed. */
export async function readStudent(db: SupabaseClient, studentId: string, read: StudentRead, log?: Log): Promise<Row | null> {
  if ((missingUntil.get(read.name) ?? 0) > Date.now()) return null;
  const columns = read.select.startsWith("*") ? read.select : `id, counselor_id, ${read.select}`;
  try {
    const base = db.from("profiles").select(columns).eq("id", studentId) as unknown as StudentQuery;
    const query = (read.shape ? read.shape(base) : base).retry(false).abortSignal(AbortSignal.timeout(ONE_TRIP_MS));
    const { data, error } = await query.maybeSingle();
    if (error) {
      if (MISSING.has(error.code)) missingUntil.set(read.name, Date.now() + MISSING_TTL_MS);
      log?.warn({ code: error.code, read: read.name }, "one-trip student read failed: using the separate reads");
      return null;
    }
    return (data as Row | null) ?? null;
  } catch (err) {
    log?.warn({ err: serializeErr(err), read: read.name }, "one-trip student read failed: using the separate reads");
    return null;
  }
}

/**
 * `readStudent` for a route: the row only when it also shows the caller may view this student. Null means "use the
 * separate path", never "refused". `studentId` null (guards.ts studentInQuestion) reads nothing.
 */
export async function readViewableStudent(
  request: FastifyRequest,
  studentId: string | null,
  read: StudentRead
): Promise<Row | null> {
  if (!studentId) return null;
  const row = await readStudent(request.db, studentId, read, request.log);
  return settlesViewAccess(request, studentId, row) ? row : null;
}
