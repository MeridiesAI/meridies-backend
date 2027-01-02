/**
 * The student page (demo v8-v10): the info card's values, the stat polygon's
 * derived scores, and its freshman-to-now scrubber.
 *
 * Three rules carried over from elsewhere in this API:
 *  - the class rank is the school's or nothing (`lib/classRank.ts`): an
 *    entered rank is shown as typed, a derived one only where the school
 *    publishes bands that cover the GPA;
 *  - a polygon score is derived from what is on file, never from a default.
 *    No SAT and no ACT on file is "no testing score", not 45;
 *  - growth is what was recorded (`polygon_axis_history`), never modelled
 *    backwards from today's shape. A student with one term of history has one
 *    term of scrubber.
 */

import { isUnderMinAge, UNDER_AGE_MESSAGE } from "./age.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import { z } from "zod";
import { rankPercentile, type RankRead } from "./classRank.js";
import { badRequest, forbidden, fromPostgrest, notFound } from "./errors.js";
import { fourPointGpa, GPA_SCALE_CHOICES } from "./gpa.js";
import { assertGpaFitsScale } from "./gpaCheck.js";
import { resultsUnavailable } from "./resultsAvailability.js";
import { loadIntakeFills, questionnaireFields, type IntakeFill, type QuestionnaireField } from "./intakeFills.js";
import { toRankBand } from "./serialize.js";
import { many, ofStudent, one, readStudent, type StudentQuery, type StudentRead } from "./studentReads.js";

type Row = Record<string, unknown>;

export const MAX_AXES = 12;

const s = (v: unknown): string | null => (v == null || v === "" ? null : String(v));
const n = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

// ---------------------------------------------------------------------------
// Info card
// ---------------------------------------------------------------------------

export type Gender = "female" | "male" | "non-binary" | "undisclosed";
export type Citizenship = "us-citizen" | "permanent-resident" | "international";
export type MaritalStatus = "single" | "married";

export type StudentInfo = {
  studentId: string;
  fullName: string;
  /** The address they sign in with. Not editable here. */
  loginEmail: string;
  /** Where the counselor writes to them; falls back to the login email. */
  email: string;
  contactEmailSet: boolean;
  phone: string | null;
  address: string | null;
  /** The primary guardian, or the first one on file. */
  guardianId: string | null;
  parentName: string | null;
  parentEmail: string | null;
  parentPhone: string | null;
  gender: Gender | null;
  birthday: string | null;
  citizenship: Citizenship | null;
  firstGen: boolean | null;
  livingWithParent: boolean | null;
  maritalStatus: MaritalStatus | null;
  /** How many colleges the student says they are applying to; null until they say. */
  collegesPlanned: number | null;
  highSchool: string | null;
  highSchoolId: string | null;
  gradYear: string | null;
  gpaWeighted: number | null;
  gpaUnweighted: number | null;
  gpaScale: string | null;
  /** As entered by the counselor or student, verbatim. */
  classRank: string | null;
  /** Read off the school's own bands; null with a reason when it can't be. */
  classRankDerived: RankRead | null;
  classRankUnavailableReason: string | null;
  sat: number | null;
  act: number | null;
  rigor: string | null;
  intendedMajors: string[];
  /** Schools on the college list (read-only beside Academics). */
  applications: number;
  /**
   * The values above that came from the student's onboarding questionnaire
   * and still hold what it wrote (`lib/intakeFills.ts`). Empty without the
   * migration.
   */
  fromQuestionnaire: QuestionnaireField[];
};

/** The rows the info card is built from. `bands` are read only when a rank can be derived. */
type InfoRows = {
  profile: Row;
  details: Row;
  academics: Row;
  guardian: Row | null;
  applications: number;
  fills: IntakeFill[];
  bands: (highSchoolId: string) => Promise<Row[]>;
};

/** What the info card embeds on the student's row; `infoShape` orders and limits it. */
const INFO_SELECT = [
  "full_name, email, phone, high_school, high_school_id, grad_year",
  ofStudent("details", "student_personal_details"),
  ofStudent("academics", "student_academics"),
  ofStudent("guardians", "guardians", "id, full_name, email, phone, is_primary, created_at"),
  ofStudent("colleges", "student_colleges", "id"),
  "school:high_schools!profiles_high_school_id_fkey(bands:high_school_rank_bands(*))",
].join(", ");

