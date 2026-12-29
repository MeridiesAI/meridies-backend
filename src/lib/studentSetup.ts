/**
 * What is left to set up for a student the counselor confirmed from New
 * student (20261015000001). Two lists, one per side: the counselor's become
 * derived rows in My Work Queue, the student's a "Getting started" group in
 * their To-Do.
 *
 * Nothing here is stored. Each step is a question about the record ("is
 * there a GPA?"), asked on every read, so a step clears itself whoever fills
 * the data: the counselor, the student, AxIS, or a practice import.
 */

import type { FastifyRequest } from "fastify";
import { fromPostgrest } from "./errors.js";
import { many, ofStudent, one, readStudent, type StudentRead } from "./studentReads.js";

export type SetupLink =
  | "overview"
  | "college-list"
  | "application"
  | "calendar"
  | "profile-updates"
  | "profile-questions";

export type SetupStep = { key: string; title: string; link: SetupLink };

export const COUNSELOR_STEPS: SetupStep[] = [
  { key: "academics", title: "Fill in GPA & test scores", link: "overview" },
  { key: "polygon", title: "Set the strength profile", link: "overview" },
  { key: "recommend", title: "Recommend colleges", link: "college-list" },
  { key: "activities", title: "Review activities & honors", link: "application" },
  { key: "guardian", title: "Add a parent or guardian", link: "overview" },
  { key: "meeting", title: "Book a first meeting", link: "calendar" },
  // Only open for a student who skipped the wizard's Profile step and hasn't answered the core questions.
  { key: "profile", title: "Ask the student to finish their profile questions", link: "overview" },
];

export const STUDENT_STEPS: SetupStep[] = [
  // Only open for a student who pressed "Skip for now" on the wizard's Profile step.
  { key: "profile", title: "Fill out your profile", link: "profile-questions" },
  { key: "activities", title: "Add your activities & honors", link: "profile-updates" },
  { key: "colleges", title: "Add colleges you're interested in", link: "college-list" },
  { key: "guardian", title: "Add a parent or guardian", link: "overview" },
  { key: "details", title: "Finish your details: high school, intended majors", link: "overview" },
];

/** What is on file for one student, as the steps ask it. */
export type SetupFacts = {
  academics: boolean;
  polygon: boolean;
  recommend: boolean;
  activities: boolean;
  guardian: boolean;
  meeting: boolean;
  colleges: boolean;
  details: boolean;
  /** True when there is nothing to do: answered, or never skipped. */
  profile: boolean;
};

/** Whether `profile.intakeAnswers` holds any answer. */
export function hasAnswers(answers: unknown): boolean {
  return typeof answers === "object" && answers !== null && Object.keys(answers).length > 0;
}

/**
 * The questionnaire's core questions: what a counselor needs to start (GPA, rigor, tests, how many
 * activities, the major, a first look at the list, aid, early plans). Ids are `lib/aggregator.ts`'s in
 * meridies-app; keep the two lists the same. The GPA band and the major's names branch off these
 * (gpaType, majorCertainty), so they are not listed.
 */
export const PROFILE_CORE_KEYS = [
  "gpaType",
  "rigorCount",
  "testStatus",
  "activityCount",
  "majorCertainty",
  "dreamSchools",
  "aidNeed",
  "earlyPlans",
] as const;

/** How many core answers close "Fill out your profile". Two core questions are optional, so 5 of 8 is "done". */
export const PROFILE_CORE_MIN = 5;

function isAnswered(v: unknown): boolean {
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  return v !== null && v !== undefined;
}

/** Whether enough of the core questions are answered. One stray answer is not a profile. */
export function coreAnswered(answers: unknown): boolean {
  if (typeof answers !== "object" || answers === null) return false;
  const a = answers as Record<string, unknown>;
  return PROFILE_CORE_KEYS.filter((k) => isAnswered(a[k])).length >= PROFILE_CORE_MIN;
}

/** The steps still open, in order. Pure, so it is tested without a database. */
export function openSteps(steps: SetupStep[], facts: SetupFacts): SetupStep[] {
  return steps.filter((s) => !facts[s.key as keyof SetupFacts]);
}

/** Students this counselor confirmed from New student, by id with their name. */
export async function confirmedStudents(request: FastifyRequest): Promise<Map<string, string | null>> {
  const { data, error } = await request.db
    .from("invitations")
    .select("accepted_by, full_name")
    .eq("counselor_id", request.auth.userId)
    .eq("status", "accepted")
    .not("confirmed_at", "is", null)
    .not("accepted_by", "is", null)
    .limit(500);
  if (error) throw fromPostgrest(error);
  const out = new Map<string, string | null>();
  for (const r of data ?? []) out.set(String(r.accepted_by), (r.full_name as string | null) ?? null);
  return out;
}

