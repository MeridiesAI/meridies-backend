/**
 * List builder v2, phase 3: the student form, its private answers, a practice's notes on a college, the major search
 * and the counselor's "students see labels" switch (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, with its
 * "Changes after review"). Registered twice: `studentListFormRoutes` under /students, `collegeListV2Routes` under
 * /colleges.
 *
 *   GET  /students/:id/list-form            the ordinary answers + home state (the student, their counselor, collaborators)
 *   PUT  /students/:id/list-form            save them (the student, their counselor, write collaborators)
 *   GET  /students/:id/list-form/private    SENSITIVE: income range + support services (the student and their PRIMARY
 *   PUT  /students/:id/list-form/private    counselor only; anyone else 403, never the data). Never logged.
 *
 *   GET    /colleges/majors/search?q=       CIP majors, broad families and tracks (counselor, student)
 *   GET    /colleges/counselor-notes?collegeIds=a,b    the caller's practice's notes (counselor)
 *   GET    /colleges/:id/counselor-note     the practice's note on one college, or null (counselor)
 *   PUT    /colleges/:id/counselor-note     write it: one note per practice per college (counselor)
 *   DELETE /colleges/:id/counselor-note
 *   GET    /colleges/list-builder/settings  { studentsSeeLabels } (counselor, their own)
 *   PUT    /colleges/list-builder/settings
 *
 * Every read and write runs on the caller's own client (`request.db`), so RLS is the backstop under each check here.
 * Tables (20261222000002/3, 20261229810001/2) degrade to 503 `list_form_unavailable` while missing.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { isSchemaMissing } from "../lib/axis/failsafe.js";
import { loadWorkspace } from "../lib/crm.js";
import { forbidden, fromPostgrest, HttpError, notFound } from "../lib/errors.js";
import { requireRole, requireRoleIn, resolveStudentId } from "../lib/guards.js";
import { limit } from "../lib/limits.js";
import { assertNoSensitive } from "../lib/listPrivacy.js";
import { LABELS_COLUMN } from "../lib/listV2Labels.js";
import { INCOME_OPTIONS, listFormAnswersSchema, parseFormAnswers, parsePrivateAnswers, SUPPORT_OPTIONS } from "../lib/listV2Form.js";
import { PARAM_FEATURE_KEYS } from "../lib/listV2Params.js";
import { searchMajors } from "../lib/majorSearch.js";

type Row = Record<string, unknown>;

const idParam = z.object({ id: z.string().uuid() }).strict();
const unavailable = () => new HttpError(503, "The list form isn't switched on yet", "list_form_unavailable");
const fail = (error: { code?: string; message?: string }) => (isSchemaMissing(error) ? unavailable() : fromPostgrest(error));

/** Save the ordinary answers. `homeState` omitted keeps the stored one; null clears it. */
export const listFormBody = z
  .object({
    answers: listFormAnswersSchema,
    homeState: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
  })
  .strict();

export const privateAnswersBody = z
  .object({
    incomeBand: z.enum(INCOME_OPTIONS).nullable(),
    supportServices: z.array(z.enum(SUPPORT_OPTIONS)).max(SUPPORT_OPTIONS.length),
  })
  .strict();

export const NOTE_TAGS = ["strong_program", "weak_program", "great_aid", "poor_aid", "good_support", "culture_fit", "culture_mismatch", "other"] as const;

export const counselorNoteBody = z
  .object({
    tag: z.enum(NOTE_TAGS),
    note: z.string().trim().min(1).max(500),
    /** Optionally a 0-1 value for one attribute the list builder scores (lib/listV2Params.ts PARAM_FEATURE_KEYS). */
    featureKey: z.string().refine((k) => PARAM_FEATURE_KEYS.includes(k), "Unknown attribute").nullable().optional(),
    value: z.number().min(0).max(1).nullable().optional(),
  })
  .strict()
  .refine((b) => (b.featureKey == null) === (b.value == null), { message: "featureKey and value go together", path: ["value"] });

const formDto = (row: Row | null) => {
  const raw = row?.answers;
  const parsed = listFormAnswersSchema.safeParse(raw);
  const usable = parseFormAnswers(raw);
  return {
    answers: parsed.success ? parsed.data : null,
    homeState: typeof row?.home_state === "string" ? row.home_state : null,
    /** False when nothing is saved or the stored answers no longer read as a form (the list builder then uses the card sort). */
    usable: usable !== null,
    updatedAt: typeof row?.updated_at === "string" ? row.updated_at : null,
  };
};

