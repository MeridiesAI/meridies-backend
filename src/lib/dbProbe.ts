/**
 * Is the database answering? One HEAD request against a small catalog table (no rows cross the wire), with a short
 * deadline, cached for a few seconds and shared by everyone asking at once. /health and the cron gate
 * (lib/cronGuard.ts) both ask here, so a hammered /health or ten crons firing together are one probe, not a load test.
 *
 * Any error, including the timeout, reads as unreachable. The error itself is logged server-side and never returned,
 * since it can carry the project URL.
 */

import { anonClient, serviceClient } from "./supabase.js";

export const PROBE_TIMEOUT_MS = 2000;
/** Reuse a result briefly. */
export const PROBE_CACHE_MS = 5000;

type ProbeLog = { warn: (o: object | string, m?: string) => void };

let cached: { at: number; ok: boolean } | null = null;
let inFlight: Promise<boolean> | null = null;

async function probeDatabase(log: ProbeLog): Promise<boolean> {
  const db = serviceClient() ?? anonClient();
  try {
    const { error } = await db
      .from("colleges")
      .select("id", { head: true })
      .limit(1)
      .abortSignal(AbortSignal.timeout(PROBE_TIMEOUT_MS));
    if (error) {
      log.warn({ code: error.code }, "database probe failed");
      return false;
    }
    return true;
  } catch {
    log.warn({}, "database probe failed or timed out");
    return false;
  }
}

export async function databaseReachable(log: ProbeLog): Promise<boolean> {
  if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return cached.ok;
  if (!inFlight) {
    inFlight = probeDatabase(log)
      .then((ok) => {
        cached = { at: Date.now(), ok };
        return ok;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** Tests only: forget the cached answer. */
export function resetDatabaseProbe(): void {
  cached = null;
  inFlight = null;
}
