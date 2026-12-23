/**
 * A faster read that the database may not support yet.
 *
 * The code can deploy before its migration, and a read that does many tables' work in one statement can run into the
 * role's statement timeout (8 s) where many short ones would not. Either way the caller has an older way to the same
 * rows, so this answers null and the caller takes it. Any other failure is thrown, as a plain read's would be.
 */

import { fromPostgrest } from "./errors.js";

/** PostgREST's and Postgres's "that relation, column or function isn't here". */
const NOT_HERE = new Set(["PGRST200", "PGRST202", "PGRST204", "PGRST205", "42P01", "42703", "42883"]);
/** The statement timeout. */
const TIMED_OUT = "57014";
const MISSING_TTL_MS = 60_000;
const missingUntil = new Map<string, number>();

type Answer = { data: unknown; error: { code?: string; message?: string } | null };

/**
 * What `read` answers, or null when it can't be done here. "Not here" is remembered under `name` for a minute, so
 * the older way isn't slowed by asking each time and the migration still takes effect without a deploy. Running out
 * of time is not remembered.
 */
export async function ifAvailable<T>(name: string, read: () => PromiseLike<Answer>, now: number = Date.now()): Promise<T | null> {
  if (now < (missingUntil.get(name) ?? 0)) return null;
  const { data, error } = await read();
  if (!error) return data as T;
  const code = error.code ?? "";
  if (code === TIMED_OUT) return null;
  if (!NOT_HERE.has(code)) throw fromPostgrest(error);
  missingUntil.set(name, now + MISSING_TTL_MS);
  return null;
}

/** For tests: forget what was missing. */
export function resetAvailability(): void {
  missingUntil.clear();
}