const infoShape = (q: StudentQuery): StudentQuery =>
  q
    .order("is_primary", { referencedTable: "guardians", ascending: false })
    .order("created_at", { referencedTable: "guardians", ascending: true })
    .limit(1, { referencedTable: "guardians" })
    .order("min_weighted_gpa", { referencedTable: "school.bands", ascending: false });

const INFO_READ: StudentRead = { name: "student-info", select: INFO_SELECT, shape: infoShape };

/** The info card with more of the student's row beside it, for the two pages that open on it. */
export const infoRead = (name: string, extra: string[], shape: (q: StudentQuery) => StudentQuery = (q) => q): StudentRead => ({
  name,
  select: [INFO_SELECT, ...extra].join(", "),
  shape: (q) => shape(infoShape(q)),
});

/** The card from a row read with INFO_READ or `infoRead`. */
export function studentInfoFromRow(db: SupabaseClient, row: Row, fills: IntakeFill[]): Promise<StudentInfo> {
  const school = one(row.school);
  return buildStudentInfo(String(row.id), {
    profile: row,
    details: one(row.details) ?? {},
    academics: one(row.academics) ?? {},
    guardian: one(row.guardians),
    applications: many(row.colleges).length,
    fills,
    bands: (id) => (school ? Promise.resolve(many(school.bands)) : loadRankBands(db, id)),
  });
}

export async function loadStudentInfo(
  db: SupabaseClient,
  studentId: string,
  log?: FastifyBaseLogger
): Promise<StudentInfo | null> {
  const [row, fills] = await Promise.all([
    readStudent(db, studentId, INFO_READ, log),
    loadIntakeFills(db, studentId, log),
  ]);
  if (row) return studentInfoFromRow(db, row, fills);

  // Table by table: the student isn't the caller's to see, or the one-trip read failed (lib/studentReads.ts).
  const [profile, details, academics, guardians, colleges] = await Promise.all([
    db
      .from("profiles")
      .select("id, full_name, email, phone, high_school, high_school_id, grad_year")
      .eq("id", studentId)
      .maybeSingle(),
    db.from("student_personal_details").select("*").eq("student_id", studentId).maybeSingle(),
    db.from("student_academics").select("*").eq("student_id", studentId).maybeSingle(),
    db
      .from("guardians")
      .select("id, full_name, email, phone, is_primary, created_at")
      .eq("student_id", studentId)
      .order("is_primary", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1),
    db.from("student_colleges").select("id", { count: "exact", head: true }).eq("student_id", studentId),
  ]);

  if (profile.error) throw fromPostgrest(profile.error);
  if (!profile.data) return null;
  if (details.error) throw fromPostgrest(details.error);
  if (academics.error) throw fromPostgrest(academics.error);
  if (guardians.error) throw fromPostgrest(guardians.error);

  return buildStudentInfo(studentId, {
    profile: profile.data as Row,
    details: (details.data ?? {}) as Row,
    academics: (academics.data ?? {}) as Row,
    guardian: ((guardians.data ?? [])[0] ?? null) as Row | null,
    applications: colleges.count ?? 0,
    fills,
    bands: (id) => loadRankBands(db, id),
  });
}

