/**
 * A student's College list and Application sections (v8-v10), which an alum's
 * page reads too (read-only, no tools). Where an alum went is the overview
 * area's /alumni/:id. Registered under /application.
 *
 *   College list   GET/POST /college-list, PATCH/DELETE /college-list/:id,
 *                  the Recommended column under /college-list/recommendations
 *   Essays         GET /essays, POST /essays, PATCH/DELETE /essays/:id,
 *                  POST /essays/from-document, POST /essays/sync,
 *                  POST /supplement-docs (a real Google Doc per school)
 *   Sheets         GET /sheets, CRUD /activities and /honors, POST /activities/from-document
 *
 * The AI pieces (AxIS recommended schools, Narrative Coherence, Activities
 * Build) live in routes/applicationAi.ts under the same prefix.
 */

import { CLIENT_COLUMNS, hiddenFiller, type HiddenFiller } from "../lib/fitColumns.js";
import { serviceClient } from "../lib/supabase.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { activityProposalsFromDocument } from "../lib/activityListImport.js";
import { registerCollection } from "../lib/collection.js";
import { collegeLogoUrls, logoUrlOf, type CollegeLogoRow } from "../lib/collegeLogos.js";
import { essayOnly, readStoredText } from "../lib/applicationText.js";
import { documentReadableForTask, toAiDoc } from "../lib/context/documentAi.js";
import { loadCollegePhotos, PHOTO_COLUMNS, type CollegePhotoRow } from "../lib/collegePhotos.js";
import { importActivitiesFromDocument } from "../lib/activityImport.js";
import { badRequest, conflict, forbidden, fromPostgrest, HttpError, notFound } from "../lib/errors.js";
import { serializeErr } from "../lib/requestLog.js";
import { resolveStudentId, studentInQuestion } from "../lib/guards.js";
import { loadIntakeFills, questionnaireRowIds } from "../lib/intakeFills.js";
import { limit } from "../lib/limits.js";
import { logChoice, type ChoiceSource } from "../lib/listLearning.js";
import { resultsUnavailable } from "../lib/resultsAvailability.js";
import { getRemoteFile, exportGoogleDocText } from "../lib/suiteApi.js";
import { essayBodyChanged } from "../lib/inactivity.js";
import { isProfileTooLarge, mergeProfile } from "../lib/profileSize.js";
import {
  combinedSections,
  detectOneDocument,
  LAYOUT_PROFILE_KEY,
  readLayoutPreference,
  SUPPLEMENT_LAYOUTS,
  type SupplementLayout,
} from "../lib/supplementLayout.js";
import { noticeEssayEdit } from "../lib/essayNotice.js";
import { many, ofStudent, one, readViewableStudent, type StudentRead } from "../lib/studentReads.js";
import { deadlineAfterRoundChange, knownDate, loadOfficialDeadlines } from "../lib/officialDeadlines.js";
import {
  ESSAY_SELECT,
  GRADES,
  initialsOf,
  LIST_COLLEGE_COLUMNS,
  LIST_SELECT,
  RECOGNITION,
  STAGE_STATUS,
  TIMINGS,
  toEssayCollege,
  toEssayDoc,
  toListCollege,
  toRecommendation,
  toSheetActivity,
  toSheetHonor,
  toSupplementDoc,
  toSupplementPrompt,
  UC_CATEGORIES,
  UC_LEVELS,
} from "../lib/studentApplication.js";
import {
  createSupplementDoc,
  currentCycle,
  docTitle,
  exportDocText,
  splitAnswers,
  type DocPrompt,
} from "../lib/supplementDocs.js";
import { ESSAY_TEXT_COLUMNS, linkedGoogleDoc, readLinkedEssay, readPickedEssay } from "../lib/essayText.js";

type Row = Record<string, unknown>;

const uuid = z.string().uuid();
const studentQuery = z.object({ studentId: uuid.optional() });
const idParam = z.object({ id: uuid });
const trimmed = (max: number) => z.string().trim().max(max);

const ROUNDS = ["ED", "ED2", "EA", "REA", "SCEA", "RD", "rolling", "priority"] as const;
const STATUSES = [
  "not-started", "in-progress", "submitted", "accepted", "denied",
  "waitlisted", "deferred", "enrolled", "withdrawn",
] as const;
const DECISIONS = new Set(["accepted", "denied", "waitlisted", "deferred", "enrolled", "withdrawn"]);
const STAGES = ["interested", "applying", "applied"] as const;
const FITS = ["reach", "target", "likely"] as const;
const TESTING = ["required", "optional", "flexible", "blind"] as const;

const MAX_SHEET_ROWS = 30;

// ---- shared reads ----------------------------------------------------------------