/** Select first, then update or insert: an upsert would name student_id in its UPDATE, which has no client grant. */
async function saveByStudent(request: FastifyRequest, table: string, studentId: string, values: Row, select: string): Promise<Row> {
  const existing = await request.db.from(table).select("student_id").eq("student_id", studentId).maybeSingle();
  if (existing.error) throw fail(existing.error);
  const update = () => request.db.from(table).update(values).eq("student_id", studentId).select(select).single();
  if (existing.data) {
    const { data, error } = await update();
    if (error) throw fail(error);
    return data as unknown as Row;
  }
  const ins = await request.db.from(table).insert({ student_id: studentId, ...values }).select(select).single();
  if (ins.error?.code === "23505") {
    const { data, error } = await update();
    if (error) throw fail(error);
    return data as unknown as Row;
  }
  if (ins.error) throw fail(ins.error);
  return ins.data as unknown as Row;
}

/** The sensitive answers are the student's and their primary counselor's alone (spec must-fix 6). */
async function assertPrivateAccess(request: FastifyRequest, studentId: string): Promise<void> {
  if (request.profile.role === "student") {
    if (studentId !== request.auth.userId) throw forbidden("You can only access your own answers");
    return;
  }
  if (request.profile.role !== "counselor") throw forbidden();
  await resolveStudentId(request, studentId, "view");
  const { data, error } = await request.db.from("profiles").select("counselor_id").eq("id", studentId).maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!data) throw notFound("Student not found");
  if ((data as Row).counselor_id !== request.auth.userId) {
    throw new HttpError(403, "Only the student and their own consultant can see these answers", "private_answers_primary_only");
  }
}

const PRIVATE_SELECT = "income_band, support_services, updated_at";
const privateDto = (row: Row | null) => ({ ...parsePrivateAnswers(row), updatedAt: typeof row?.updated_at === "string" ? row.updated_at : null });

export async function studentListFormRoutes(app: FastifyInstance) {
  const pre = [app.authenticate, requireRoleIn("counselor", "student")];

  app.get("/:id/list-form", { preHandler: [...pre, limit("list-form:read", 120, 60)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const studentId = await resolveStudentId(request, id, "view");
    const { data, error } = await request.db.from("student_list_preferences").select("answers, home_state, updated_at").eq("student_id", studentId).maybeSingle();
    if (error) throw fail(error);
    return formDto(data as Row | null);
  });

  app.put("/:id/list-form", { preHandler: [...pre, limit("list-form:write", 60, 60)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = listFormBody.parse(request.body);
    // The strict schema already refuses an income range or a support pick; the guard says it again.
    assertNoSensitive(b.answers, "student_list_preferences");
    const studentId = await resolveStudentId(request, id, "edit");
    const values: Row = { answers: b.answers, ...(b.homeState !== undefined ? { home_state: b.homeState } : {}) };
    return formDto(await saveByStudent(request, "student_list_preferences", studentId, values, "answers, home_state, updated_at"));
  });

  app.get("/:id/list-form/private", { preHandler: [...pre, limit("list-form:private-read", 120, 60)] }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    await assertPrivateAccess(request, id);
    const { data, error } = await request.db.from("student_list_private_answers").select(PRIVATE_SELECT).eq("student_id", id).maybeSingle();
    if (error) throw fail(error);
    reply.header("Cache-Control", "no-store");
    return privateDto(data as Row | null);
  });

  app.put("/:id/list-form/private", { preHandler: [...pre, limit("list-form:private-write", 60, 60)] }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const b = privateAnswersBody.parse(request.body);
    await assertPrivateAccess(request, id);
    const row = await saveByStudent(
      request,
      "student_list_private_answers",
      id,
      { income_band: b.incomeBand, support_services: [...new Set(b.supportServices)] },
      PRIVATE_SELECT
    );
    reply.header("Cache-Control", "no-store");
    return privateDto(row);
  });
}

const NOTE_SELECT = "id, college_id, tag, note, feature_key, value, updated_at, updated_by, counselor_id";
const noteDto = (r: Row) => ({
  id: String(r.id),
  collegeId: String(r.college_id),
  tag: String(r.tag),
  note: String(r.note),
  featureKey: typeof r.feature_key === "string" ? r.feature_key : null,
  value: r.value == null ? null : Number(r.value),
  updatedAt: String(r.updated_at),
  updatedBy: typeof r.updated_by === "string" ? r.updated_by : null,
});

/**
 * Notes of the caller's CURRENT practice only: the firm's, else their own solo notes. RLS (crm_can_access) also shows a
 * firm counselor their old solo notes (firm_id null) beside the firm's; without this a counselor who wrote notes solo
 * and then joined a firm would get two rows per college (maybeSingle errors) and could edit the stale solo note.
 */
type NoteFilter = { eq(c: string, v: unknown): NoteFilter; is(c: string, v: null): NoteFilter };
function inWorkspace<Q>(q: Q, ws: { firmId: string | null }, userId: string): Q {
  const f = q as unknown as NoteFilter;
  return (ws.firmId ? f.eq("firm_id", ws.firmId) : f.is("firm_id", null).eq("counselor_id", userId)) as unknown as Q;
}

