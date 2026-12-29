/**
 * List builder v2: may a counselor's students see the reach / target / likely labels? (spec decision table: "Each
 * counselor decides", Elvin 2026-12-22; default hidden.) Counselors always see them.
 *
 *   profiles.list_labels_for_students (20261229700002), the counselor's own row; default false.
 *   studentsSeeLabels(svc, studentId)   read from the student's primary counselor (service role, after the route's own
 *                                       access check); false on any error or a missing column (fail closed: hidden)
 *   hideLabels(tiers)                   the student-facing shape: ONE list, ordered by match score (then name), no
 *                                       band, no `fit`, no `oddsLabel`, so neither the grouping nor the order tells
 *                                       the band
 *
 * Enforced on v2 answers only (v1 users see no change).
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
type Log = { warn(obj: unknown, msg?: string): void };

export const LABELS_COLUMN = "list_labels_for_students";

const codeOf = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown");

export async function studentsSeeLabels(svc: Pick<SupabaseClient, "from"> | null, studentId: string, log: Log): Promise<boolean> {
  if (!svc) return false;
  try {
    const s = await svc.from("profiles").select("counselor_id").eq("id", studentId).maybeSingle();
    if (s.error) throw s.error;
    const counselorId = (s.data as Row | null)?.counselor_id;
    if (typeof counselorId !== "string") return false;
    const c = await svc.from("profiles").select(LABELS_COLUMN).eq("id", counselorId).maybeSingle();
    if (c.error) throw c.error;
    return (c.data as Row | null)?.[LABELS_COLUMN] === true;
  } catch (err) {
    log.warn({ code: codeOf(err) }, "List builder v2: the students-see-labels switch couldn't be read; labels hidden");
    return false;
  }
}

type Tier<S> = { fit: string; heading: string; total: number; schools: S[] };
type School = { name: string; matchScore?: number | null; fit?: unknown; oddsLabel?: unknown };

/** One unlabelled list for a student: every shown school, best match first (no score: after, by name). */
export function hideLabels<S extends School>(tiers: readonly Tier<S>[]): { fit: null; heading: string; total: number; schools: Omit<S, "fit" | "oddsLabel">[] }[] {
  const all = tiers.flatMap((t) => t.schools);
  const sorted = [...all].sort((a, b) => {
    const x = typeof a.matchScore === "number" ? a.matchScore : -1;
    const y = typeof b.matchScore === "number" ? b.matchScore : -1;
    return y - x || a.name.localeCompare(b.name);
  });
  const schools = sorted.map((s) => {
    const { fit: _fit, oddsLabel: _odds, ...rest } = s;
    return rest;
  });
  return [{ fit: null, heading: "Your list", total: schools.length, schools }];
}
