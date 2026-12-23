/**
 * The Overview's student cards: the rows behind each one, and the card they make (`GET /overview/student-summaries`).
 *
 * The rows come from `overview_student_summaries` (20261223100001) in one call, or, before that migration, from the
 * tables. Both answer the same shape, `SummarySource`, and every rule about what a row means is in `toStudentSummary`,
 * so the two can't disagree.
 */

import type { FastifyRequest } from "fastify";
import { fromPostgrest } from "./errors.js";
import { oneCallRead, readByStudent, readPages, readSlots, type StudentRead } from "./oneCallRead.js";
import { isResultsNotApplied } from "./resultsAvailability.js";
import { toPolygonAxis } from "./serialize.js";

type Row = Record<string, unknown>;

/** One student's raw rows. A missing list is an empty one. */
export type SummarySource = {
  id: string;
  grad_year: string | null;
  academics: Row | null;
  /** Visible axes only, in order. */
  axes: Row[] | null;
  activities: number;
  awards: number;
  /** Each essay's status. */
  essays: string[] | null;
  colleges: { name: string; status: string }[] | null;
  /** Each recommendation-letter task's status. */
  recommendations: string[] | null;
  /** The next scheduled meeting. */
  meeting: Row | null;
  scholarships: Row[] | null;
  colleges_planned: number | null;
  letters: Row[] | null;
};

/** The roster's cap; the Overview draws every card. */
export const SUMMARY_ROSTER_MAX = 2000;
const AWARD_LIST_CAP = 25;

const num = (v: unknown): number | null =>
  v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);

/** The order `overview_student_summaries` writes each axis's values in: they come as arrays, half the size of objects. */
export const AXIS_COLUMNS = [
  "id",
  "key",
  "label",
  "description",
  "max_score",
  "auto_score",
  "manual_score",
  "ai_score",
  "score",
  "note",
  "source",
  "sort_order",
] as const;

type ByStudent<T> = Record<string, T> | null;

/** What `overview_student_summaries` answers: each table's rows by student. A student with none isn't in it. */
export type SummaryRows = {
  students: { id: string; grad_year: string | null }[];
  academics: ByStudent<Row>;
  axes: ByStudent<unknown[][]>;
  activities: ByStudent<number>;
  awards: ByStudent<number>;
  essays: ByStudent<string[]>;
  recommendations: ByStudent<string[]>;
  meetings: ByStudent<Row>;
  colleges: ByStudent<[name: string, status: string][]>;
  colleges_planned: ByStudent<number>;
  scholarships: ByStudent<Row[]>;
  letters: ByStudent<Row[]>;
};

/** Each student with their own rows. */
export function toSources(r: SummaryRows): SummarySource[] {
  return r.students.map(({ id, grad_year }) => ({
    id,
    grad_year,
    academics: r.academics?.[id] ?? null,
    axes: r.axes?.[id]?.map((values) => Object.fromEntries(AXIS_COLUMNS.map((column, i) => [column, values[i]]))) ?? null,
    activities: r.activities?.[id] ?? 0,
    awards: r.awards?.[id] ?? 0,
    essays: r.essays?.[id] ?? null,
    colleges: r.colleges?.[id]?.map(([name, status]) => ({ name, status })) ?? null,
    recommendations: r.recommendations?.[id] ?? null,
    meeting: r.meetings?.[id] ?? null,
    scholarships: r.scholarships?.[id] ?? null,
    colleges_planned: r.colleges_planned?.[id] ?? null,
    letters: r.letters?.[id] ?? null,
  }));
}

/** The caller's active students with everything their cards are made of. */
export async function loadSummarySources(request: FastifyRequest): Promise<SummarySource[]> {
  const rows = await oneCallRead<SummaryRows>(request, "overview_student_summaries");
  return rows ? toSources(rows) : sourcesFromTables(request);
}