async function supplementCounts(request: FastifyRequest, collegeIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (collegeIds.length === 0) return out;
  const { data, error } = await request.db
    .from("college_supplements")
    .select("college_id")
    .in("college_id", collegeIds)
    .eq("admission_cycle", currentCycle());
  if (error) throw fromPostgrest(error);
  for (const r of data ?? []) {
    const id = String((r as Row).college_id);
    out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}

async function listRows(request: FastifyRequest, studentId: string): Promise<Row[]> {
  const { data, error } = await request.db
    .from("student_colleges")
    .select(LIST_SELECT)
    .eq("student_id", studentId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw fromPostgrest(error);
  return (data ?? []) as unknown as Row[];
}

/** The College list board's rows: the list, the open recommendations not on it, and what each school shows. */
type Board = {
  rows: Row[];
  openRecs: Row[];
  /** Who recommended each, by id. */
  names: Map<string, string>;
  counts: Map<string, number>;
  photos: Map<string, CollegePhotoRow>;
  logos: Map<string, string>;
};

const notOnList = (rows: Row[]) => (r: Row) =>
  !rows.some(
    (l) =>
      (r.college_id && l.college_id === r.college_id) ||
      String(l.name).trim().toLowerCase() === String(r.name).trim().toLowerCase()
  );

const SCHOOL_MEDIA = `photo:college_photos(${PHOTO_COLUMNS}), logo:college_logos(college_id, storage_path, checked_at)`;

/** The board in one trip (lib/studentReads.ts): each school brings its photo, logo and this cycle's prompts along. */
const LIST_READ = (): StudentRead => ({
  name: "college-list",
  select: [
    ofStudent("rows", "student_colleges", `${CLIENT_COLUMNS.student_colleges}, college:colleges(${LIST_COLLEGE_COLUMNS}, ${SCHOOL_MEDIA}, supplements:college_supplements(college_id))`),
    ofStudent(
      "recs",
      "student_college_recommendations",
      `${CLIENT_COLUMNS.student_college_recommendations}, by:profiles!student_college_recommendations_recommended_by_fkey(id, full_name), college:colleges(${SCHOOL_MEDIA})`
    ),
  ].join(", "),
  shape: (q) =>
    q
      .order("sort_order", { referencedTable: "rows", ascending: true })
      .order("created_at", { referencedTable: "rows", ascending: true })
      .limit(200, { referencedTable: "rows" })
      .eq("rows.college.supplements.admission_cycle", currentCycle())
      .eq("recs.status", "open")
      .order("created_at", { referencedTable: "recs", ascending: true })
      .limit(100, { referencedTable: "recs" }),
});

function boardFrom(row: Row): Board {
  const rows = many(row.rows);
  const recs = many(row.recs);
  const board: Board = { rows, openRecs: recs.filter(notOnList(rows)), names: new Map(), counts: new Map(), photos: new Map(), logos: new Map() };
  for (const r of [...rows, ...recs]) {
    const school = one(r.college);
    if (!school || typeof r.college_id !== "string") continue;
    const photo = one(school.photo);
    if (photo) board.photos.set(r.college_id, photo as unknown as CollegePhotoRow);
    const logo = logoUrlOf(one(school.logo) as CollegeLogoRow | null);
    if (logo) board.logos.set(r.college_id, logo);
    if (school.supplements !== undefined) board.counts.set(r.college_id, many(school.supplements).length);
  }
  for (const r of recs) {
    const by = one(r.by);
    if (by) board.names.set(String(by.id), String(by.full_name ?? ""));
  }
  return board;
}

/** The board table by table, for a caller the one-trip read doesn't settle; the caller's access is already checked. */
async function boardRows(request: FastifyRequest, studentId: string): Promise<Board> {
  const [rows, recs] = await Promise.all([
    listRows(request, studentId),
    request.db
      .from("student_college_recommendations")
      .select(CLIENT_COLUMNS.student_college_recommendations)
      .eq("student_id", studentId)
      .eq("status", "open")
      .order("created_at", { ascending: true })
      .limit(100),
  ]);
  if (recs.error) throw fromPostgrest(recs.error);
  const openRecs = ((recs.data ?? []) as Row[]).filter(notOnList(rows));
  const idsOf = (list: Row[]) => list.map((r) => r.college_id).filter((v): v is string => typeof v === "string");
  const collegeIds = idsOf(rows);
  const shown = [...collegeIds, ...idsOf(openRecs)];
  const by = [...new Set(openRecs.map((r) => r.recommended_by).filter(Boolean))] as string[];
  const [counts, photos, logos, people] = await Promise.all([
    supplementCounts(request, collegeIds),
    loadCollegePhotos(request.db, shown, request.log),
    collegeLogoUrls(request.db, shown, request.log),
    by.length > 0 ? request.db.from("profiles").select("id, full_name").in("id", by) : Promise.resolve({ data: [] as Row[] }),
  ]);
  const names = new Map(((people.data ?? []) as Row[]).map((p) => [String(p.id), String(p.full_name ?? "")]));
  return { rows, openRecs, names, counts, photos, logos };
}

/** What the Essays section reads: the schools, every essay row, this cycle's prompts, the Docs, the layout choice. */
type EssaysPage = { colleges: Row[]; essays: Row[]; prompts: Row[]; docs: Row[]; layout: SupplementLayout | null };

/**
 * This cycle's prompts of the schools on a list. Read on its own, never embedded under each school: campuses that
 * share a prompt (the UCs) have a row each with the same `sort_order`, the app keeps the first and matches essays to
 * its id, and embedding would put them in the order of the student's list instead of this query's.
 */
async function promptRows(request: FastifyRequest, colleges: Row[], cycle: string): Promise<Row[]> {
  const collegeIds = colleges.map((r) => r.college_id).filter((v): v is string => typeof v === "string");
  if (collegeIds.length === 0) return [];
  const { data, error } = await request.db
    .from("college_supplements")
    .select("*")
    .in("college_id", collegeIds)
    .eq("admission_cycle", cycle)
    .order("sort_order");
  if (error) throw fromPostgrest(error);
  return (data ?? []) as Row[];
}

/** The Essays section but its prompts in one trip (lib/studentReads.ts). */
const ESSAYS_READ: StudentRead = {
  name: "application-essays",
  select: [
    `layout:profile->>${LAYOUT_PROFILE_KEY}`,
    ofStudent("colleges", "student_colleges", CLIENT_COLUMNS.student_colleges),
    ofStudent("essays", "essays", ESSAY_SELECT),
    ofStudent("docs", "supplement_docs"),
  ].join(", "),
  shape: (q) =>
    q
      .order("sort_order", { referencedTable: "colleges", ascending: true })
      .order("created_at", { referencedTable: "colleges", ascending: true })
      .limit(200, { referencedTable: "colleges" })
      .order("sort_order", { referencedTable: "essays", ascending: true })
      .order("created_at", { referencedTable: "essays", ascending: true })
      .limit(300, { referencedTable: "essays" })
      .order("created_at", { referencedTable: "docs" })
      .limit(100, { referencedTable: "docs" }),
};

async function essaysFrom(request: FastifyRequest, row: Row, cycle: string): Promise<EssaysPage> {
  const colleges = many(row.colleges);
  return {
    colleges,
    essays: many(row.essays),
    prompts: await promptRows(request, colleges, cycle),
    docs: many(row.docs),
    layout: readLayoutPreference({ [LAYOUT_PROFILE_KEY]: row.layout }),
  };
}

/** The same table by table, for a caller the one-trip read doesn't settle; the caller's access is already checked. */
async function essayRows(request: FastifyRequest, studentId: string, cycle: string): Promise<EssaysPage> {
  const colleges = await listRows(request, studentId);
  const [essays, prompts, docs, layout] = await Promise.all([
    request.db
      .from("essays")
      .select(ESSAY_SELECT)
      .eq("student_id", studentId)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(300),
    promptRows(request, colleges, cycle),
    request.db.from("supplement_docs").select("*").eq("student_id", studentId).order("created_at").limit(100),
    loadLayoutPreference(request, studentId),
  ]);
  if (essays.error) throw fromPostgrest(essays.error);
  if (docs.error) throw fromPostgrest(docs.error);
  return {
    colleges,
    essays: (essays.data ?? []) as Row[],
    prompts,
    docs: (docs.data ?? []) as Row[],
    layout,
  };
}

/** The counselor's layout choice for a student, from `profiles.profile`; null when none (or unreadable). */
async function loadLayoutPreference(request: FastifyRequest, studentId: string): Promise<SupplementLayout | null> {
  const { data, error } = await request.db
    .from("profiles")
    .select(`layout:profile->>${LAYOUT_PROFILE_KEY}`)
    .eq("id", studentId)
    .maybeSingle<{ layout: unknown }>();
  if (error || !data) return null;
  return readLayoutPreference({ [LAYOUT_PROFILE_KEY]: data.layout });
}

/** Both sheets in one trip (lib/studentReads.ts). */
const SHEETS_READ: StudentRead = {
  name: "application-sheets",
  select: [ofStudent("activities", "activities"), ofStudent("honors", "awards")].join(", "),
  shape: (q) =>
    ["activities", "honors"].reduce(
      (out, sheet) =>
        out.order("sort_order", { referencedTable: sheet }).order("created_at", { referencedTable: sheet }).limit(100, { referencedTable: sheet }),
      q
    ),
};

async function sheetRows(request: FastifyRequest, studentId: string) {
  const [activities, honors, fills] = await Promise.all([
    request.db.from("activities").select("*").eq("student_id", studentId).order("sort_order").order("created_at").limit(100),
    request.db.from("awards").select("*").eq("student_id", studentId).order("sort_order").order("created_at").limit(100),
    loadIntakeFills(request.db, studentId, request.log),
  ]);
  if (activities.error) throw fromPostgrest(activities.error);
  if (honors.error) throw fromPostgrest(honors.error);
  return { activities: (activities.data ?? []) as Row[], honors: (honors.data ?? []) as Row[], fills };
}

async function loadListRow(request: FastifyRequest, id: string): Promise<Row> {
  const { data, error } = await request.db.from("student_colleges").select(LIST_SELECT).eq("id", id).maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!data) throw notFound("That school isn't on the list");
  return data as unknown as Row;
}

/**
 * Every path that answers with list rows (the board, add, update, accept a
 * recommendation) loads photos the same way, so a row the app swaps in
 * after an edit keeps its photo. The photo read never throws.
 */
async function serializeOne(request: FastifyRequest, row: Row) {
  const ids = row.college_id ? [String(row.college_id)] : [];
  const [counts, photos, logos, fill] = await Promise.all([
    supplementCounts(request, ids),
    loadCollegePhotos(request.db, ids, request.log),
    collegeLogoUrls(request.db, ids, request.log),
    fitFill(request),
  ]);
  const [withFit] = await fill("student_colleges", [row]);
  return toListCollege(withFit ?? row, counts, photos, logos);
}

/**
 * The `fit` of list rows and recommendations, which no client reads from the database (20261230100001,
 * lib/fitColumns.ts): put back with the service role on rows the caller's own client just returned. List builder v2:
 * a student of a v2 counselor gets it only when that counselor lets students see labels (default hidden;
 * lib/listV2Labels.ts studentHidesFit), otherwise null. Everyone else, v1 included, gets the stored tag. Used by every
 * answer with list rows or recommendations (the recommendation routes themselves refuse students). A student only
 * ever reads their own rows, so their own id is the student in question.
 */
async function fitFill(request: FastifyRequest): Promise<HiddenFiller> {
  return hiddenFiller(serviceClient(), request.profile.role, request.auth.userId, request.log);
}

/** The student's name and email, for a Doc's title and who it is shared with. */
async function studentContact(request: FastifyRequest, studentId: string): Promise<{ name: string; email: string | null }> {
  const { data } = await request.db.from("profiles").select("full_name, email").eq("id", studentId).maybeSingle();
  if (!data) throw notFound("That student isn't on your roster");
  return { name: String(data.full_name ?? "Student"), email: (data.email as string | null) ?? null };
}

const isStudent = (request: FastifyRequest) => request.profile.role === "student";

/**
 * Put a school on a list. Used by "Add" and by accepting a recommendation, so
 * both dedupe the same way: by catalog identity, then by name. Every add is
 * logged for list-builder learning (lib/listLearning.ts, never awaited) as
 * `opts.choice` (default "manual"; AxIS's requests read "axis" whatever is
 * passed); null means the caller logs it, as a batch.
 */
export async function addToList(
  request: FastifyRequest,
  studentId: string,
  input: {
    collegeId?: string | null;
    name?: string | null;
    round?: (typeof ROUNDS)[number] | null;
    fit?: (typeof FITS)[number] | null;
    status?: (typeof STATUSES)[number];
    intendedMajor?: string | null;
    deadline?: string | null;
  },
  opts: { choice?: ChoiceSource | null } = {}
): Promise<Row> {
  let catalog: Row | null = null;
  if (input.collegeId) {
    const { data, error } = await request.db
      .from("colleges")
      .select("id, name, initials, brand_color, deadlines")
      .eq("id", input.collegeId)
      .maybeSingle();
    if (error) throw fromPostgrest(error);
    if (!data) throw notFound("That college isn't in the catalog");
    catalog = data as Row;
  }
  const name = (catalog ? String(catalog.name) : (input.name ?? "")).trim();
  if (!name) throw badRequest("Name the school");

  const existing = await request.db
    .from("student_colleges")
    .select("id, college_id, name")
    .eq("student_id", studentId)
    .limit(200);
  if (existing.error) throw fromPostgrest(existing.error);
  const clash = (existing.data ?? []).find(
    (r) =>
      (catalog && r.college_id === catalog.id) || String(r.name).trim().toLowerCase() === name.toLowerCase()
  );
  if (clash) throw conflict("That school is already on the list");

  const round = input.round ?? "RD";
  const maxOrder = (existing.data ?? []).length;
  // The round's date: the official one for this cycle, else the catalog's curated one (lib/officialDeadlines.ts).
  let deadline = input.deadline ?? null;
  if (deadline === null && catalog) {
    const cycle = currentCycle();
    const official = await loadOfficialDeadlines(request.db, String(catalog.id), cycle, request.log);
    deadline = knownDate({ official, curated: catalog.deadlines, cycle }, round);
  }
  const insert: Row = {
    student_id: studentId,
    college_id: catalog ? catalog.id : null,
    name,
    initials: catalog?.initials ?? initialsOf(name),
    brand_color: catalog?.brand_color ?? null,
    round,
    status: input.status ?? "not-started",
    deadline,
    intended_major: input.intendedMajor ?? null,
    added_by: request.auth.userId,
    sort_order: Math.min(maxOrder, 999),
  };
  // Fit is the counselor's call (the database refuses it from a student too).
  if (!isStudent(request) && input.fit) insert.fit = input.fit;

  const { data, error } = await request.db.from("student_colleges").insert(insert).select(LIST_SELECT).single();
  if (error) throw fromPostgrest(error);
  if (opts.choice !== null) {
    void logChoice(request, { studentId, collegeId: (data as unknown as Row).college_id as string | null, action: "added", source: opts.choice ?? "manual" });
  }
  return data as unknown as Row;
}

/** Record that a draft moved, as records.ts does: the accountability engine reads it. */
async function logEssayProgress(request: FastifyRequest, studentId: string, row: Row, action: "insert" | "update") {
  const words = Number(row.word_count ?? 0);
  await request.db.from("progress_events").insert({
    student_id: studentId,
    entity_type: "essay",
    entity_id: row.id as string,
    event: action === "insert" ? "created" : "word-count-changed",
    word_count: words,
    actor_id: request.auth.userId,
  });
  await request.db
    .from("deliverables")
    .update({ current_words: words, last_activity_at: new Date().toISOString() })
    .eq("essay_id", row.id as string);
}

function essayDto(request: FastifyRequest, row: Row) {
  const dto = toEssayDoc(row);
  return { ...dto, linkIsMine: row.link_owner_id === request.auth.userId };
}

// ---- bodies ----------------------------------------------------------------------

const addCollegeBody = z
  .object({
    studentId: uuid,
    collegeId: uuid.nullable().optional(),
    name: trimmed(300).nullable().optional(),
    round: z.enum(ROUNDS).nullable().optional(),
    fit: z.enum(FITS).nullable().optional(),
    stage: z.enum(STAGES).optional(),
    intendedMajor: trimmed(200).nullable().optional(),
  })
  .strict();

const patchCollegeBody = z
  .object({
    round: z.enum(ROUNDS).nullable(),
    fit: z.enum(FITS).nullable(),
    status: z.enum(STATUSES),
    stage: z.enum(STAGES),
    deadline: z.string().date().nullable(),
    /** The day a decision came (accepted, waitlisted, denied...). */
    decisionDate: z.string().date().nullable(),
    customDeadline: z.string().date().nullable(),
    intendedMajor: trimmed(200).nullable(),
    recsRequired: z.number().int().min(0).max(10).nullable(),
    recsInHand: z.number().int().min(0).max(10).nullable(),
    testing: z.enum(TESTING).nullable(),
    applicationFeeCents: z.number().int().min(0).max(100000).nullable(),
    binding: z.boolean(),
    notes: trimmed(4000).nullable(),
    sortOrder: z.number().int().min(0).max(999),
  })
  .partial()
  .strict();

const recommendBody = z
  .object({
    studentId: uuid,
    collegeId: uuid.nullable().optional(),
    name: trimmed(300).nullable().optional(),
    fit: z.enum(FITS).nullable().optional(),
    why: trimmed(600).nullable().optional(),
  })
  .strict();

const essayCreateBody = z
  .object({
    studentId: uuid,
    essayKind: z.enum(["personal-statement", "supplement", "other"]).optional(),
    title: trimmed(300).nullable().optional(),
    prompt: trimmed(2000).nullable().optional(),
    studentCollegeId: uuid.nullable().optional(),
    collegeSupplementId: uuid.nullable().optional(),
    wordLimit: z.number().int().min(1).max(20000).nullable().optional(),
    body: z.string().max(60_000).nullable().optional(),
    externalUrl: z.string().trim().url().max(2000).startsWith("https://").nullable().optional(),
    status: z.enum(["not-started", "drafting", "review", "final"]).optional(),
    dueDate: z.string().date().nullable().optional(),
  })
  .strict();

const essayPatchBody = z
  .object({
    essayKind: z.enum(["personal-statement", "supplement", "other"]),
    title: trimmed(300),
    prompt: trimmed(2000).nullable(),
    studentCollegeId: uuid.nullable(),
    wordLimit: z.number().int().min(1).max(20000).nullable(),
    body: z.string().max(60_000).nullable(),
    externalUrl: z.string().trim().url().max(2000).startsWith("https://").nullable(),
    status: z.enum(["not-started", "drafting", "review", "final"]),
    dueDate: z.string().date().nullable(),
    sortOrder: z.number().int().min(0).max(999),
  })
  .partial()
  .strict();

const fromDocumentBody = z
  .object({
    studentId: uuid,
    documentId: uuid,
    essayKind: z.enum(["personal-statement", "supplement", "other"]).optional(),
    studentCollegeId: uuid.nullable().optional(),
    collegeSupplementId: uuid.nullable().optional(),
    title: trimmed(300).nullable().optional(),
    /** Attach the file to this essay row (a prompt's row, or a record with no file yet) instead of adding a row. */
    essayId: uuid.optional(),
  })
  .strict();

// Sheet bodies, snake_case like every registerCollection body. Every field can
// be cleared, so a cell edited back to empty saves as empty.
export const activityBody = z
  .object({
    category: trimmed(100).nullable(),
    grade_levels: z.array(z.enum(GRADES)).max(5),
    timing: z.array(z.enum(TIMINGS)).max(1),
    hours_per_week: z.number().min(0).max(168).nullable(),
    weeks_per_year: z.number().int().min(0).max(52).nullable(),
    continuing: z.boolean().nullable(),
    position: z.string().max(300).nullable(),
    organization: z.string().max(300).nullable(),
    description: z.string().max(2000).nullable(),
    uc_category: z.enum(UC_CATEGORIES).nullable(),
    uc_org_description: z.string().max(2000).nullable(),
    uc_description: z.string().max(2000).nullable(),
    sort_order: z.number().int().min(0).max(999),
  })
  .partial()
  .strict();

export const honorBody = z
  .object({
    name: z.string().trim().max(300).nullable().transform((v) => (v ? v : null)),
    grade_levels: z.array(z.enum(GRADES)).max(5),
    recognition_levels: z.array(z.enum(RECOGNITION)).max(4),
    uc_type: z.enum(["academic", "non-academic"]).nullable(),
    uc_level: z.enum(UC_LEVELS).nullable(),
    uc_criteria: z.string().max(2000).nullable(),
    uc_earned: z.string().max(2000).nullable(),
    sort_order: z.number().int().min(0).max(999),
  })
  .partial()
  .strict();

/** POST /application/activities/batch: up to 10 sheet rows for one student. */
export const activityBatchBody = z.object({ studentId: z.string().uuid(), rows: z.array(activityBody).min(1).max(10) }).strict();

/** DELETE /application/activities?studentId=&ids=a,b&onlyUnedited=true */
const activityBatchDeleteQuery = z
  .object({
    studentId: z.string().uuid(),
    ids: z.string().transform((s) => s.split(",").map((x) => x.trim())).pipe(z.array(z.string().uuid()).min(1).max(10)),
    onlyUnedited: z.enum(["true", "false"]).optional(),
  })
  .strict();

function capRows(table: "activities" | "awards") {
  return async (request: FastifyRequest, studentId: string, values: Row, action: "insert" | "update") => {
    // On the sheet the organization is the activity's name; older readers
    // (the AI brief, the profile) still read `name`, so keep the two together.
    if (table === "activities" && values.organization !== undefined) {
      const org = typeof values.organization === "string" ? values.organization.trim() : "";
      values.name = org ? org.slice(0, 300) : null;
    }
    if (action !== "insert") return;
    const { count, error } = await request.db
      .from(table)
      .select("id", { count: "exact", head: true })
      .eq("student_id", studentId);
    if (error) throw fromPostgrest(error);
    if ((count ?? 0) >= MAX_SHEET_ROWS) throw badRequest(`A sheet holds at most ${MAX_SHEET_ROWS} rows`);
  };
}

export default async function applicationRoutes(app: FastifyInstance) {
  // ==== College list ============================================================

  app.get(
    "/college-list",
    { preHandler: [app.authenticate, limit("application:college-list", 240, 60)] },
    async (request) => {
      const q = studentQuery.parse(request.query);
      const row = await readViewableStudent(request, studentInQuestion(request, q.studentId), LIST_READ());
      const board = row ? boardFrom(row) : await boardRows(request, await resolveStudentId(request, q.studentId, "view"));
      const fill = await fitFill(request);
      const [rows, recs] = await Promise.all([
        fill("student_colleges", board.rows),
        fill("student_college_recommendations", board.openRecs),
      ]);
      return {
        rows: rows.map((r) => toListCollege(r, board.counts, board.photos, board.logos)),
        recommendations: recs.map((r) =>
          toRecommendation({ ...r, recommended_by_name: board.names.get(String(r.recommended_by)) ?? null }, board.photos, board.logos)
        ),
      };
    }
  );

  app.post(
    "/college-list",
    { preHandler: [app.authenticate, limit("application:college-add", 120, 60)] },
    async (request, reply) => {
      const b = addCollegeBody.parse(request.body);
      if (!b.collegeId && !b.name) throw badRequest("Pick a school or type its name");
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const row = await addToList(request, studentId, {
        collegeId: b.collegeId,
        name: b.name,
        round: b.round,
        fit: b.fit,
        status: b.stage ? STAGE_STATUS[b.stage] : undefined,
        intendedMajor: b.intendedMajor,
      });
      return reply.code(201).send(await serializeOne(request, row));
    }
  );

  app.patch(
    "/college-list/:id",
    { preHandler: [app.authenticate, limit("application:college-update", 240, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = patchCollegeBody.parse(request.body);
      const current = await loadListRow(request, id);
      await resolveStudentId(request, String(current.student_id), "edit");
      if (isStudent(request) && (b.fit !== undefined || b.customDeadline !== undefined)) {
        throw forbidden("Your consultant sets fit and the consultant deadline");
      }

      const update: Row = {};
      if (b.round !== undefined) {
        update.round = b.round;
        // The date belongs to the round (lib/officialDeadlines.ts): the new round's official or curated date
        // fills in, and a date filled in for the old round goes when the new one has none. A school typed in by
        // hand has no dates on file, so its typed date stays.
        const college = (current.college ?? null) as Row | null;
        if (b.deadline === undefined && college) {
          const cycle = currentCycle();
          const official = await loadOfficialDeadlines(request.db, (college.id as string | null) ?? null, cycle, request.log);
          const next = deadlineAfterRoundChange(
            (current.deadline as string | null) ?? null,
            (current.round as string | null) ?? null,
            b.round,
            { official, curated: college.deadlines, cycle }
          );
          if (next !== undefined) update.deadline = next;
        }
      }
      if (b.fit !== undefined) update.fit = b.fit;
      if (b.status !== undefined) update.status = b.status;
      if (b.stage !== undefined) {
        // Dropping onto Applied keeps a decision already recorded.
        const now = String(current.status);
        if (!(b.stage === "applied" && (now === "submitted" || DECISIONS.has(now)))) {
          update.status = STAGE_STATUS[b.stage];
        }
      }
      if (b.deadline !== undefined) update.deadline = b.deadline;
      if (b.decisionDate !== undefined) update.decision_date = b.decisionDate;
      if (b.customDeadline !== undefined) update.custom_deadline = b.customDeadline;
      if (b.intendedMajor !== undefined) update.intended_major = b.intendedMajor;
      if (b.recsRequired !== undefined) update.recs_required = b.recsRequired;
      if (b.recsInHand !== undefined) update.recs_in_hand = b.recsInHand;
      if (b.testing !== undefined) update.testing = b.testing;
      if (b.applicationFeeCents !== undefined) update.application_fee_cents = b.applicationFeeCents;
      if (b.binding !== undefined) update.binding = b.binding;
      if (b.notes !== undefined) update.notes = b.notes;
      if (b.sortOrder !== undefined) update.sort_order = b.sortOrder;
      // The final choice is one of the schools that said yes.
      if (update.status === "enrolled" && !["accepted", "enrolled"].includes(String(current.status))) {
        throw conflict("Only a school that accepted you can be your final choice");
      }
      // "1 of 2 in hand" can't outlive a requirement lowered under it.
      const required = (update.recs_required ?? current.recs_required) as number | null;
      const inHand = (update.recs_in_hand ?? current.recs_in_hand) as number | null;
      if (inHand !== null && (required === null || inHand > required)) {
        if (b.recsInHand !== undefined) throw badRequest("Recommendations in hand can't exceed those required");
        update.recs_in_hand = required === null ? null : Math.min(inHand, required);
      }
      if (Object.keys(update).length === 0) return serializeOne(request, current);

      const { data, error } = await request.db
        .from("student_colleges")
        .update(update)
        .eq("id", id)
        .select(LIST_SELECT)
        .maybeSingle();
      if (error) throw (b.decisionDate !== undefined ? resultsUnavailable(error) : null) ?? fromPostgrest(error);
      if (!data) throw notFound("That school isn't on the list");
      return serializeOne(request, data as unknown as Row);
    }
  );

  app.delete(
    "/college-list/:id",
    { preHandler: [app.authenticate, limit("application:college-delete", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const current = await loadListRow(request, id);
      await resolveStudentId(request, String(current.student_id), "edit");
      const { data: gone, error } = await request.db.from("student_colleges").delete().eq("id", id).select("id");
      if (error) throw fromPostgrest(error);
      // Logged only when a row really went (RLS turns a refused delete into zero rows, not an error).
      if ((gone ?? []).length > 0) {
        void logChoice(request, {
          studentId: String(current.student_id),
          collegeId: (current.college_id as string | null) ?? null,
          action: "removed",
          source: "manual",
        });
      }
      return { deleted: true };
    }
  );

  // ---- Recommended column ---------------------------------------------------

  /** Counselor (or the College List Builder) puts a school in Recommended. */
  app.post(
    "/college-list/recommendations",
    { preHandler: [app.authenticate, limit("application:recommend", 120, 60)] },
    async (request, reply) => {
      const b = recommendBody.parse(request.body);
      if (isStudent(request)) throw forbidden("Your consultant recommends schools");
      const studentId = await resolveStudentId(request, b.studentId, "edit");

      let name = (b.name ?? "").trim();
      if (b.collegeId) {
        const { data } = await request.db.from("colleges").select("name").eq("id", b.collegeId).maybeSingle();
        if (!data) throw notFound("That college isn't in the catalog");
        name = String(data.name);
      }
      if (!name) throw badRequest("Name the school");

      const listed = await listRows(request, studentId);
      if (listed.some((r) => (b.collegeId && r.college_id === b.collegeId) || String(r.name).toLowerCase() === name.toLowerCase())) {
        throw conflict("That school is already on the list");
      }

      const { data: existing } = await request.db
        .from("student_college_recommendations")
        .select(CLIENT_COLUMNS.student_college_recommendations)
        .eq("student_id", studentId)
        .ilike("name", name.replace(/[%_\\]/g, (c) => `\\${c}`))
        .maybeSingle();
      if (existing) {
        const { data, error } = await request.db
          .from("student_college_recommendations")
          // `fit` isn't client-readable (20261230100001): a new tag replaces it, none keeps the stored one.
          .update({ status: "open", ...(b.fit ? { fit: b.fit } : {}), why: b.why ?? existing.why })
          .eq("id", existing.id)
          .select(CLIENT_COLUMNS.student_college_recommendations)
          .single();
        if (error) throw fromPostgrest(error);
        void logChoice(request, { studentId, collegeId: b.collegeId ?? null, action: "recommended", source: "manual" });
        const [withFit] = await (await fitFill(request))("student_college_recommendations", [data as unknown as Row]);
        return reply.code(200).send(toRecommendation(withFit!));
      }

      const { data, error } = await request.db
        .from("student_college_recommendations")
        .insert({
          student_id: studentId,
          college_id: b.collegeId ?? null,
          name,
          fit: b.fit ?? null,
          why: b.why ?? null,
          suggested_by: "counselor",
          recommended_by: request.auth.userId,
        })
        .select(CLIENT_COLUMNS.student_college_recommendations)
        .single();
      if (error) throw fromPostgrest(error);
      void logChoice(request, { studentId, collegeId: b.collegeId ?? null, action: "recommended", source: "manual" });
      const [withFit] = await (await fitFill(request))("student_college_recommendations", [data as unknown as Row]);
      return reply.code(201).send(toRecommendation(withFit!));
    }
  );

  app.patch(
    "/college-list/recommendations/:id",
    { preHandler: [app.authenticate, limit("application:recommend-update", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = z
        .object({ status: z.enum(["open", "dismissed"]).optional(), fit: z.enum(FITS).nullable().optional() })
        .strict()
        .parse(request.body);
      if (isStudent(request)) throw forbidden("Your consultant manages recommendations");
      const { data: rec } = await request.db.from("student_college_recommendations").select("student_id").eq("id", id).maybeSingle();
      if (!rec) throw notFound();
      await resolveStudentId(request, String(rec.student_id), "edit");
      const update: Row = {};
      if (b.status !== undefined) update.status = b.status;
      if (b.fit !== undefined) update.fit = b.fit;
      const { data, error } = await request.db
        .from("student_college_recommendations")
        .update(update)
        .eq("id", id)
        .select(CLIENT_COLUMNS.student_college_recommendations)
        .single();
      if (error) throw fromPostgrest(error);
      const [withFit] = await (await fitFill(request))("student_college_recommendations", [data as unknown as Row]);
      return toRecommendation(withFit!);
    }
  );

  /** Drag from Recommended onto the board: the school joins the list. */
  app.post(
    "/college-list/recommendations/:id/accept",
    { preHandler: [app.authenticate, limit("application:recommend-accept", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = z
        .object({ stage: z.enum(STAGES).optional(), intendedMajor: trimmed(200).nullable().optional() })
        .strict()
        .parse(request.body ?? {});
      const { data: read } = await request.db.from("student_college_recommendations").select(CLIENT_COLUMNS.student_college_recommendations).eq("id", id).maybeSingle();
      if (!read) throw notFound();
      const studentId = await resolveStudentId(request, String((read as Row).student_id), "edit");
      if (isStudent(request)) throw forbidden("Your consultant manages recommendations");
      const [rec] = await (await fitFill(request))("student_college_recommendations", [read as unknown as Row]);
      if (!rec) throw notFound();

      const row = await addToList(request, studentId, {
        collegeId: (rec.college_id as string | null) ?? null,
        name: String(rec.name),
        fit: (rec.fit as (typeof FITS)[number] | null) ?? null,
        status: STAGE_STATUS[b.stage ?? "interested"],
        intendedMajor: b.intendedMajor ?? null,
      });
      await request.db.from("student_college_recommendations").update({ status: "added" }).eq("id", id);
      return serializeOne(request, row);
    }
  );

  // ==== Essays =================================================================

  app.get(
    "/essays",
    { preHandler: [app.authenticate, limit("application:essays", 240, 60)] },
    async (request) => {
      const q = studentQuery.parse(request.query);
      const cycle = currentCycle();
      const row = await readViewableStudent(request, studentInQuestion(request, q.studentId), ESSAYS_READ);
      const page = row
        ? await essaysFrom(request, row, cycle)
        : await essayRows(request, await resolveStudentId(request, q.studentId, "view"), cycle);
      return {
        cycle,
        colleges: page.colleges.map((r) => toEssayCollege(r)),
        essays: page.essays.map((r) => essayDto(request, r)),
        prompts: page.prompts.map((r) => toSupplementPrompt(r)),
        docs: page.docs.map((r) => ({
          ...toSupplementDoc(r, cycle),
          ownedByMe: r.owner_id === request.auth.userId,
        })),
        /**
         * How the Supplements open (lib/supplementLayout.ts): the counselor's
         * choice, and whether every supplement comes from one document (then
         * the page opens Combined unless a choice was made).
         */
        supplementLayout: {
          preferred: page.layout,
          oneDocument: detectOneDocument(page.essays),
        },
      };
    }
  );

  /**
   * The counselor picks how a student's Supplements are laid out: "per-school"
   * or "combined", or null to go back to the automatic choice. Stored per
   * student in `profiles.profile.supplementsLayout` (no migration). The
   * counselor's call: a student sees it but doesn't set it.
   */
  app.put(
    "/supplements-layout",
    { preHandler: [app.authenticate, limit("application:supplements-layout", 60, 60)] },
    async (request) => {
      if (isStudent(request)) throw forbidden("Your consultant chooses how supplements are laid out");
      const b = z
        .object({ studentId: uuid, layout: z.enum(SUPPLEMENT_LAYOUTS).nullable() })
        .strict()
        .parse(request.body);
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const read = await request.db.from("profiles").select("profile").eq("id", studentId).maybeSingle<{ profile: unknown }>();
      if (read.error) throw fromPostgrest(read.error);
      if (!read.data) throw notFound("That student isn't on your roster");
      const base = read.data.profile && typeof read.data.profile === "object" && !Array.isArray(read.data.profile)
        ? { ...(read.data.profile as Row) }
        : {};
      delete base[LAYOUT_PROFILE_KEY];
      const { merged, tooLarge } = mergeProfile(base, b.layout ? { [LAYOUT_PROFILE_KEY]: b.layout } : {});
      if (tooLarge) throw badRequest("Profile is too large");
      const { data, error } = await request.db.from("profiles").update({ profile: merged }).eq("id", studentId).select("id").maybeSingle();
      if (isProfileTooLarge(error)) throw badRequest("Profile is too large");
      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("That student isn't on your roster");
      return { preferred: b.layout };
    }
  );

  /**
   * The Combined layout's text: each supplement row's own text, or, for one
   * document filed on several prompts, that prompt's part of it (cut at the
   * prompts' own lines, lib/supplementLayout.ts). Read-only, the student's
   * words only; nothing is written or rewritten.
   */
  app.get(
    "/supplements/combined",
    { preHandler: [app.authenticate, limit("application:supplements-combined", 60, 60)] },
    async (request) => {
      const q = studentQuery.parse(request.query);
      const studentId = await resolveStudentId(request, q.studentId, "view");
      const { data, error } = await request.db
        .from("essays")
        .select("id, essay_kind, student_college_id, document_id, supplement_doc_id, external_url, body, prompt, document:documents(external_web_url, filename), supplement_doc:supplement_docs(web_url)")
        .eq("student_id", studentId)
        .eq("essay_kind", "supplement")
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true })
        .limit(300);
      if (error) throw fromPostgrest(error);
      return { sections: combinedSections((data ?? []) as Row[]) };
    }
  );

  /** Defaults an essay takes from its prompt, its school, or its kind. */
  async function essayDefaults(
    request: FastifyRequest,
    studentId: string,
    input: { essayKind?: string; collegeSupplementId?: string | null; studentCollegeId?: string | null }
  ): Promise<Row> {
    const out: Row = {};
    if (input.essayKind === "personal-statement") {
      out.title = "Personal Statement";
      out.word_limit = 650;
      out.school = null;
      out.student_college_id = null;
    }
    let collegeId: string | null = null;
    if (input.collegeSupplementId) {
      const { data } = await request.db
        .from("college_supplements")
        .select("id, college_id, title, prompt, word_limit")
        .eq("id", input.collegeSupplementId)
        .maybeSingle();
      if (!data) throw notFound("That prompt isn't in the catalog");
      out.title = data.title;
      out.prompt = data.prompt;
      out.word_limit = data.word_limit;
      collegeId = String(data.college_id);
    }
    let listRow: Row | null = null;
    if (input.studentCollegeId) {
      const { data } = await request.db
        .from("student_colleges")
        .select("id, name, college_id, student_id")
        .eq("id", input.studentCollegeId)
        .maybeSingle();
      if (!data || data.student_id !== studentId) throw badRequest("That school is not on this student's list");
      listRow = data as Row;
    } else if (collegeId) {
      const { data } = await request.db
        .from("student_colleges")
        .select("id, name, college_id")
        .eq("student_id", studentId)
        .eq("college_id", collegeId)
        .maybeSingle();
      listRow = (data as Row | null) ?? null;
    }
    if (listRow) {
      out.student_college_id = listRow.id;
      out.school = listRow.name;
    }
    return out;
  }

  app.post(
    "/essays",
    { preHandler: [app.authenticate, limit("application:essay-create", 120, 60)] },
    async (request, reply) => {
      const b = essayCreateBody.parse(request.body);
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const defaults = await essayDefaults(request, studentId, b);
      const insert: Row = {
        student_id: studentId,
        essay_kind: b.essayKind ?? "supplement",
        ...defaults,
        college_supplement_id: b.collegeSupplementId ?? null,
      };
      if (b.title) insert.title = b.title;
      if (!insert.title) insert.title = "Untitled essay";
      if (b.prompt !== undefined && b.prompt !== null) insert.prompt = b.prompt;
      if (b.wordLimit !== undefined) insert.word_limit = b.wordLimit ?? insert.word_limit ?? null;
      if (insert.word_limit == null && insert.essay_kind === "supplement") insert.word_limit = 350;
      if (b.body !== undefined) insert.body = b.body;
      if (b.externalUrl !== undefined) insert.external_url = b.externalUrl;
      if (b.status) insert.status = b.status;
      if (b.dueDate !== undefined) insert.due_date = b.dueDate;

      const { data, error } = await request.db.from("essays").insert(insert).select(ESSAY_SELECT).single();
      if (error) throw fromPostgrest(error);
      await logEssayProgress(request, studentId, data as Row, "insert");
      if (essayBodyChanged(null, insert.body as string | null | undefined)) void noticeEssayEdit(request, studentId, String((data as Row).id));
      return reply.code(201).send(essayDto(request, data as Row));
    }
  );

  app.patch(
    "/essays/:id",
    { preHandler: [app.authenticate, limit("application:essay-update", 240, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = essayPatchBody.parse(request.body);
      // The body is read only to tell the counselor it changed (lib/essayNotice.ts); it is never logged.
      const { data: current, error: readError } = await request.db
        .from("essays")
        .select(b.body !== undefined ? "student_id, body, external_url" : "student_id, external_url")
        .eq("id", id)
        .maybeSingle<Row>();
      if (readError) throw fromPostgrest(readError);
      if (!current) throw notFound();
      const studentId = await resolveStudentId(request, String(current.student_id), "edit");

      const update: Row = {};
      if (b.essayKind !== undefined) update.essay_kind = b.essayKind;
      if (b.title !== undefined) update.title = b.title || "Untitled essay";
      if (b.prompt !== undefined) update.prompt = b.prompt;
      if (b.studentCollegeId !== undefined) {
        Object.assign(update, b.studentCollegeId ? await essayDefaults(request, studentId, { studentCollegeId: b.studentCollegeId }) : { student_college_id: null, school: null });
      }
      if (b.wordLimit !== undefined) update.word_limit = b.wordLimit;
      if (b.body !== undefined) {
        update.body = b.body;
        update.text_status = "read";
      }
      if (b.externalUrl !== undefined) update.external_url = b.externalUrl;
      // A different Doc: the old Doc's text and count go, and the row reads "not read yet" until the new one is read
      // (just below, when the caller may read it). Removing the link keeps the text, so typed work isn't lost.
      const relinked = Boolean(b.externalUrl) && b.externalUrl !== current.external_url && b.body === undefined;
      if (relinked) Object.assign(update, { body: "", text_status: "pending", text_synced_at: null });
      if (b.status !== undefined) update.status = b.status;
      if (b.dueDate !== undefined) update.due_date = b.dueDate;
      if (b.sortOrder !== undefined) update.sort_order = b.sortOrder;

      const { data: saved, error } = await request.db.from("essays").update(update).eq("id", id).select(ESSAY_SELECT).maybeSingle();
      if (error) throw fromPostgrest(error);
      if (!saved) throw notFound();
      let data = saved as Row;
      if (relinked) {
        // Best effort: a Doc the caller can't read yet stays "not read yet" and Essays offers to pick it.
        const r = await readLinkedEssay(request, data, { select: ESSAY_SELECT }).catch(() => null);
        if (r?.ok && r.row) data = r.row;
      }
      if (b.body !== undefined) {
        await logEssayProgress(request, studentId, data as Row, "update");
        if (essayBodyChanged(current.body as string | null, b.body)) void noticeEssayEdit(request, studentId, id);
      }
      return essayDto(request, data as Row);
    }
  );

  /** Takes the essay off the student's list; a file it came from stays in Files. */
  app.delete(
    "/essays/:id",
    { preHandler: [app.authenticate, limit("application:essay-delete", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { data: current } = await request.db.from("essays").select("student_id").eq("id", id).maybeSingle();
      if (!current) throw notFound();
      await resolveStudentId(request, String(current.student_id), "edit");
      const { error } = await request.db.from("essays").delete().eq("id", id);
      if (error) throw fromPostgrest(error);
      return { deleted: true };
    }
  );

  /**
   * File a document already in Files (an upload or a Drive / OneDrive import)
   * as an essay, counted from its own text.
   */
  app.post(
    "/essays/from-document",
    { preHandler: [app.authenticate, limit("application:essay-from-document", 60, 60)] },
    async (request, reply) => {
      const b = fromDocumentBody.parse(request.body);
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const { data: doc, error: docError } = await request.db
        .from("documents")
        .select("*")
        .eq("id", b.documentId)
        .maybeSingle();
      if (docError) throw fromPostgrest(docError);
      if (!doc || doc.student_id !== studentId) throw notFound("That document isn't filed to this student");
      // An unconfirmed Drive pick's text must not reach an essay body (which AI features read).
      if (doc.kind_confirmed === false) throw new HttpError(409, "Choose a type for this file first.", "document_unconfirmed");

      let text: string | null = null;
      const parsed = (doc.parsed_data ?? {}) as Row;
      if (typeof parsed.text === "string" && parsed.text.trim()) {
        text = parsed.text;
      } else if (doc.external_provider === "google" && doc.external_file_id && doc.owner_id === request.auth.userId) {
        const file = await getRemoteFile(request.auth.userId, "google", String(doc.external_file_id), null, request.log).catch(() => null);
        text = file ? await exportGoogleDocText(request.auth.userId, file, request.log).catch(() => null) : null;
      }
      // A format it can't read stays unreadable without a download; the
      // download itself stops past the cap (documents.size_bytes is the
      // client's word). A PDF is read in the capped worker (lib/pdfText.ts).
      if (text === null) text = await readStoredText(request, doc as Row);

      // Only the essay counts: AxIS finds where it starts and ends among a
      // title, the prompt and notes, and code takes that verbatim slice.
      // Under the document rules (a confirmed file the AI may read) and the
      // practice's document-reading switch (runStructured checks it).
      let current: Row | null = null;
      if (b.essayId) {
        const { data, error: curError } = await request.db
          .from("essays")
          .select("id, student_id, essay_kind, body, prompt")
          .eq("id", b.essayId)
          .maybeSingle();
        if (curError) throw fromPostgrest(curError);
        if (!data || data.student_id !== studentId) throw notFound("That essay isn't on this student's list");
        current = data as Row;
      }
      // Materials (a resume, a portfolio: essay_kind "other") are counted whole.
      const kind = current ? String(current.essay_kind ?? "supplement") : (b.essayKind ?? "supplement");
      if (text && kind !== "other") {
        const aiAllowed = documentReadableForTask(toAiDoc(doc as Row), true).allowed;
        text = (await essayOnly(request, studentId, text, { aiAllowed, prompt: current ? (current.prompt as string | null) : null })).text;
      }

      if (b.essayId) {
        const update: Row = {
          document_id: b.documentId,
          external_url: null,
          body: text ?? "",
          text_status: text === null ? "unreadable" : "read",
          text_synced_at: new Date().toISOString(),
          status: text ? "drafting" : "not-started",
        };
        if (b.title) update.title = b.title;
        const { data, error } = await request.db.from("essays").update(update).eq("id", b.essayId).select(ESSAY_SELECT).maybeSingle();
        if (error) throw fromPostgrest(error);
        if (!data) throw notFound();
        await logEssayProgress(request, studentId, data as Row, "update");
        if (essayBodyChanged(current?.body as string | null, update.body as string)) void noticeEssayEdit(request, studentId, b.essayId);
        return reply.code(200).send(essayDto(request, data as Row));
      }

      const defaults = await essayDefaults(request, studentId, {
        essayKind: b.essayKind,
        collegeSupplementId: b.collegeSupplementId,
        studentCollegeId: b.studentCollegeId,
      });
      const insert: Row = {
        student_id: studentId,
        essay_kind: b.essayKind ?? "supplement",
        ...defaults,
        college_supplement_id: b.collegeSupplementId ?? null,
        document_id: b.documentId,
        title: b.title || defaults.title || String(doc.title ?? doc.filename ?? "Essay").replace(/\.[^.]+$/, ""),
        body: text ?? "",
        text_status: text === null ? "unreadable" : "read",
        text_synced_at: new Date().toISOString(),
        status: text ? "drafting" : "not-started",
      };
      if (insert.word_limit == null && insert.essay_kind === "supplement") insert.word_limit = 350;

      const { data, error } = await request.db.from("essays").insert(insert).select(ESSAY_SELECT).single();
      if (error) throw fromPostgrest(error);
      await logEssayProgress(request, studentId, data as Row, "insert");
      if (essayBodyChanged(null, insert.body as string)) void noticeEssayEdit(request, studentId, String((data as Row).id));
      return reply.code(201).send(essayDto(request, data as Row));
    }
  );

  /**
   * Re-read the Docs behind a student's essays, so every word count counts the
   * words in the document. Reads only with the caller's own grant: the
   * supplement Docs they created, and linked Docs they picked. A linked Doc
   * is read only when the counselor picked it; an unpicked one is reported in
   * `notPicked` so the app can offer "Pick this Doc to keep it in sync".
   */
  app.post(
    "/essays/sync",
    { preHandler: [app.authenticate, limit("application:essays-sync", 20, 60)] },
    async (request) => {
      const b = z.object({ studentId: uuid }).strict().parse(request.body);
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const me = request.auth.userId;
      const now = new Date().toISOString();
      let updated = 0;
      const failed: string[] = [];
      const notPicked: string[] = [];

      const { data: docs } = await request.db
        .from("supplement_docs")
        .select("*")
        .eq("student_id", studentId)
        .eq("owner_id", me)
        .limit(25);
      const { data: essays } = await request.db
        .from("essays")
        .select(`id, body, college_supplement_id, ${ESSAY_TEXT_COLUMNS}`)
        .eq("student_id", studentId)
        .limit(300);
      // Essays filed from a Doc the caller picked in Drive, read again when the Doc changed (lib/essayText.ts).
      const pickedIds = [...new Set((essays ?? []).map((e) => e.document_id).filter((id): id is string => typeof id === "string"))];
      const { data: pickedDocs } = pickedIds.length
        ? await request.db
            .from("documents")
            .select("id, student_id, owner_id, external_provider, external_file_id, external_drive_id, kind_confirmed, available_to_llm, kind, ai_access, ferpa_waived")
            .in("id", pickedIds.slice(0, 300))
            .eq("owner_id", me)
            .eq("external_provider", "google")
        : { data: [] as Row[] };

      const jobs: (() => Promise<void>)[] = [];
      for (const d of docs ?? []) {
        jobs.push(async () => {
          const text = await exportDocText(me, String(d.external_file_id), request.log).catch((err: unknown) => {
            request.log.warn({ err: serializeErr(err) }, "supplement doc export threw");
            return null;
          });
          if (text === null) {
            failed.push(String(d.college_name));
            return;
          }
          const mine = (essays ?? []).filter((e) => e.supplement_doc_id === d.id);
          const prompts: DocPrompt[] = mine.map((e) => ({ title: "", prompt: String(e.prompt ?? ""), wordLimit: null }));
          const answers = splitAnswers(text, prompts);
          for (let i = 0; i < mine.length; i++) {
            const answer = answers[i];
            if (answer == null || answer === (mine[i]!.body ?? "")) continue;
            const { error } = await request.db
              .from("essays")
              .update({ body: answer, text_status: "read", text_synced_at: now, status: answer ? "drafting" : "not-started" })
              .eq("id", mine[i]!.id);
            if (!error) updated++;
          }
          await request.db.from("supplement_docs").update({ text_synced_at: now }).eq("id", d.id);
        });
      }
      // A pasted Google Doc link, read only with the grant of whoever linked it (lib/essayText.ts, which a
      // Narrative Coherence run uses too). A first read is stamped even when the Doc is empty, so the row
      // stops reading as "not read yet".
      for (const e of (essays ?? []).filter((x) => "fileId" in linkedGoogleDoc(x, me)).slice(0, 25)) {
        jobs.push(async () => {
          const r = await readLinkedEssay(request, e, { now });
          if (!r.ok) {
            if (r.reason === "not-picked") notPicked.push(String(e.id));
            else failed.push(String(e.id));
            return;
          }
          if (r.row) updated++;
        });
      }

      const docById = new Map((pickedDocs ?? []).map((d) => [String(d.id), d as Row]));
      for (const e of (essays ?? []).filter((x) => docById.has(String(x.document_id))).slice(0, 25)) {
        jobs.push(async () => {
          const r = await readPickedEssay(request, e as Row, docById.get(String(e.document_id))!, { now });
          if (!r.ok) {
            if (r.reason !== "skip") failed.push(String(e.id));
            return;
          }
          if (r.row) updated++;
        });
      }

      // Four at a time, like lib/liveDocuments.ts: polite to the provider.
      for (let i = 0; i < jobs.length; i += 4) {
        await Promise.all(
          jobs.slice(i, i + 4).map((job) =>
            job().catch((err: unknown) => request.log.warn({ err: serializeErr(err) }, "essay sync job failed"))
          )
        );
      }

      const { data: fresh, error } = await request.db
        .from("essays")
        .select(ESSAY_SELECT)
        .eq("student_id", studentId)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true })
        .limit(300);
      if (error) throw fromPostgrest(error);
      return {
        updated,
        failed: failed.length,
        notPicked,
        essays: (fresh ?? []).map((r) => essayDto(request, r as Row)),
      };
    }
  );

  /**
   * "+ Add essay" on a school with nothing on file: one Google Doc for that
   * school, every prompt in it, shared with the student; and one essay row per
   * prompt pointing at it. Without Google connected the route answers 409
   * with the reason, and the app files the essays as records instead
   * (POST /essays per prompt, optionally with a link).
   */
  app.post(
    "/supplement-docs",
    { preHandler: [app.authenticate, limit("application:supplement-doc", 30, 60)] },
    async (request, reply) => {
      const b = z.object({ studentId: uuid, studentCollegeId: uuid }).strict().parse(request.body);
      if (isStudent(request)) throw forbidden("Your consultant creates the supplement Docs");
      const studentId = await resolveStudentId(request, b.studentId, "edit");
      const cycle = currentCycle();

      const list = await loadListRow(request, b.studentCollegeId);
      if (list.student_id !== studentId) throw badRequest("That school is not on this student's list");
      const collegeName = String(list.name);

      const { data: existing } = await request.db
        .from("supplement_docs")
        .select("*")
        .eq("student_id", studentId)
        .eq("admission_cycle", cycle)
        .ilike("college_name", collegeName.replace(/[%_\\]/g, (c) => `\\${c}`))
        .maybeSingle();
      if (existing) throw conflict("That school's Doc already exists");

      const { data: prompts } = list.college_id
        ? await request.db
            .from("college_supplements")
            .select("*")
            .eq("college_id", String(list.college_id))
            .eq("admission_cycle", cycle)
            .order("sort_order")
        : { data: [] as Row[] };
      const docPrompts: DocPrompt[] = (prompts ?? []).map((p) => ({
        title: String(p.title),
        prompt: String(p.prompt),
        wordLimit: (p.word_limit as number | null) ?? null,
      }));

      const contact = await studentContact(request, studentId);
      const title = docTitle(contact.name, collegeName, cycle);
      const created = await createSupplementDoc(
        request.auth.userId,
        { title, prompts: docPrompts, shareWith: contact.email },
        request.log
      );

      const { data: doc, error } = await request.db
        .from("supplement_docs")
        .insert({
          student_id: studentId,
          student_college_id: list.id,
          college_id: list.college_id ?? null,
          college_name: collegeName,
          admission_cycle: cycle,
          title,
          owner_id: request.auth.userId,
          external_file_id: created.fileId,
          web_url: created.webUrl,
          shared_with: created.shareStatus === "shared" ? contact.email : null,
          share_status: created.shareStatus,
          prompts: docPrompts,
        })
        .select("*")
        .single();
      if (error) throw fromPostgrest(error);

      // One row per prompt; a school with no prompts on file gets one row for
      // the Doc itself, so the school still shows something to open.
      const rows: Row[] = (prompts ?? []).length > 0
        ? (prompts ?? []).map((p, i) => ({
            student_id: studentId,
            essay_kind: "supplement",
            title: p.title,
            prompt: p.prompt,
            word_limit: p.word_limit,
            school: collegeName,
            student_college_id: list.id,
            college_supplement_id: p.id,
            supplement_doc_id: doc.id,
            body: "",
            sort_order: i,
          }))
        : [{
            student_id: studentId,
            essay_kind: "supplement",
            title: `${collegeName} supplements`,
            school: collegeName,
            student_college_id: list.id,
            supplement_doc_id: doc.id,
            word_limit: 350,
            body: "",
          }];
      const ins = await request.db.from("essays").insert(rows).select(ESSAY_SELECT);
      if (ins.error) throw fromPostgrest(ins.error);

      return reply.code(201).send({
        doc: { ...toSupplementDoc(doc as Row, cycle), ownedByMe: true },
        essays: (ins.data ?? []).map((r) => essayDto(request, r as Row)),
      });
    }
  );

  // ==== Activities and Awards & Honors sheets ==================================

  app.get(
    "/sheets",
    { preHandler: [app.authenticate, limit("application:sheets", 240, 60)] },
    async (request) => {
      const q = studentQuery.parse(request.query);
      const about = studentInQuestion(request, q.studentId);
      const [row, ownFills] = await Promise.all([
        readViewableStudent(request, about, SHEETS_READ),
        about ? loadIntakeFills(request.db, about, request.log) : Promise.resolve([]),
      ]);
      const { activities, honors, fills } = row
        ? { activities: many(row.activities), honors: many(row.honors), fills: ownFills }
        : await sheetRows(request, await resolveStudentId(request, q.studentId, "view"));
      const fromQActivities = questionnaireRowIds(fills, "activities");
      const fromQHonors = questionnaireRowIds(fills, "awards");
      return {
        activities: activities.map((r) => toSheetActivity(r, { fromQuestionnaire: fromQActivities.has(String(r.id)) })),
        honors: honors.map((r) => toSheetHonor(r, { fromQuestionnaire: fromQHonors.has(String(r.id)) })),
      };
    }
  );

  registerCollection(app, {
    path: "activities",
    table: "activities",
    body: activityBody,
    toDto: toSheetActivity,
    beforeWrite: capRows("activities"),
    idempotent: true,
  });

  // An activity list in the student's Files, offered to this sheet (lib/activityListImport.ts): proposed rows
  // only, nothing stored. A spreadsheet with the Common App's columns is read without a model; any other file goes
  // to AxIS (Profile Updates' reader, its usual gates). The counselor adds each row they confirm (POST
  // /activities, or /activities/batch); the student files theirs through Profile Updates.
  app.post(
    "/activities/from-document",
    { preHandler: [app.authenticate, limit("activities:from-document", 20, 60)] },
    async (request) => {
      const b = z.object({ studentId: uuid.optional(), documentId: uuid }).strict().parse(request.body);
      const student = await resolveStudentId(request, b.studentId, "edit");
      return activityProposalsFromDocument(request, student, b.documentId);
    }
  );

  // Several rows at once, each answered on its own (an AxIS card with a row per activity): a row the cap or the
  // database refuses fails alone and the rest still save. Rows go in order, so the cap counts the earlier ones.
  app.post("/activities/batch", { preHandler: [app.authenticate, limit("activities:batch", 60, 60)] }, async (request) => {
    const { studentId, rows } = activityBatchBody.parse(request.body);
    const student = await resolveStudentId(request, studentId, "edit");
    const cap = capRows("activities");
    const results: ({ ok: true; id: string } | { ok: false; message: string })[] = [];
    for (const row of rows) {
      try {
        const values: Row = { ...row };
        await cap(request, student, values, "insert");
        const { data, error } = await request.db.from("activities").insert({ ...values, student_id: student }).select("id").single();
        if (error) throw fromPostgrest(error);
        results.push({ ok: true, id: String((data as Row).id) });
      } catch (err) {
        // Earlier rows are already saved: a failure is this row's answer, never the whole request's.
        if (!(err instanceof HttpError && err.statusCode < 500)) request.log.error({ err: serializeErr(err) }, "activity batch row failed");
        results.push({ ok: false, message: err instanceof HttpError && err.statusCode < 500 ? err.message : "That row couldn't be saved right now." });
      }
    }
    return { results };
  });

  // An uploaded activity list becomes Activities rows: the same reading as /activities/from-document, but what the
  // sheet doesn't hold is WRITTEN (source 'ai', capped at 30 rows, nothing existing changed). The app calls it after
  // an upload filed as an activity list.
  app.post(
    "/activities/import-from-document",
    { preHandler: [app.authenticate, limit("activities:import-document", 20, 3600, "That's a lot of activity lists. Try again in an hour.")] },
    async (request) => {
      const b = z.object({ studentId: uuid.optional(), documentId: uuid }).strict().parse(request.body);
      const student = await resolveStudentId(request, b.studentId, "edit");
      return importActivitiesFromDocument(request, student, b.documentId);
    }
  );

  // Several of a student's rows at once (the Undo of a batch card). With onlyUnedited, a row changed since it was
  // saved (its updated_at moved past created_at) is kept and listed, so an Undo never throws away an edit.
  app.delete("/activities", { preHandler: [app.authenticate, limit("activities:batch-delete", 60, 60)] }, async (request) => {
    const q = activityBatchDeleteQuery.parse(request.query);
    const student = await resolveStudentId(request, q.studentId, "edit");
    const { data, error } = await request.db
      .from("activities")
      .select("id, organization, created_at, updated_at")
      .eq("student_id", student)
      .in("id", q.ids);
    if (error) throw fromPostgrest(error);
    const found = (data ?? []) as Row[];
    const edited = (r: Row) => q.onlyUnedited === "true" && String(r.updated_at) !== String(r.created_at);
    const skipped = found.filter(edited).map((r) => ({ id: String(r.id), organization: typeof r.organization === "string" ? r.organization : null }));
    const ids = found.filter((r) => !edited(r)).map((r) => String(r.id));
    if (!ids.length) return { deleted: 0, skipped };
    const del = await request.db.from("activities").delete().eq("student_id", student).in("id", ids).select("id");
    if (del.error) throw fromPostgrest(del.error);
    return { deleted: (del.data ?? []).length, skipped };
  });
  registerCollection(app, {
    path: "honors",
    table: "awards",
    body: honorBody,
    toDto: toSheetHonor,
    beforeWrite: capRows("awards"),
    idempotent: true,
  });
}
