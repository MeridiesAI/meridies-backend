/**
 * The firm's shared roster (migration 20270102020000): with the switch on, a firm's Consultants can open each other's
 * active students, view only. The database decides who may and what is in the answer (`shared_roster()`,
 * `shared_student()`); this file words it. No row rule was widened, so a colleague's student is still a 403 or 404 on
 * every other route, and nothing that lists "my students" can pick one up.
 */

import type { FastifyRequest } from "fastify";
import { HttpError } from "./errors.js";
import { listRead } from "./listReads.js";
import { isResultsNotApplied } from "./resultsAvailability.js";

type Row = Record<string, unknown>;

/** The shared students and their Consultants; null when it's off, not for this person, or can't be read. */
export async function loadSharedRoster(request: FastifyRequest): Promise<{ students: Row[]; consultants: Row[] } | null> {
  try {
    const r = await listRead<{ on: boolean; students?: Row[]; consultants?: Row[] }>(request.db, "shared_roster");
    return r?.on ? { students: r.students ?? [], consultants: r.consultants ?? [] } : null;
  } catch (error) {
    // An owner's list of names must not fail because this did.
    request.log.warn({ err: error }, "shared roster: could not be read");
    return null;
  }
}

/** 503 before the migration, which the app reads as "no such setting". */
export function sharedRosterUnavailable(error: { code?: string; message?: string }): HttpError | null {
  return isResultsNotApplied(error)
    ? new HttpError(503, "Shared roster isn't switched on yet", "shared_roster_unavailable")
    : null;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const rows = (v: unknown) => (Array.isArray(v) ? (v as Row[]) : []);

/** Field by field, so a column added to the function can't reach a colleague by accident. */
export function toSharedStudent(r: Row, viewerId: string) {
  const consultant = (r.consultant ?? {}) as Row;
  const a = (r.academics ?? {}) as Row;
  return {
    id: String(r.id),
    name: str(r.full_name) ?? "Unnamed student",
    gradYear: str(r.grad_year),
    highSchool: str(r.high_school),
    /** Theirs already (a transfer, say): the app opens the full page instead. */
    isMine: consultant.id === viewerId,
    consultant: { id: String(consultant.id), name: str(consultant.full_name) ?? "Unnamed Consultant", email: str(consultant.email) },
    intendedMajors: strings(r.intended_majors),
    academics: {
      gpaUnweighted: num(a.gpa_unweighted),
      gpaWeighted: num(a.gpa_weighted),
      gpaScale: str(a.gpa_scale),
      classRank: str(a.class_rank),
      satSuperscore: num(a.sat_superscore),
      actComposite: num(a.act_composite),
    },
    testScores: rows(r.test_scores).map((t) => ({ id: String(t.id), exam: str(t.exam) ?? "", score: str(t.score), takenOn: str(t.taken_on) })),
    courses: rows(r.courses).map((c) => ({
      id: String(c.id),
      name: str(c.name) ?? "",
      type: str(c.type),
      grade: str(c.grade),
      schoolYear: str(c.school_year),
    })),
    activities: rows(r.activities).map((x) => ({
      id: String(x.id),
      name: str(x.name) ?? "",
      position: str(x.position),
      organization: str(x.organization),
      gradeLevels: Array.isArray(x.grade_levels) ? x.grade_levels.map(String) : [],
      hoursPerWeek: num(x.hours_per_week),
      weeksPerYear: num(x.weeks_per_year),
      description: str(x.description),
    })),
    awards: rows(r.awards).map((w) => ({ id: String(w.id), name: str(w.name) ?? "", level: str(w.level), year: str(w.year) })),
    colleges: rows(r.colleges).map((k) => ({
      id: String(k.id),
      name: str(k.name) ?? "",
      round: str(k.round),
      status: str(k.status) ?? "not-started",
      deadline: str(k.deadline),
    })),
    essays: rows(r.essays).map((e) => ({
      id: String(e.id),
      title: str(e.title) ?? "",
      school: str(e.school),
      status: str(e.status) ?? "not-started",
      wordCount: num(e.word_count),
      wordLimit: num(e.word_limit),
      dueDate: str(e.due_date),
    })),
    tasks: rows(r.tasks).map((t) => ({ id: String(t.id), title: str(t.title) ?? "", status: str(t.status) ?? "not-started", dueDate: str(t.due_date) })),
  };
}

export type SharedStudent = ReturnType<typeof toSharedStudent>;