export async function collegeListV2Routes(app: FastifyInstance) {
  const counselor = [app.authenticate, requireRole("counselor")];

  app.get("/majors/search", { preHandler: [app.authenticate, requireRoleIn("counselor", "student"), limit("colleges:majors-search", 240, 60)] }, async (request) => {
    const { q } = z.object({ q: z.string().max(120) }).strict().parse(request.query);
    return { results: searchMajors(q) };
  });

  app.get("/list-builder/settings", { preHandler: [...counselor, limit("colleges:list-settings", 120, 60)] }, async (request) => {
    const { data, error } = await request.db.from("profiles").select(LABELS_COLUMN).eq("id", request.auth.userId).maybeSingle();
    if (error) throw fail(error);
    return { studentsSeeLabels: (data as Row | null)?.[LABELS_COLUMN] === true };
  });

  app.put("/list-builder/settings", { preHandler: [...counselor, limit("colleges:list-settings-write", 30, 60)] }, async (request) => {
    const b = z.object({ studentsSeeLabels: z.boolean() }).strict().parse(request.body);
    const { data, error } = await request.db
      .from("profiles")
      .update({ [LABELS_COLUMN]: b.studentsSeeLabels })
      .eq("id", request.auth.userId)
      .select(LABELS_COLUMN)
      .single();
    if (error) throw fail(error);
    return { studentsSeeLabels: (data as unknown as Row)[LABELS_COLUMN] === true };
  });

  app.get("/counselor-notes", { preHandler: [...counselor, limit("colleges:notes-list", 120, 60)] }, async (request) => {
    const { collegeIds } = z.object({ collegeIds: z.string().max(8000).optional() }).strict().parse(request.query);
    const ids = collegeIds ? [...new Set(collegeIds.split(",").map((x) => x.trim()).filter(Boolean))] : [];
    if (ids.some((x) => !z.string().uuid().safeParse(x).success) || ids.length > 100) throw new HttpError(400, "collegeIds: up to 100 ids", "bad_request");
    const ws = await loadWorkspace(request);
    let q = inWorkspace(request.db.from("college_counselor_notes").select(NOTE_SELECT), ws, request.auth.userId)
      .order("updated_at", { ascending: false })
      .limit(500);
    if (ids.length) q = q.in("college_id", ids);
    const { data, error } = await q;
    if (error) throw fail(error);
    return { notes: ((data ?? []) as Row[]).map(noteDto) };
  });

  app.get("/:id/counselor-note", { preHandler: [...counselor, limit("colleges:note-read", 240, 60)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const ws = await loadWorkspace(request);
    const { data, error } = await inWorkspace(request.db.from("college_counselor_notes").select(NOTE_SELECT), ws, request.auth.userId)
      .eq("college_id", id)
      .maybeSingle();
    if (error) throw fail(error);
    return { note: data ? noteDto(data as Row) : null };
  });

  app.put("/:id/counselor-note", { preHandler: [...counselor, limit("colleges:note-write", 60, 60)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = counselorNoteBody.parse(request.body);
    const values = { tag: b.tag, note: b.note, feature_key: b.featureKey ?? null, value: b.value ?? null };
    // The current practice's row (one per practice and college; inWorkspace leaves out an old solo note).
    const ws = await loadWorkspace(request);
    const findExisting = () =>
      inWorkspace(request.db.from("college_counselor_notes").select("id"), ws, request.auth.userId).eq("college_id", id).maybeSingle();
    const existing = await findExisting();
    if (existing.error) throw fail(existing.error);
    const update = (noteId: string) => request.db.from("college_counselor_notes").update(values).eq("id", noteId).select(NOTE_SELECT).single();
    if (existing.data) {
      const { data, error } = await update(String((existing.data as Row).id));
      if (error) throw fail(error);
      return { note: noteDto(data as unknown as Row) };
    }
    const ins = await request.db
      .from("college_counselor_notes")
      .insert({ firm_id: ws.firmId, counselor_id: request.auth.userId, college_id: id, ...values })
      .select(NOTE_SELECT)
      .single();
    if (ins.error?.code === "23503") throw notFound("College not found");
    if (ins.error?.code === "23505") {
      // A colleague saved one a moment ago: write over it.
      const again = await findExisting();
      if (again.error || !again.data) throw fail(again.error ?? ins.error);
      const { data, error } = await update(String((again.data as Row).id));
      if (error) throw fail(error);
      return { note: noteDto(data as unknown as Row) };
    }
    if (ins.error) throw fail(ins.error);
    return { note: noteDto(ins.data as unknown as Row) };
  });

  app.delete("/:id/counselor-note", { preHandler: [...counselor, limit("colleges:note-write", 60, 60)] }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const ws = await loadWorkspace(request);
    const { error } = await inWorkspace(request.db.from("college_counselor_notes").delete(), ws, request.auth.userId).eq("college_id", id);
    if (error) throw fail(error);
    return reply.code(204).send();
  });
}
