/**
 * The counselor's roster rows (`GET /students`): each student with their next open deadline and the counselor's own
 * read on them, because the sidebar and the cards draw both.
 *
 * One database call (`counselor_roster`, 20261223100001), or the three table reads before that migration.
 */

import type { FastifyRequest } from "fastify";
import { fromPostgrest } from "./errors.js";
import { oneCallRead, readByStudent, readPages, readSlots } from "./oneCallRead.js";

type Row = Record<string, unknown>;

export type RosterRow = Row & { id: string; next_deadline: Row | null; status_override: Row | null };

// Named columns, not `*`: only what the roster card needs. The profile blob
// stays because the app draws from its keys here (the strength shape,
// AxIS's panel, search); it is bounded on every write
// (lib/profileSize.ts, and 20261024000081 in the database), like every
// other text column below. `counselor_roster` returns the same ones.
const ROSTER_COLUMNS =
  "id, full_name, email, role, onboarding_step, onboarding_complete, counselor_id, avatar_url, timezone, title, headline, hometown, high_school, grad_year, profile, counselor_approved_at, archived_at, last_active_at" as const;

/** The caller's students by name: the active ones, or the archived ones. */
export async function loadRoster(request: FastifyRequest, archived: boolean): Promise<RosterRow[]> {
  return (
    (await oneCallRead<RosterRow[]>(request, "counselor_roster", { p_archived: archived })) ??
    (await rosterFromTables(request, archived))
  );
}

/** The same rows read table by table: ids in slices, every page, so a large roster is never cut short. */
export async function rosterFromTables(request: FastifyRequest, archived: boolean): Promise<RosterRow[]> {
  const db = request.db;
  const slot = readSlots();
  const roster = await readPages((from, to) => {
    const query = db.from("profiles").select(ROSTER_COLUMNS).eq("counselor_id", request.auth.userId);
    return (archived ? query.not("archived_at", "is", null) : query.is("archived_at", null))
      .order("full_name")
      .order("id")
      .range(from, to);
  }, slot);
  if (roster.error) throw fromPostgrest(roster.error);
  const ids = roster.data.map((r) => String(r.id));
  if (ids.length === 0) return [];

  // A failed read here leaves the card without its deadline or status; it never fails the roster.
  const [deadlines, overrides] = await Promise.all([
    readByStudent(
      db,
      ids,
      { table: "deadlines", columns: "*", orderBy: ["due_date", "id"], filter: (q) => q.eq("done", false) },
      slot
    ),
    readByStudent(db, ids, { table: "student_status_overrides", columns: "*", orderBy: ["student_id"] }, slot),
  ]);
  const next = new Map<string, Row>();
  for (const d of deadlines.data) {
    const id = String(d.student_id);
    if (!next.has(id)) next.set(id, d);
  }
  const status = new Map(overrides.data.map((o) => [String(o.student_id), o]));
  return roster.data.map((r) => {
    const id = String(r.id);
    return { ...r, id, next_deadline: next.get(id) ?? null, status_override: status.get(id) ?? null };
  });
}