async function buildStudentInfo(studentId: string, rows: InfoRows): Promise<StudentInfo> {
  const { profile: p, details: d, academics: a, guardian: g } = rows;

  const gpaWeighted = n(a.gpa_weighted);
  const gpaScale = s(a.gpa_scale);
  const rankGpa = fourPointGpa(gpaWeighted, gpaScale);
  const rank =
    gpaWeighted !== null && rankGpa === null
      ? { read: null, reason: "Class rank needs a GPA on a 4- or 5-point scale" }
      : await deriveClassRank(rows.bands, s(p.high_school_id), rankGpa);

  const contact = s(d.contact_email);
  return {
    studentId,
    fullName: s(p.full_name) ?? "",
    loginEmail: s(p.email) ?? "",
    email: contact ?? s(p.email) ?? "",
    contactEmailSet: contact !== null,
    phone: s(p.phone),
    address: s(d.address),
    guardianId: g ? s(g.id) : null,
    parentName: g ? s(g.full_name) : null,
    parentEmail: g ? s(g.email) : null,
    parentPhone: g ? s(g.phone) : null,
    gender: s(d.gender) as Gender | null,
    birthday: s(d.birthday),
    citizenship: s(d.citizenship) as Citizenship | null,
    firstGen: typeof d.first_gen === "boolean" ? d.first_gen : null,
    livingWithParent: typeof d.living_with_parent === "boolean" ? d.living_with_parent : null,
    maritalStatus: s(d.marital_status) as MaritalStatus | null,
    collegesPlanned: n(d.colleges_planned),
    highSchool: s(p.high_school),
    highSchoolId: s(p.high_school_id),
    gradYear: s(p.grad_year),
    gpaWeighted,
    gpaUnweighted: n(a.gpa_unweighted),
    gpaScale,
    classRank: s(a.class_rank),
    classRankDerived: rank.read,
    classRankUnavailableReason: rank.reason,
    sat: n(a.sat_superscore),
    act: n(a.act_composite),
    rigor: s(a.rigor_context),
    intendedMajors: Array.isArray(d.intended_majors) ? (d.intended_majors as unknown[]).map(String) : [],
    applications: rows.applications,
    fromQuestionnaire: questionnaireFields(rows.fills),
  };
}

async function loadRankBands(db: SupabaseClient, highSchoolId: string): Promise<Row[]> {
  const { data, error } = await db
    .from("high_school_rank_bands")
    .select("*")
    .eq("high_school_id", highSchoolId)
    .order("min_weighted_gpa", { ascending: false });
  if (error) throw fromPostgrest(error);
  return (data ?? []) as Row[];
}

async function deriveClassRank(
  loadBands: (highSchoolId: string) => Promise<Row[]>,
  highSchoolId: string | null,
  weightedGpa: number | null
): Promise<{ read: RankRead | null; reason: string | null }> {
  if (!highSchoolId) return { read: null, reason: "The high school isn't linked to a published profile" };
  if (weightedGpa === null) return { read: null, reason: "No weighted GPA on file" };

  const bands = (await loadBands(highSchoolId)).map((r) => toRankBand(r));
  const read = rankPercentile(bands, weightedGpa);
  if (read) return { read, reason: null };
  return {
    read: null,
    reason:
      bands.length === 0
        ? "This school publishes no GPA-to-rank bands"
        : "That GPA falls below every band this school publishes",
  };
}

/** Link a typed high school name to the catalog when exactly one row matches. */
export async function matchHighSchool(db: SupabaseClient, name: string): Promise<string | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const { data, error } = await db
    .from("high_schools")
    .select("id")
    .ilike("name", trimmed.replace(/[%_\\]/g, (c) => `\\${c}`))
    .limit(2);
  if (error) throw fromPostgrest(error);
  return data && data.length === 1 ? String((data[0] as Row).id) : null;
}

// ---------------------------------------------------------------------------
// Info card: the edit. Shared by PATCH /student-page/:id/info (counselor or
// the student) and PATCH /me/overview (the student, SV Demo v2), so the two
// can't drift apart on what each role may change.
// ---------------------------------------------------------------------------

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  text(max)
    .nullable()
    .transform((v) => (v === "" ? null : v));

export const infoPatchSchema = z
  .object({
    email: z.union([z.string().trim().email().max(320), z.literal("")]).nullable(),
    phone: optionalText(40),
    address: optionalText(400),
    parentName: optionalText(200),
    parentEmail: z.union([z.string().trim().email().max(254), z.literal("")]).nullable(),
    parentPhone: optionalText(40),
    gender: z.enum(["female", "male", "non-binary", "undisclosed"]).nullable(),
    birthday: z.string().date().refine((v) => !isUnderMinAge(v), { message: UNDER_AGE_MESSAGE }).nullable(),
    citizenship: z.enum(["us-citizen", "permanent-resident", "international"]).nullable(),
    firstGen: z.boolean().nullable(),
    livingWithParent: z.boolean().nullable(),
    maritalStatus: z.enum(["single", "married"]).nullable(),
    collegesPlanned: z.number().int().min(0).max(99).nullable(),
    highSchool: optionalText(200),
    gradYear: z
      .string()
      .trim()
      .regex(/^(20\d\d)?$/, "Use a four-digit year")
      .nullable(),
    // Past 110 the scale check answers in words (gpaOverScale).
    gpaWeighted: z.number().min(0).max(1000).nullable(),
    // The counselor's pick on the Overview card; other scales arrive by import or the questionnaire.
    gpaScale: z.enum(GPA_SCALE_CHOICES).nullable(),
    gpaUnweighted: z.number().min(0).max(1000).nullable(),
    classRank: optionalText(80),
    sat: z.number().int().min(400).max(1600).nullable(),
    act: z.number().int().min(1).max(36).nullable(),
    rigor: optionalText(300),
    intendedMajors: z.array(z.string().trim().min(1).max(80)).max(10),
  })
  .partial()
  .strict();

