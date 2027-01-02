/**
 * The Match student link, the workspace half (migration 20261229600001; lib/matchLink.ts).
 * Not the older consultant-level link (routes/matchSync.ts, `match_links`): this is one student and their consultant,
 * and exists only for a student who came from a Match Connect (`match_leads`). Off unless MATCH_LINK_ENABLED=true
 * (404 `match_link_off` before anything is read or written). Nothing here moves a student's data: it only records
 * that a student and their consultant agreed to a link, and who ended it.
 *   GET   /me/match-student-link                  student: their links
 *   POST  /me/match-student-link                  student proposes a link to their own (approved) counselor -> 201
 *   POST  /me/match-student-link/:id/confirm      student confirms a link the counselor proposed
 *   POST  /me/match-student-link/:id/end          student ends it (pending or active)
 *   GET   /match-student-links                    counselor: links of the students they are assigned to
 *   POST  /match-student-links { studentId }      counselor proposes a link to a student they are assigned to -> 201
 *   POST  /match-student-links/:id/confirm        counselor confirms a link the student proposed
 *   POST  /match-student-links/:id/end            counselor ends it
 * Clients write nothing to match_student_links: each write is the service role after the caller's own RLS read of the row
 * (or, for a proposal, of the profile) showed they may make it. A link the caller can't see is 404, never 403.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../env.js";
import { isCounselorApproved } from "../lib/access.js";
import { HttpError, notFound } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { limit } from "../lib/limits.js";
import { confirmLink, endLink, proposeLink, awaiting, type LinkParty, type LinkState } from "../lib/matchLink.js";
import { serviceClient } from "../lib/supabase.js";

export const matchLinkEnabled = () => env.MATCH_LINK_ENABLED === "true";

export const COLUMNS =
  "id, student_id, counselor_id, proposed_by, status, student_confirmed_at, counselor_confirmed_at, ended_at, ended_by, match_consented_at, created_at, updated_at";
const idParam = z.object({ id: z.string().uuid() }).strict();
const proposeBody = z.object({ studentId: z.string().uuid() }).strict();

export type Row = {
  id: string;
  student_id: string;
  counselor_id: string;
  proposed_by: LinkParty;
  status: LinkState["status"];
  student_confirmed_at: string | null;
  counselor_confirmed_at: string | null;
  ended_at: string | null;
  ended_by: LinkParty | null;
  match_consented_at: string | null;
  created_at: string;
  updated_at: string;
};

const unavailable = () => new HttpError(503, "Linking to Meridies Match isn't switched on yet.", "match_link_unavailable");

/** A missing table or column reads as "not switched on yet"; anything else is a real fault. */
function dbErr(error: { code?: string; message: string }) {
  if (["42P01", "42703", "PGRST200", "PGRST204", "PGRST205"].includes(error.code ?? "")) return unavailable();
  return new HttpError(500, error.message);
}

function gate() {
  if (!matchLinkEnabled()) throw new HttpError(404, "Not found", "match_link_off");
}

function svc() {
  const s = serviceClient();
  if (!s) throw unavailable();
  return s;
}

export const stateOf = (r: Row): LinkState => ({
  status: r.status,
  studentConfirmedAt: r.student_confirmed_at,
  counselorConfirmedAt: r.counselor_confirmed_at,
  endedAt: r.ended_at,
  endedBy: r.ended_by,
});

/** What a client sees. No Match reference, ever: that stays on the server. */
function toDto(r: Row, me: LinkParty) {
  const s = stateOf(r);
  return {
    id: r.id,
    studentId: r.student_id,
    counselorId: r.counselor_id,
    status: r.status,
    proposedBy: r.proposed_by,
    studentConfirmedAt: r.student_confirmed_at,
    counselorConfirmedAt: r.counselor_confirmed_at,
    endedAt: r.ended_at,
    endedBy: r.ended_by,
    // Whether the Match side has said yes too. The Match student reference itself never leaves the server.
    matchConsented: r.match_consented_at !== null,
    awaiting: awaiting(s, me),
    createdAt: r.created_at,
  };
}

function patchOf(next: LinkState) {
  return {
    status: next.status,
    student_confirmed_at: next.studentConfirmedAt,
    counselor_confirmed_at: next.counselorConfirmedAt,
    ended_at: next.endedAt,
    ended_by: next.endedBy,
  };
}

/** The caller's own RLS read decides they may touch this link; only then does the service role write. */
async function ownLink(request: FastifyRequest, id: string): Promise<Row> {
  const { data, error } = await request.db.from("match_student_links").select(COLUMNS).eq("id", id).maybeSingle();
  if (error) throw dbErr(error);
  if (!data) throw notFound("No link matches that");
  return data as unknown as Row;
}

async function change(request: FastifyRequest, id: string, me: LinkParty, action: "confirm" | "end") {
  gate();
  const row = await ownLink(request, id);
  const now = new Date().toISOString();
  const r = action === "confirm" ? confirmLink(stateOf(row), me, now) : endLink(stateOf(row), me, now);
  if (!r.ok) throw new HttpError(409, r.message, r.code);
  if (!r.changed) return toDto(row, me);
  // Conditional on the status the caller saw, so a link ended a moment ago is never reopened by a late confirm.
  const { data, error } = await svc().from("match_student_links").update(patchOf(r.link)).eq("id", id).eq("status", row.status).select(COLUMNS).maybeSingle();
  if (error) throw dbErr(error);
  if (!data) throw new HttpError(409, "That link just changed. Reload and try again.", "match_link_changed");
  return toDto(data as unknown as Row, me);
}