/** The same rows read table by table: ids in slices, every page, so a large roster is neither refused nor cut short. */
export async function sourcesFromTables(request: FastifyRequest): Promise<SummarySource[]> {
  const db = request.db;
  const slot = readSlots();
  const roster = await readPages(
    (from, to) =>
      db
        .from("profiles")
        .select("id, grad_year")
        .eq("counselor_id", request.auth.userId)
        .eq("role", "student")
        .is("archived_at", null)
        .order("id")
        .range(from, to),
    slot,
    SUMMARY_ROSTER_MAX
  );
  if (roster.error) throw fromPostgrest(roster.error);
  const ids = roster.data.map((r) => String(r.id));
  if (ids.length === 0) return [];

  const rows = async (read: StudentRead): Promise<Row[]> => {
    const { data, error } = await readByStudent(db, ids, read, slot);
    if (error) throw fromPostgrest(error);
    return data;
  };
  const scholarshipColumns = "student_id, name, status, amount_cents, deadline";

  const [academics, axes, activities, awards, essays, colleges, meetings, recommendations, scholarships, planned, letters] =
    await Promise.all([
      rows({
        table: "student_academics",
        columns:
          "student_id, gpa_weighted, gpa_unweighted, gpa_scale, sat_superscore, act_composite, rigor_context, rigor_count, class_rank, class_rank_value",
        orderBy: ["student_id"],
      }),
      rows({ table: "student_polygon_axes", columns: "*", orderBy: ["sort_order", "id"], filter: (q) => q.eq("hidden", false) }),
      rows({ table: "activities", columns: "student_id" }),
      rows({ table: "awards", columns: "student_id" }),
      rows({ table: "essays", columns: "student_id, status", orderBy: ["sort_order", "id"] }),
      rows({ table: "student_colleges", columns: "student_id, name, status", orderBy: ["sort_order", "id"] }),
      rows({
        table: "meetings",
        columns: "id, student_id, title, starts_at, mode",
        orderBy: ["starts_at", "id"],
        filter: (q) => q.eq("status", "scheduled").gte("starts_at", new Date().toISOString()),
      }),
      rows({ table: "deliverables", columns: "student_id, status", filter: (q) => q.eq("kind", "recommendation") }),
      // Scholarship tracking and "applying to N" read columns 20261028000001 adds.
      (async () => {
        const wide = await readByStudent(
          db,
          ids,
          { table: "scholarship_matches", columns: `${scholarshipColumns}, awarded_cents`, orderBy: ["created_at", "id"] },
          slot
        );
        if (!wide.error) return wide.data;
        if (!isResultsNotApplied(wide.error)) throw fromPostgrest(wide.error);
        return rows({ table: "scholarship_matches", columns: scholarshipColumns, orderBy: ["created_at", "id"] });
      })(),
      (async () => {
        const read = await readByStudent(
          db,
          ids,
          { table: "student_personal_details", columns: "student_id, colleges_planned", orderBy: ["student_id"] },
          slot
        );
        if (read.error && !isResultsNotApplied(read.error)) throw fromPostgrest(read.error);
        return read.data;
      })(),
      // Detail only: a failed read leaves the dropdown without school rows, it never fails the page.
      (async () => {
        const read = await readByStudent(
          db,
          ids,
          {
            table: "award_letters",
            columns: "student_id, school_name, scholarships_cents, award_letter_items(label, category, amount_cents)",
            orderBy: ["created_at", "id"],
          },
          slot
        );
        if (read.error) request.log.warn({ code: read.error.code }, "overview: award letter scholarships unavailable");
        return read.data;
      })(),
    ]);

  const byStudent = (list: Row[]) => {
    const m = new Map<string, Row[]>();
    for (const r of list) {
      const id = String(r.student_id);
      const mine = m.get(id);
      if (mine) mine.push(r);
      else m.set(id, [r]);
    }
    return (id: string) => m.get(id) ?? [];
  };
  const of = {
    academics: byStudent(academics),
    axes: byStudent(axes),
    activities: byStudent(activities),
    awards: byStudent(awards),
    essays: byStudent(essays),
    colleges: byStudent(colleges),
    meetings: byStudent(meetings),
    recommendations: byStudent(recommendations),
    scholarships: byStudent(scholarships),
    planned: byStudent(planned),
    letters: byStudent(letters),
  };

  return roster.data.map((r) => {
    const id = String(r.id);
    return {
      id,
      grad_year: (r.grad_year as string | null) ?? null,
      academics: of.academics(id)[0] ?? null,
      axes: of.axes(id),
      activities: of.activities(id).length,
      awards: of.awards(id).length,
      essays: of.essays(id).map((e) => String(e.status)),
      colleges: of.colleges(id).map((c) => ({ name: String(c.name), status: String(c.status) })),
      recommendations: of.recommendations(id).map((t) => String(t.status)),
      meeting: of.meetings(id)[0] ?? null,
      scholarships: of.scholarships(id),
      colleges_planned: (of.planned(id)[0]?.colleges_planned as number | null | undefined) ?? null,
      letters: of.letters(id),
    };
  });
}

function resultsOf(colleges: { name: string; status: string }[]) {
  const out = {
    accepted: 0,
    waitlisted: 0,
    denied: 0,
    deferred: 0,
    withdrawn: 0,
    waiting: 0,
    enrolledName: null as string | null,
  };
  let inPlay = 0;
  for (const { name, status } of colleges) {
    // The final choice is an accepted school the student picked, so it counts as accepted too.
    if (status === "accepted" || status === "enrolled") out.accepted += 1;
    else if (status === "waitlisted") out.waitlisted += 1;
    else if (status === "denied") out.denied += 1;
    else if (status === "deferred") out.deferred += 1;
    else if (status === "withdrawn") out.withdrawn += 1;
    else if (status === "submitted") out.waiting += 1;
    if (status === "enrolled") out.enrolledName = name;
    if (status !== "not-started") inPlay += 1;
  }
  return { results: out, inPlay };
}