export type InfoPatch = z.infer<typeof infoPatchSchema>;

/**
 * Save one or more info-card values where they live. The caller has already
 * authorized `student` for edit. The parent's contact details stay
 * counselor-only: parent messages and alerts go there.
 */
export async function applyInfoPatch(
  request: FastifyRequest,
  student: string,
  patch: InfoPatch
): Promise<StudentInfo> {
  const db = request.db;

  // profiles: phone, high school (linked to the catalog when it matches), grad year.
  const profile: Row = {};
  if (patch.phone !== undefined) profile.phone = patch.phone;
  if (patch.gradYear !== undefined) profile.grad_year = patch.gradYear || null;
  if (patch.highSchool !== undefined) {
    profile.high_school = patch.highSchool;
    profile.high_school_id = patch.highSchool ? await matchHighSchool(db, patch.highSchool) : null;
  }
  if (Object.keys(profile).length > 0) {
    const { error } = await db.from("profiles").update(profile).eq("id", student);
    if (error) throw fromPostgrest(error);
  }

  // Personal details.
  const details: Row = {};
  if (patch.email !== undefined) details.contact_email = patch.email || null;
  if (patch.address !== undefined) details.address = patch.address;
  if (patch.gender !== undefined) details.gender = patch.gender;
  if (patch.birthday !== undefined) details.birthday = patch.birthday;
  if (patch.citizenship !== undefined) details.citizenship = patch.citizenship;
  if (patch.firstGen !== undefined) details.first_gen = patch.firstGen;
  if (patch.livingWithParent !== undefined) details.living_with_parent = patch.livingWithParent;
  if (patch.maritalStatus !== undefined) details.marital_status = patch.maritalStatus;
  if (patch.collegesPlanned !== undefined) details.colleges_planned = patch.collegesPlanned;
  if (patch.intendedMajors !== undefined) details.intended_majors = patch.intendedMajors;
  if (Object.keys(details).length > 0) {
    const { error } = await db
      .from("student_personal_details")
      .upsert(
        { ...details, student_id: student, updated_by: request.auth.userId },
        { onConflict: "student_id" }
      );
    if (error) throw (patch.collegesPlanned !== undefined ? resultsUnavailable(error) : null) ?? fromPostgrest(error);
  }

  // Academics.
  const academics: Row = {};
  if (patch.gpaWeighted !== undefined) academics.gpa_weighted = patch.gpaWeighted;
  if (patch.gpaUnweighted !== undefined) academics.gpa_unweighted = patch.gpaUnweighted;
  if (patch.gpaScale !== undefined) academics.gpa_scale = patch.gpaScale;
  if (patch.classRank !== undefined) academics.class_rank = patch.classRank;
  if (patch.sat !== undefined) academics.sat_superscore = patch.sat;
  if (patch.act !== undefined) academics.act_composite = patch.act;
  if (patch.rigor !== undefined) academics.rigor_context = patch.rigor;
  if (Object.keys(academics).length > 0) {
    const scale = await assertGpaFitsScale(db, student, {
      ...(patch.gpaWeighted !== undefined ? { gpaWeighted: patch.gpaWeighted } : {}),
      ...(patch.gpaUnweighted !== undefined ? { gpaUnweighted: patch.gpaUnweighted } : {}),
      ...(patch.gpaScale !== undefined ? { gpaScale: patch.gpaScale } : {}),
    });
    if (scale !== undefined && academics.gpa_scale === undefined) academics.gpa_scale = scale;
    const { error } = await db
      .from("student_academics")
      .upsert({ ...academics, student_id: student }, { onConflict: "student_id" });
    if (error) throw fromPostgrest(error);
  }

  // The parent: the primary guardian, or the first on file. A guardian
  // needs a way to be reached, so a new one needs an email or a phone.
  if (
    patch.parentName !== undefined ||
    patch.parentEmail !== undefined ||
    patch.parentPhone !== undefined
  ) {
    // Parent messages and alerts go to this address, so only the counselor
    // may change it: a student who could rewrite it could route their own
    // accountability alerts to an inbox they control.
    if (request.profile.role !== "counselor") {
      throw forbidden("Ask your consultant to update your parent's contact details");
    }
    const { data: existing, error: readError } = await db
      .from("guardians")
      .select("id, email, phone")
      .eq("student_id", student)
      .order("is_primary", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (readError) throw fromPostgrest(readError);

    const values: Row = {};
    if (patch.parentName) values.full_name = patch.parentName;
    if (patch.parentEmail !== undefined) values.email = patch.parentEmail || null;
    if (patch.parentPhone !== undefined) values.phone = patch.parentPhone;

    if (existing) {
      const email = values.email !== undefined ? values.email : existing.email;
      const phone = values.phone !== undefined ? values.phone : existing.phone;
      if (!email && !phone) throw badRequest("Keep an email or a phone number for the parent");
      if (Object.keys(values).length > 0) {
        const { error } = await db.from("guardians").update(values).eq("id", existing.id as string);
        if (error) throw fromPostgrest(error);
      }
    } else {
      if (!values.email && !values.phone) {
        throw badRequest("Add the parent's email or phone number first");
      }
      const { error } = await db.from("guardians").insert({
        student_id: student,
        full_name: values.full_name ?? "Parent or guardian",
        email: values.email ?? null,
        phone: values.phone ?? null,
        is_primary: true,
      });
      if (error) throw fromPostgrest(error);
    }
  }

  const info = await loadStudentInfo(db, student, request.log);
  if (!info) throw notFound("That student isn't on your roster");
  return info;
}

// ---------------------------------------------------------------------------
// Polygon: derived scores
// ---------------------------------------------------------------------------

const ESSAY_SCORE: Record<string, number> = {
  "not-started": 12,
  drafting: 48,
  review: 78,
  final: 100,
};

const clampPct = (x: number) => Math.max(0, Math.min(100, Math.round(x)));

/**
 * The derived score for each axis key we know how to derive, from what is on
 * file. Null means "nothing on file to score", which the page shows as such.
 * Same formulas as the demo's `getStudentStats`, minus its fallbacks.
 */
export async function deriveAxisScores(
  db: SupabaseClient,
  studentId: string
): Promise<Record<string, number | null>> {
  const [academics, courses, activities, awards, essays, recs] = await Promise.all([
    db
      .from("student_academics")
      .select("gpa_weighted, gpa_scale, sat_superscore, act_composite, rigor_count")
      .eq("student_id", studentId)
      .maybeSingle(),
    db.from("courses").select("type").eq("student_id", studentId),
    db.from("activities").select("id", { count: "exact", head: true }).eq("student_id", studentId),
    db.from("awards").select("id", { count: "exact", head: true }).eq("student_id", studentId),
    db.from("essays").select("status").eq("student_id", studentId),
    // Recommendation-letter tasks: the card's "Recs" stat counts them.
    db.from("deliverables").select("status").eq("student_id", studentId).eq("kind", "recommendation"),
  ]);
  for (const r of [academics, courses, activities, awards, essays, recs]) {
    if (r.error) throw fromPostgrest(r.error);
  }

  return axisScores({
    academics: academics.data as Row | null,
    courses: (courses.data ?? []) as Row[],
    activities: activities.count ?? 0,
    awards: awards.count ?? 0,
    essays: (essays.data ?? []) as Row[],
    recs: (recs.data ?? []) as Row[],
  });
}

/** What is on file, as the scores are derived from it: rows where a status or type matters, counts elsewhere. */
export type ScoreInputs = {
  academics: Row | null;
  courses: Row[];
  activities: number;
  awards: number;
  essays: Row[];
  recs: Row[];
};

export function axisScores(on: ScoreInputs): Record<string, number | null> {
  const a = on.academics ?? {};
  const gpa = fourPointGpa(n(a.gpa_weighted), s(a.gpa_scale));
  const sat = n(a.sat_superscore);
  const act = n(a.act_composite);

  const courseRows = on.courses;
  const rigorous = courseRows.filter((c) =>
    ["ap", "ib", "college", "dual-enrollment"].includes(String(c.type))
  ).length;
  const rigorCount = courseRows.length > 0 ? rigorous : n(a.rigor_count);

  const activityCount = on.activities;
  const awardCount = on.awards;

  const essayRows = on.essays;

  const recRows = on.recs;

  const grades = gpa === null ? null : clampPct((gpa / 4.5) * 100);
  return {
    grades,
    academics: grades,
    testing:
      sat !== null ? clampPct((sat / 1600) * 100) : act !== null ? clampPct((act / 36) * 100) : null,
    rigor: rigorCount === null ? null : clampPct((rigorCount / 11) * 100),
    extracurriculars:
      activityCount + awardCount === 0
        ? null
        : clampPct(((activityCount / 5) * 0.65 + (awardCount / 4) * 0.35) * 100),
    recs:
      recRows.length === 0 ? null : clampPct((recRows.filter((r) => r.status === "complete").length / recRows.length) * 100),
    essays:
      essayRows.length === 0
        ? null
        : clampPct(
            essayRows.reduce((sum, e) => sum + (ESSAY_SCORE[String(e.status)] ?? 0), 0) /
              essayRows.length
          ),
  };
}

export type PolygonAxisDto = {
  id: string;
  key: string;
  label: string;
  description: string | null;
  /** The counselor's score where set, else the AI's estimate, else the derived one; null when none exists. */
  score: number | null;
  autoScore: number | null;
  manualScore: number | null;
  /** Estimate with AI: the model's 0-100 read and why (the reason is the counselor's, never the student's). */
  aiScore: number | null;
  aiRationale: string | null;
  aiScoredAt: string | null;
  isManual: boolean;
  custom: boolean;
  hidden: boolean;
  sortOrder: number;
};

export function toAxisDto(r: Row): PolygonAxisDto {
  const manual = n(r.manual_score);
  const auto = n(r.auto_score);
  const ai = n(r.ai_score);
  return {
    id: String(r.id),
    key: String(r.key),
    label: String(r.label),
    description: s(r.description),
    score: manual ?? ai ?? auto,
    autoScore: auto,
    manualScore: manual,
    aiScore: ai,
    aiRationale: s(r.ai_rationale),
    aiScoredAt: s(r.ai_scored_at),
    isManual: manual !== null,
    custom: r.source === "custom",
    hidden: r.hidden === true,
    sortOrder: n(r.sort_order) ?? 0,
  };
}

/** A key for a new custom axis, unique among the student's existing keys. */
export function axisKeyFor(label: string, taken: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "axis";
  let key = base;
  for (let i = 2; taken.has(key); i += 1) key = `${base}-${i}`.slice(0, 40);
  return key;
}

// ---------------------------------------------------------------------------
// Polygon: the year scrubber
// ---------------------------------------------------------------------------

export const SCHOOL_YEARS = ["Freshman", "Sophomore", "Junior", "Senior"] as const;

export type YearPoint = {
  label: (typeof SCHOOL_YEARS)[number];
  /** "2024–25" */
  schoolYear: string;
  /** True for the year in progress; its shape is today's. */
  current: boolean;
  axes: { key: string; label: string; score: number }[];
};

/**
 * One point per high school year the student has lived through, from what was
 * recorded. A school year runs August to July; the class of Y are seniors from
 * August of Y-1. A year with no reading carries the last one before it (the
 * score did not move, which is a fact); years before the first reading are
 * left out rather than drawn as zero.
 */
export function schoolYearHistory(
  rows: { axisKey: string; label: string; score: number; recordedAt: string }[],
  gradYear: number,
  visibleKeys: string[],
  now: Date = new Date()
): YearPoint[] {
  const keep = new Set(visibleKeys);
  const dated = rows
    .filter((r) => keep.has(r.axisKey))
    .map((r) => ({ ...r, at: new Date(r.recordedAt) }))
    .filter((r) => !Number.isNaN(r.at.getTime()))
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  const points: YearPoint[] = [];
  const latest = new Map<string, { label: string; score: number }>();
  let cursor = 0;

  for (let i = 0; i < SCHOOL_YEARS.length; i += 1) {
    const startYear = gradYear - 4 + i;
    const start = new Date(Date.UTC(startYear, 7, 1));
    const end = new Date(Date.UTC(startYear + 1, 7, 1));
    if (start > now) break;

    // Readings from before freshman year fold into freshman year.
    while (cursor < dated.length && dated[cursor].at < end) {
      latest.set(dated[cursor].axisKey, { label: dated[cursor].label, score: dated[cursor].score });
      cursor += 1;
    }
    if (latest.size === 0) continue;

    points.push({
      label: SCHOOL_YEARS[i],
      schoolYear: `${startYear}–${String((startYear + 1) % 100).padStart(2, "0")}`,
      current: now >= start && now < end,
      axes: visibleKeys
        .filter((k) => latest.has(k))
        .map((k) => ({ key: k, ...(latest.get(k) as { label: string; score: number }) })),
    });
  }
  return points;
}

// ---------------------------------------------------------------------------
// Polygon: the read the page and the student view share
// ---------------------------------------------------------------------------

export type PolygonResponse = {
  axes: PolygonAxisDto[];
  hidden: PolygonAxisDto[];
  maxAxes: number;
  canAdd: boolean;
  /** SV Demo v2: true for the student, who reads their profile and never edits it. */
  readOnly: boolean;
};

function polygonResponse(all: PolygonAxisDto[], readOnly: boolean): PolygonResponse {
  // The model's reasoning is the counselor's working note; the student reads the number only.
  const axes = readOnly ? all.map((a) => ({ ...a, aiRationale: null })) : all;
  const visible = axes.filter((a) => !a.hidden);
  return {
    axes: visible,
    hidden: readOnly ? [] : axes.filter((a) => a.hidden),
    maxAxes: MAX_AXES,
    canAdd: !readOnly && visible.length < MAX_AXES,
    readOnly,
  };
}

/**
 * Every axis with today's derived scores.
 *
 * `persist` (the counselor) seeds the five defaults for a student with none
 * and stores a derived score that moved, so the history trigger records real
 * movement. Without it (the student, whose writes RLS refuses) the same
 * scores are derived in memory and nothing is written: a student with no
 * axes yet sees an empty polygon until their counselor opens the page.
 */
export async function loadPolygon(
  db: SupabaseClient,
  studentId: string,
  opts: { persist: boolean }
): Promise<PolygonResponse> {
  const row = await readStudent(db, studentId, POLYGON_READ);
  return (row && (await polygonFromRow(db, row, opts))) ?? loadPolygonSeparately(db, studentId, opts);
}

/**
 * The axes, what their scores are derived from, and the counselor's hide switch, in one trip
 * (lib/studentReads.ts). An axis row is counted by its id: a student's sheets hold at most 30 rows each.
 */
export const POLYGON_READ: StudentRead = {
  name: "student-polygon",
  select: [
    ofStudent("settings", "student_polygon_settings", "hidden_by_counselor"),
    ofStudent("axes", "student_polygon_axes"),
    ofStudent("academics", "student_academics", "gpa_weighted, gpa_scale, sat_superscore, act_composite, rigor_count"),
    ofStudent("courses", "courses", "type"),
    ofStudent("activities", "activities", "id"),
    ofStudent("awards", "awards", "id"),
    ofStudent("essays", "essays", "status"),
    ofStudent("recs", "deliverables", "status"),
  ].join(", "),
  shape: (q) => q.order("sort_order", { referencedTable: "axes" }).eq("recs.kind", "recommendation"),
};

/** The counselor's hide switch on a row read with POLYGON_READ or YEARS_READ. */
export const hiddenOnRow = (row: Row): boolean => one(row.settings)?.hidden_by_counselor === true;

/** The polygon from a row read with POLYGON_READ; null when the defaults still have to be seeded (a write). */
export async function polygonFromRow(
  db: SupabaseClient,
  row: Row,
  opts: { persist: boolean }
): Promise<PolygonResponse | null> {
  const axes = many(row.axes);
  if (opts.persist && axes.length === 0) return null;
  const derived = axisScores({
    academics: one(row.academics),
    courses: many(row.courses),
    activities: many(row.activities).length,
    awards: many(row.awards).length,
    essays: many(row.essays),
    recs: many(row.recs),
  });
  return refreshAxes(db, axes, derived, opts);
}

async function loadPolygonSeparately(
  db: SupabaseClient,
  studentId: string,
  opts: { persist: boolean }
): Promise<PolygonResponse> {
  if (opts.persist) {
    const seeded = await db.rpc("ensure_default_polygon_axes", { p_student: studentId });
    if (seeded.error) throw fromPostgrest(seeded.error);
  }

  const [{ data, error }, derived] = await Promise.all([
    db.from("student_polygon_axes").select("*").eq("student_id", studentId).order("sort_order"),
    deriveAxisScores(db, studentId),
  ]);
  if (error) throw fromPostgrest(error);
  return refreshAxes(db, (data ?? []) as Row[], derived, opts);
}

/** Today's derived scores on the axes: stored where one moved (the counselor), or in memory only (the student). */
async function refreshAxes(
  db: SupabaseClient,
  rows: Row[],
  derived: Record<string, number | null>,
  opts: { persist: boolean }
): Promise<PolygonResponse> {
  const moved: Row[] = [];
  for (const row of rows) {
    const key = String(row.key);
    if (row.source !== "default" || !(key in derived)) continue;
    const next = derived[key];
    const current = row.auto_score == null ? null : Number(row.auto_score);
    if (next === current) continue;
    row.auto_score = next;
    moved.push(row);
  }
  if (opts.persist && moved.length > 0) {
    // Different rows of one student, so the order they land in doesn't matter: together, not one after another.
    const saved = await Promise.all(
      moved.map((row) =>
        db.from("student_polygon_axes").update({ auto_score: row.auto_score }).eq("id", row.id as string)
      )
    );
    const failed = saved.find((r) => r.error);
    if (failed?.error) throw fromPostgrest(failed.error);
  }
  return polygonResponse(rows.map(toAxisDto), !opts.persist);
}

/**
 * The scrubber under the polygon: one shape per high school year so far,
 * from recorded history only. No grad year means no school years to place
 * readings in; the response says so rather than guessing a class.
 */
export async function loadPolygonYears(db: SupabaseClient, studentId: string) {
  const [profile, axes, history] = await Promise.all([
    db.from("profiles").select("grad_year").eq("id", studentId).maybeSingle(),
    db
      .from("student_polygon_axes")
      .select("key, hidden, sort_order")
      .eq("student_id", studentId)
      .order("sort_order"),
    db
      .from("polygon_axis_history")
      .select("axis_key, label, score, recorded_at")
      .eq("student_id", studentId)
      .order("recorded_at", { ascending: true })
      .limit(2000),
  ]);
  if (profile.error) throw fromPostgrest(profile.error);
  if (axes.error) throw fromPostgrest(axes.error);
  if (history.error) throw fromPostgrest(history.error);

  return polygonYears(profile.data?.grad_year, (axes.data ?? []) as Row[], (history.data ?? []) as Row[]);
}

/** What the scrubber is drawn from, and the counselor's hide switch, in one trip (lib/studentReads.ts). */
export const YEARS_READ: StudentRead = {
  name: "student-polygon-years",
  select: [
    "grad_year",
    ofStudent("settings", "student_polygon_settings", "hidden_by_counselor"),
    ofStudent("axes", "student_polygon_axes", "key, hidden, sort_order"),
    ofStudent("history", "polygon_axis_history", "axis_key, label, score, recorded_at"),
  ].join(", "),
  shape: (q) =>
    q
      .order("sort_order", { referencedTable: "axes" })
      .order("recorded_at", { referencedTable: "history", ascending: true })
      .limit(2000, { referencedTable: "history" }),
};

export const yearsFromRow = (row: Row) => polygonYears(row.grad_year, many(row.axes), many(row.history));

function polygonYears(grad: unknown, axes: Row[], history: Row[]) {
  const gradYear = Number.parseInt(String(grad ?? ""), 10);
  if (!Number.isFinite(gradYear)) {
    return { gradYear: null, years: [] as YearPoint[], unavailableReason: "No graduation year on file" };
  }

  const visibleKeys = axes
    .filter((r) => r.hidden !== true)
    .map((r) => String(r.key));

  const years = schoolYearHistory(
    history.map((r) => ({
      axisKey: String(r.axis_key),
      label: String(r.label),
      score: Number(r.score),
      recordedAt: String(r.recorded_at),
    })),
    gradYear,
    visibleKeys
  );

  return {
    gradYear,
    years,
    unavailableReason: years.length === 0 ? "No scores recorded yet" : null,
  };
}