/**
 * The student's id on Match, from the Connect that brought them here, never from a client. A student who did not
 * come through Match has none, and so can have no link: using only one product means nothing is shared.
 * Chain: this consultant's linked Match consultant (`match_links`), the leads they were sent (`match_leads`), the
 * pipeline card each became, and the student that card was converted into.
 */
export async function matchStudentRefFor(studentId: string, counselorId: string): Promise<string | null> {
  const db = svc();
  const link = await db.from("match_links").select("match_consultant_id").eq("profile_id", counselorId).not("match_consultant_id", "is", null).maybeSingle();
  if (link.error) throw dbErr(link.error);
  const matchConsultant = (link.data as { match_consultant_id: string } | null)?.match_consultant_id;
  if (!matchConsultant) return null;
  const cards = await db.from("pipeline_contacts").select("id").eq("student_id", studentId).limit(20);
  if (cards.error) throw dbErr(cards.error);
  const ids = ((cards.data ?? []) as { id: string }[]).map((c) => c.id);
  if (ids.length === 0) return null;
  const leads = await db.from("match_leads").select("match_student_id").eq("match_consultant_id", matchConsultant).in("contact_id", ids).limit(1);
  if (leads.error) throw dbErr(leads.error);
  return (leads.data as { match_student_id: string }[] | null)?.[0]?.match_student_id ?? null;
}

async function insertLink(studentId: string, counselorId: string, by: LinkParty) {
  const ref = await matchStudentRefFor(studentId, counselorId);
  if (!ref) throw new HttpError(409, "This student didn't come from Meridies Match, so there is nothing to link.", "match_link_no_connect");
  const now = new Date().toISOString();
  const s = proposeLink(by, now);
  const { data, error } = await svc()
    .from("match_student_links")
    .insert({ student_id: studentId, counselor_id: counselorId, proposed_by: by, match_student_ref: ref, ...patchOf(s) })
    .select(COLUMNS)
    .single();
  if (error) {
    if (error.code === "23505") throw new HttpError(409, "There is already a link between you.", "match_link_exists");
    throw dbErr(error);
  }
  return data as unknown as Row;
}

export default async function matchLinkRoutes(app: FastifyInstance) {
  const student = [app.authenticate, requireRole("student")];
  const counselor = [app.authenticate, requireRole("counselor")];

  app.get("/me/match-student-link", { preHandler: [...student, limit("me:match-student-link:read", 120, 60)] }, async (request) => {
    gate();
    const { data, error } = await request.db.from("match_student_links").select(COLUMNS).eq("student_id", request.auth.userId).order("created_at", { ascending: false }).limit(20);
    if (error) throw dbErr(error);
    return { links: ((data ?? []) as unknown as Row[]).map((r) => toDto(r, "student")) };
  });

  app.post("/me/match-student-link", { preHandler: [...student, limit("me:match-student-link:propose", 10, 3600)] }, async (request, reply) => {
    gate();
    const counselorId = request.profile.counselor_id;
    if (!counselorId) throw new HttpError(409, "Connect with a consultant first.", "match_link_no_counselor");
    if (!(await isCounselorApproved(svc(), counselorId))) throw new HttpError(409, "Your consultant can't link yet.", "match_link_counselor_unavailable");
    return reply.code(201).send(toDto(await insertLink(request.auth.userId, counselorId, "student"), "student"));
  });

  app.post("/me/match-student-link/:id/confirm", { preHandler: [...student, limit("me:match-student-link:write", 30, 3600)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    return change(request, id, "student", "confirm");
  });

  app.post("/me/match-student-link/:id/end", { preHandler: [...student, limit("me:match-student-link:write", 30, 3600)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    return change(request, id, "student", "end");
  });

  app.get("/match-student-links", { preHandler: [...counselor, limit("match-student-link:read", 120, 60)] }, async (request) => {
    gate();
    const { data, error } = await request.db.from("match_student_links").select(COLUMNS).eq("counselor_id", request.auth.userId).order("created_at", { ascending: false }).limit(200);
    if (error) throw dbErr(error);
    return { links: ((data ?? []) as unknown as Row[]).map((r) => toDto(r, "counselor")) };
  });

  app.post("/match-student-links", { preHandler: [...counselor, limit("match-student-link:propose", 30, 3600)] }, async (request, reply) => {
    gate();
    const { studentId } = proposeBody.parse(request.body);
    const me = request.auth.userId;
    // Only the student's own assigned counselor: a collaborator, or another practice's counselor, gets a 404.
    const { data, error } = await request.db.from("profiles").select("id").eq("id", studentId).eq("counselor_id", me).eq("role", "student").maybeSingle();
    if (error) throw dbErr(error);
    if (!data) throw notFound("No student of yours matches that");
    return reply.code(201).send(toDto(await insertLink(studentId, me, "counselor"), "counselor"));
  });

  app.post("/match-student-links/:id/confirm", { preHandler: [...counselor, limit("match-student-link:write", 60, 3600)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    return change(request, id, "counselor", "confirm");
  });

  app.post("/match-student-links/:id/end", { preHandler: [...counselor, limit("match-student-link:write", 60, 3600)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    return change(request, id, "counselor", "end");
  });
}