/**
 * The scholarship half of the card. `awards` is the Overview's per-student dropdown: awards won from the tracker (a
 * name and a total; the tracker stores neither a school nor a per-year figure) and scholarships on award letters (a
 * school and one academic year's amount). Kept apart and never added together, so nothing is counted twice.
 */
function scholarshipsOf(rows: Row[], letters: Row[], todayIso: string) {
  let wonCents = 0;
  let openCount = 0;
  let nextDeadline: string | null = null;
  const won: { name: string; cents: number }[] = [];
  for (const r of rows) {
    const status = String(r.status);
    if (status === "awarded") {
      const cents = num(r.awarded_cents) ?? num(r.amount_cents) ?? 0;
      wonCents += cents;
      if (cents > 0) won.push({ name: String(r.name ?? "Scholarship"), cents });
    }
    if (status === "saved" || status === "applying") {
      openCount += 1;
      const d = r.deadline ? String(r.deadline) : null;
      if (d && d >= todayIso && (nextDeadline === null || d < nextDeadline)) nextDeadline = d;
    }
  }

  // One row per award letter. The letter's own scholarships_cents is the figure the aid comparator and the
  // manual award-letter form use (that form saves a total and no line items), so it comes first; when it is
  // empty the scholarship line items are added up instead. A letter's name is its one scholarship line's
  // label, else "Scholarships".
  const bySchool: { school: string; name: string; perYearCents: number }[] = [];
  for (const r of letters) {
    const school = String(r.school_name ?? "").trim();
    if (!school) continue;
    const lines = ((r.award_letter_items ?? []) as Row[]).filter(
      (i) => i.category === "scholarship" && (num(i.amount_cents) ?? 0) > 0
    );
    const fromLines = lines.reduce((sum, i) => sum + (num(i.amount_cents) ?? 0), 0);
    const cents = (num(r.scholarships_cents) ?? 0) > 0 ? (num(r.scholarships_cents) as number) : fromLines;
    if (cents <= 0) continue;
    const name = lines.length === 1 && String(lines[0].label ?? "").trim() ? String(lines[0].label).trim() : "Scholarships";
    bySchool.push({ school, name, perYearCents: cents });
  }

  return {
    wonCents,
    openCount,
    nextDeadline,
    // Largest first for the tracker, by school then name for the letters.
    awards: {
      won: won.sort((a, b) => b.cents - a.cents).slice(0, AWARD_LIST_CAP),
      bySchool: bySchool
        .sort((a, b) => a.school.localeCompare(b.school, "en-US") || a.name.localeCompare(b.name, "en-US"))
        .slice(0, AWARD_LIST_CAP),
    },
  };
}

/** One card. `todayIso` is the day a scholarship deadline has to reach to count as next. */
export function toStudentSummary(s: SummarySource, todayIso: string) {
  const a = s.academics;
  const m = s.meeting;
  const colleges = s.colleges ?? [];
  const recommendations = s.recommendations ?? [];
  const { results, inPlay } = resultsOf(colleges);
  const planned = num(s.colleges_planned);
  return {
    studentId: s.id,
    gpaWeighted: num(a?.gpa_weighted),
    gpaUnweighted: num(a?.gpa_unweighted),
    gpaScale: (a?.gpa_scale as string | null) ?? null,
    sat: num(a?.sat_superscore),
    act: num(a?.act_composite),
    rigor: a?.rigor_context ? String(a.rigor_context) : null,
    apCount: num(a?.rigor_count),
    /** As recorded on the student's file; null when nothing is. */
    classRank: a?.class_rank_value ? String(a.class_rank_value) : a?.class_rank ? String(a.class_rank) : null,
    activityCount: s.activities,
    awardCount: s.awards,
    essayStatuses: s.essays ?? [],
    /** Recommendation-letter tasks assigned and how many are complete (the card's "Recs"). */
    recommendations: {
      planned: recommendations.length,
      done: recommendations.filter((status) => status === "complete").length,
    },
    applications: colleges.length,
    gradYear: s.grad_year ? String(s.grad_year) : null,
    /** What the student typed for "Applying to N"; null until they do. */
    collegesPlanned: planned,
    /** The number the Overview shows: what they typed, else the schools applied or being applied to. */
    applying: planned ?? inPlay,
    results,
    scholarships: scholarshipsOf(s.scholarships ?? [], s.letters ?? [], todayIso),
    polygon: (s.axes ?? []).map((axis) => toPolygonAxis(axis)),
    nextMeeting: m
      ? { id: String(m.id), title: String(m.title), startsAt: String(m.starts_at), mode: String(m.mode) }
      : null,
  };
}
