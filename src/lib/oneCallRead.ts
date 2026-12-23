/**
 * Reading a page's rows in one database call.
 *
 * Some routes have a SQL function that returns every raw row they need as one JSON value (20261223100001: the
 * Overview's reads). `oneCallRead` asks for it on the caller's own client, so row level security decides what comes
 * back exactly as it does for a table read. It answers null whenever the function can't be used, and the route then
 * reads the tables as it did before: the function is only ever a faster way to the same rows, so a missing migration,
 * a slow call or a broken function costs time, never the page.
 *
 * "There is no such function" (a deploy ahead of its migration) is remembered for a minute, so the fallback doesn't
 * pay for a refused call on every request and the function is picked up soon after it lands.
 *
 * `readByStudent` is the table read the fallbacks share: ids in slices short enough for a URL, each slice page by
 * page, so neither a large roster nor PostgREST's row cap can cut an answer short.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { chunk } from "./pastStudents.js";

type Row = Record<string, unknown>;
type PgError = { code?: string; message?: string };
type Caller = { db: SupabaseClient; log: { warn: (o: unknown, msg?: string) => void } };

/** PostgREST's and Postgres's "no such function". */
const NO_FUNCTION = new Set(["PGRST202", "42883"]);
export const NO_FUNCTION_TTL_MS = 60_000;
const missingUntil = new Map<string, number>();

/** The function's value, or null when it can't be used and the caller should read the tables. */
export async function oneCallRead<T>(
  { db, log }: Caller,
  fn: string,
  args: Record<string, unknown> = {},
  now: number = Date.now()
): Promise<T | null> {
  if (now < (missingUntil.get(fn) ?? 0)) return null;
  const { data, error } = await db.rpc(fn, args);
  if (!error) return (data ?? null) as T | null;
  if (NO_FUNCTION.has(error.code ?? "")) missingUntil.set(fn, now + NO_FUNCTION_TTL_MS);
  else log.warn({ code: error.code, fn }, "one-call read failed; reading the tables");
  return null;
}

/** For tests: forget which functions were missing. */
export function forgetMissingFunctions(): void {
  missingUntil.clear();
}

/** Students per `in` filter, so the URL stays short. */
export const ID_CHUNK = 100;
/** PostgREST's row cap (`max_rows`): a slice is read page by page under it. */
export const PAGE = 1000;
/** Requests one page's reads keep in flight together. */
const READS_IN_FLIGHT = 12;

export type ReadSlot = <T>(job: () => PromiseLike<T>) => Promise<T>;

/** At most `width` jobs at once; the rest wait their turn, first come first served. */
export function readSlots(width: number = READS_IN_FLIGHT): ReadSlot {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (job) => {
    if (running >= width) await new Promise<void>((go) => waiting.push(go));
    else running += 1;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      // The slot passes straight to the next job, so `running` never dips below what is in flight.
      if (next) next();
      else running -= 1;
    }
  };
}

/** What a paged query needs of supabase-js's filter builder, whatever its table. */
type PagedQuery = PromiseLike<{ data: unknown; error: PgError | null }>;

/** Every page of a query in a stable order; `page` builds it for one range. Stops at the first error. */
export async function readPages(
  page: (from: number, to: number) => PagedQuery,
  slot: ReadSlot = readSlots(),
  max = Infinity
): Promise<{ data: Row[]; error: PgError | null }> {
  const data: Row[] = [];
  for (let from = 0; from < max; from += PAGE) {
    const res = await slot(() => page(from, Math.min(from + PAGE, max) - 1));
    if (res.error) return { data: [], error: res.error };
    const rows = (res.data ?? []) as Row[];
    data.push(...rows);
    if (rows.length < PAGE) break;
  }
  return { data, error: null };
}

export type StudentRead = {
  table: string;
  columns: string;
  /** The column holding the student's id. */
  key?: string;
  /** Sort columns, ascending with blanks last. End on a unique one, so pages neither skip nor repeat a row. */
  orderBy?: string[];
  // supabase-js's builder type changes with every table and column list; the caller only chains filters on it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  filter?: (query: any) => any;
};

/** Every row of a table for these students. One student's rows always come back together and in order. */
export async function readByStudent(
  db: SupabaseClient,
  ids: string[],
  { table, columns, key = "student_id", orderBy = ["id"], filter = (q) => q }: StudentRead,
  slot: ReadSlot = readSlots()
): Promise<{ data: Row[]; error: PgError | null }> {
  const parts = await Promise.all(
    chunk(ids, ID_CHUNK).map((slice) =>
      readPages((from, to) => {
        let query = filter(db.from(table).select(columns).in(key, slice));
        for (const column of orderBy) query = query.order(column, { ascending: true, nullsFirst: false });
        return query.range(from, to) as PagedQuery;
      }, slot)
    )
  );
  const failed = parts.find((p) => p.error);
  return failed ? failed : { data: parts.flatMap((p) => p.data), error: null };
}
