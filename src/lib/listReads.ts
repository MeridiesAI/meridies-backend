/**
 * The one-trip list reads (migrations 20261223300001 to 20261223300003): SECURITY INVOKER SQL functions that answer a
 * page's rows together instead of in a chain of requests. The caller's own client runs them, so RLS decides every
 * row, and a function's JSON is one row to PostgREST, so its `max_rows` (1,000) can't cut a list short.
 *
 * The code may deploy before the migrations: `listRead` answers undefined while the function isn't there and the
 * route reads the way it did before. A missing function is remembered for 30 seconds, so the old path isn't slowed
 * by a failed call each time and applying the migration is noticed without a restart.
 */

import { fromPostgrest, type HttpError } from "./errors.js";
import { isResultsNotApplied } from "./resultsAvailability.js";

type PgError = { code?: string; message?: string };
/** As much of a Supabase client as this needs (tests pass a small fake). */
export type RpcClient = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: PgError | null }> };

export const MISSING_RECHECK_MS = 30_000;
const missingAt = new Map<string, number>();

/**
 * What `fn` answers, or undefined while the database doesn't have it. Any other database error is thrown, as
 * `toError` words it (`fromPostgrest` unless the route has its own, such as `crmError`).
 */
export async function listRead<T>(
  db: RpcClient,
  fn: string,
  args: Record<string, unknown> = {},
  toError: (error: PgError) => HttpError = fromPostgrest
): Promise<T | undefined> {
  if (Date.now() - (missingAt.get(fn) ?? 0) < MISSING_RECHECK_MS) return undefined;
  const { data, error } = await db.rpc(fn, args);
  if (!error) return data as T;
  if (!isResultsNotApplied(error)) throw toError(error);
  missingAt.set(fn, Date.now());
  return undefined;
}

/**
 * Runs a read beside the check that decides whether the caller may have it, instead of after it. The check still
 * comes first: when it refuses, its error is the answer and what was read goes nowhere. Only for a read on the
 * caller's own client, where RLS holds the rows to the same rule.
 */
export async function guardedRead<R>(check: Promise<unknown>, read: PromiseLike<R>): Promise<R> {
  const reading = Promise.resolve(read);
  reading.catch(() => undefined); // its own failure is thrown below, once the check has passed
  await check;
  return reading;
}

/** Tests only: forget what was learned about the schema. */
export function resetListReadsForTests(): void {
  missingAt.clear();
}