/**
 * The facts for many students at once: one query per table, never per
 * student. Runs on the caller's client, so RLS limits it to what they may see.
 */
export async function setupFacts(request: FastifyRequest, studentIds: string[]): Promise<Map<string, SetupFacts>> {
  const out = new Map<string, SetupFacts>();
  if (studentIds.length === 0) return out;
  const ids = [...new Set(studentIds)];

  const has = async (table: string, extra?: (q: ReturnType<typeof base>) => ReturnType<typeof base>) => {
    let q = base(table);
    if (extra) q = extra(q);
    const { data, error } = await q;
    if (error) throw fromPostgrest(error);
    return new Set((data ?? []).map((r) => String((r as Record<string, unknown>).student_id)));
  };
  function base(table: string) {
    return request.db.from(table).select("student_id").in("student_id", ids).limit(5000);
  }

  const [academics, scores, polygon, recommend, activities, awards, guardians, meetings, colleges, personal, profiles] =
    await Promise.all([
      has("student_academics", (q) => q.or("gpa_weighted.not.is.null,gpa_unweighted.not.is.null")),
      has("test_scores"),
      has("polygon_axis_history", (q) => q.eq("is_manual", true)),
      has("student_college_recommendations"),
      has("activities"),
      has("awards"),
      has("guardians"),
      has("meetings"),
      has("student_colleges"),
      has("student_personal_details", (q) => q.neq("intended_majors", "{}")),
      request.db
        .from("profiles")
        .select("id, high_school, skipped:profile->profileSkipped, answers:profile->intakeAnswers")
        .in("id", ids),
    ]);
  if (profiles.error) throw fromPostgrest(profiles.error);
  const school = new Set(
    (profiles.data ?? []).filter((p) => String(p.high_school ?? "").trim()).map((p) => String(p.id))
  );

  const skippedProfile = new Set(
    (profiles.data ?? [])
      .filter((p) => (p as Record<string, unknown>).skipped === true && !coreAnswered((p as Record<string, unknown>).answers))
      .map((p) => String(p.id))
  );

  for (const id of ids) {
    out.set(id, {
      academics: academics.has(id) || scores.has(id),
      polygon: polygon.has(id),
      recommend: recommend.has(id),
      activities: activities.has(id) || awards.has(id),
      guardian: guardians.has(id),
      meeting: meetings.has(id),
      colleges: colleges.has(id),
      details: school.has(id) && personal.has(id),
      profile: !skippedProfile.has(id),
    });
  }
  return out;
}

/** One student's facts in one trip (lib/studentReads.ts): one row per table is enough to know there is any. */
const SETUP_READ: StudentRead = {
  name: "me-setup",
  select: [
    "high_school, skipped:profile->profileSkipped, answers:profile->intakeAnswers",
    ofStudent("academics", "student_academics", "gpa_weighted, gpa_unweighted"),
    ofStudent("personal", "student_personal_details", "intended_majors"),
    ofStudent("scores", "test_scores", "id"),
    ofStudent("polygon", "polygon_axis_history", "id"),
    ofStudent("recommend", "student_college_recommendations", "id"),
    ofStudent("activities", "activities", "id"),
    ofStudent("awards", "awards", "id"),
    ofStudent("guardians", "guardians", "id"),
    ofStudent("meetings", "meetings", "id"),
    ofStudent("colleges", "student_colleges", "id"),
  ].join(", "),
  shape: (q) =>
    ["scores", "polygon", "recommend", "activities", "awards", "guardians", "meetings", "colleges"].reduce(
      (out, table) => out.limit(1, { referencedTable: table }),
      q.eq("polygon.is_manual", true)
    ),
};

export function setupFactsFromRow(row: Record<string, unknown>): SetupFacts {
  const any = (table: string) => many(row[table]).length > 0;
  const academics = one(row.academics);
  const majors = one(row.personal)?.intended_majors;
  return {
    academics: academics?.gpa_weighted != null || academics?.gpa_unweighted != null || any("scores"),
    polygon: any("polygon"),
    recommend: any("recommend"),
    activities: any("activities") || any("awards"),
    guardian: any("guardians"),
    meeting: any("meetings"),
    colleges: any("colleges"),
    details: String(row.high_school ?? "").trim() !== "" && Array.isArray(majors) && majors.length > 0,
    profile: !(row.skipped === true && !coreAnswered(row.answers)),
  };
}

/** The signed-in student's own facts. */
export async function mySetupFacts(request: FastifyRequest): Promise<SetupFacts | undefined> {
  const me = request.auth.userId;
  const row = await readStudent(request.db, me, SETUP_READ, request.log);
  return row ? setupFactsFromRow(row) : (await setupFacts(request, [me])).get(me);
}
