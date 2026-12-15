/**
 * Counselors invite students by email; students accept a tokenized link.
 *
 * The linkage (setting the student's `counselor_id`) goes through the
 * `accept_invitation` database function, not a SELECT-then-UPDATE here: that
 * column's UPDATE grant is withheld from `authenticated`, so a SECURITY DEFINER
 * function is the only writer — and the token can't be enumerated, so an invite
 * has to be *received*, not discovered.
 */

import { UNDER_AGE_MESSAGE } from "../lib/age.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { hasAnswers } from "../lib/studentSetup.js";
import { z } from "zod";
import { badRequest, conflict, fromPostgrest, HttpError, notFound } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { acceptedStudentOnRoster, canConfirm, intakeItemsByInvitation, itemStatus, markWaived, sendItemBack } from "../lib/newStudentIntake.js";
import {
  INVITATION_COLUMNS,
  MISSING_COLUMN,
  addressStatuses,
  createInvitation,
  importDataByInvitation,
  infoCountsByInvitation,
  heldInvitationIds,
  toInvitationDetail,
  type ReferredBy,
} from "../lib/invites.js";
import { draftInfoPatchSchema, draftInfoView, draftValueProblem, splitDraftPatch } from "../lib/invitationInfo.js";
import { matchHighSchool } from "../lib/studentPage.js";
import { invitationDeliveries } from "../lib/inviteDelivery.js";
import {
  INVITATION_DOCUMENT_COLUMNS,
  MAX_STAGED_PER_INVITATION,
  documentCountsByInvitation,
  invitationDocumentBody,
  requireInvitationDocuments,
  stagedPathOk,
  toInvitationDocument,
} from "../lib/invitationDocuments.js";
import { assertPathClaimable, removeDeletedDocumentObject } from "../lib/documentClaim.js";
import { DOCUMENTS_BUCKET, isActiveContentFile, isSafeStoragePath } from "../lib/storagePath.js";
import { enforceQuota, limit } from "../lib/limits.js";
import { anonClient } from "../lib/supabase.js";
import { emailStagedHold, heldStagingByInvitation } from "../lib/stagedHoldNotice.js";
import { toInvitation, toMeridiesUser } from "../lib/serialize.js";
import { hasAnthropic } from "../env.js";
import { runStructured } from "../lib/anthropic.js";
import {
  MASS_INVITE_SCHEMA,
  MASS_INVITE_SYSTEM,
  groundModelEntries,
  isValidEmail,
  massInvitePrompt,
  needsModel,
  parseModelOutput,
  preParse,
  repairAddress,
  type PreParse,
} from "../lib/massInvite.js";

const intakeRequestSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    label: z.string().trim().min(1).max(120),
    provided: z.boolean().default(false),
  })
  .strict();

/**
 * A blank text field means "not given". The new-student page asks for an email
 * only now, and the student fills in their own name, grade and time zone in
 * onboarding; a client that still sends "" must not hit the invitation's
 * length/format CHECKs (a blank `full_name` fails `length(btrim(..)) >= 1`).
 */
const blankToNull = (v: unknown): unknown => (typeof v === "string" && v.trim() === "" ? null : v);

const basicsShape = {
  fullName: z.preprocess(blankToNull, z.string().trim().min(1).max(200).nullable().optional()),
  gradeLevel: z.preprocess(blankToNull, z.string().trim().max(40).nullable().optional()),
  gradYear: z.number().int().min(2000).max(2100).nullable().optional(),
  timezone: z.preprocess(blankToNull, z.string().trim().max(80).nullable().optional()),
  intakeRequests: z.array(intakeRequestSchema).max(30).optional(),
};

const inviteSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(320),
    // v10 sync (overview): New student and the personal note.
    note: z.string().trim().max(1000).nullable().optional(),
    source: z.enum(["single", "intake"]).optional(),
    /** "Send to student": the open requests went out with this invitation. */
    sendRequests: z.boolean().optional(),
    ...basicsShape,
  })
  .strict();

const patchInviteSchema = z
  .object({
    ...basicsShape,
    dismissed: z.boolean().optional(),
    /** New-student onboarding: tick one request received, or untick it. */
    receive: z.object({ requestId: z.string().trim().min(1).max(100), received: z.boolean() }).strict().optional(),
    /** Hand one item back to the student with what to change. */
    sendBack: z
      .object({ requestId: z.string().trim().min(1).max(100), note: z.string().trim().min(1).max(500) })
      .strict()
      .optional(),
    /** Everything received (or waived below): the card becomes a student. */
    confirmed: z.literal(true).optional(),
    /**
     * Requests the counselor confirms over without receiving. They stay open
     * for the student to finish; only valid with `confirmed`.
     */
    waive: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  })
  .strict();

const idParam = z.object({ id: z.string().uuid() });

/**
 * New-student onboarding, the counselor's side: receive an item, send one
 * back, or confirm the student. One at a time, on an invitation of theirs
 * the student has accepted.
 */
async function onboardingStep(
  request: FastifyRequest,
  id: string,
  body: z.infer<typeof patchInviteSchema>
) {
  const { data, error } = await request.db
    .from("invitations")
    .select(INVITATION_COLUMNS)
    .eq("id", id)
    .eq("counselor_id", request.auth.userId)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!data) throw notFound("No invitation of yours matches that");
  const row = data as unknown as Record<string, unknown>;
  const inv = toInvitationDetail(row);
  if (inv.status !== "accepted" || !inv.acceptedBy) throw conflict("They haven't joined yet.");
  // The accepted state is only trusted when the roster bears it out.
  if (!(await acceptedStudentOnRoster(request, inv.acceptedBy))) throw conflict("They haven't joined yet.");
  if (inv.confirmedAt) throw conflict("This student is already confirmed.");

  const step = body.receive ?? body.sendBack;
  if (step) {
    const req = inv.intakeRequests.find((q) => q.id === step.requestId);
    if (!req) throw notFound("That request isn't on this invitation");
    const { data: task, error: taskError } = await request.db
      .from("deliverables")
      .select("id, status, title")
      .eq("intake_invitation_id", id)
      .eq("intake_request_id", step.requestId)
      .eq("student_id", inv.acceptedBy)
      .maybeSingle();
    if (taskError) throw fromPostgrest(taskError);

    if (body.receive) {
      // `provided` drives the task through the 20261012000001 trigger.
      const requests = (Array.isArray(row.intake_requests) ? (row.intake_requests as Record<string, unknown>[]) : []).map(
        (q) => (String(q.id) === step.requestId ? { ...q, provided: body.receive!.received } : q)
      );
      const { error: updateError } = await request.db.from("invitations").update({ intake_requests: requests }).eq("id", id);
      if (updateError) throw fromPostgrest(updateError);
      if (task) {
        if (body.receive.received) {
          await request.db.from("deliverables").update({ sent_back_note: null }).eq("id", String(task.id));
        } else if (inv.submittedAt) {
          // Unticked after the student sent it: it is waiting on the counselor again.
          await request.db.from("deliverables").update({ status: "review" }).eq("id", String(task.id));
        }
      }
    } else if (body.sendBack) {
      if (!task) throw conflict("There is nothing from the student on this yet.");
      if (req.provided) {
        const requests = (row.intake_requests as Record<string, unknown>[]).map((q) =>
          String(q.id) === step.requestId ? { ...q, provided: false } : q
        );
        const { error: updateError } = await request.db.from("invitations").update({ intake_requests: requests }).eq("id", id);
        if (updateError) throw fromPostgrest(updateError);
      }
      await sendItemBack(request, { id, acceptedBy: inv.acceptedBy }, String(task.id), String(task.title), body.sendBack.note);
    }
  } else if (body.confirmed) {
    if (!canConfirm({ status: inv.status, requests: inv.intakeRequests }, body.waive)) {
      throw conflict("Check off everything you asked for first.");
    }
    // The waiver is stored with the confirmation, in one write: nothing is left half-marked.
    const update: Record<string, unknown> = { confirmed_at: new Date().toISOString() };
    if (body.waive?.length) {
      update.intake_requests = markWaived(
        Array.isArray(row.intake_requests) ? (row.intake_requests as Record<string, unknown>[]) : [],
        body.waive
      );
    }
    const { error: updateError } = await request.db.from("invitations").update(update).eq("id", id);
    if (updateError) throw fromPostgrest(updateError);
  }

  const { data: fresh, error: freshError } = await request.db
    .from("invitations")
    .select(INVITATION_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (freshError) throw fromPostgrest(freshError);
  return toInvitationDetail(fresh as unknown as Record<string, unknown>);
}

const sortSchema = z.object({ text: z.string().max(20_000) }).strict();
const checkSchema = z
  .object({ emails: z.array(z.string().max(400)).min(1).max(200) })
  .strict();
/** At most 30 columns of a CSV row; labels to 80 characters, values to 500. */
const extrasShape = z.record(z.string().trim().min(1).max(80), z.string().trim().max(500)).refine((o) => Object.keys(o).length <= 30, "Too many columns").optional();
const bulkSchema = z
  .object({
    recipients: z
      .array(
        z
          .object({
            email: z.string().trim().toLowerCase().email().max(320),
            name: z.preprocess(blankToNull, z.string().trim().min(1).max(200).nullable().optional()),
            // New student, several at once: each row's own basics.
            gradeLevel: basicsShape.gradeLevel,
            gradYear: basicsShape.gradYear,
            timezone: basicsShape.timezone,
            /** A CSV row's other columns: label -> value. */
            extras: extrasShape,
          })
          .strict()
      )
      .min(1)
      .max(100),
    note: z.string().trim().max(1000).nullable().optional(),
    /** The "Information required" list, the same for every recipient. */
    intakeRequests: basicsShape.intakeRequests,
    /** The open requests go out with each invitation, as "Send to student" does. */
    sendRequests: z.boolean().optional(),
  })
  .strict();

/**
 * Where each student stands on the wizard's Profile step: answered, skipped, or
 * not yet. Read on the counselor's client; a student it can't read is null.
 */
async function profileInfo(
  request: FastifyRequest,
  studentIds: string[]
): Promise<Map<string, { status: "not-started" | "skipped" | "completed"; name: string | null }>> {
  const out = new Map<string, { status: "not-started" | "skipped" | "completed"; name: string | null }>();
  if (studentIds.length === 0) return out;
  const { data, error } = await request.db
    .from("profiles")
    .select("id, full_name, skipped:profile->profileSkipped, answers:profile->intakeAnswers")
    .in("id", studentIds);
  if (error) {
    request.log.warn({ code: error.code }, "profile status unreadable");
    return out;
  }
  for (const p of data ?? []) {
    const row = p as Record<string, unknown>;
    out.set(String(row.id), {
      status: hasAnswers(row.answers) ? "completed" : row.skipped === true ? "skipped" : "not-started",
      // The name the student signed up with: the one they and the roster see. The
      // invitation's `full_name` is only what the counselor typed before they joined.
      name: typeof row.full_name === "string" && row.full_name.trim() ? row.full_name.trim() : null,
    });
  }
  return out;
}

const ALREADY_JOINED = "That student has already joined your practice.";
const QUOTA_MESSAGE = "You've sent a lot of invitations today. Try again tomorrow.";

/** "Please send: transcript, resume." from the rows still open. */
function requestNote(requests: { label: string; provided: boolean }[]): string | null {
  const open = requests.filter((r) => !r.provided).map((r) => r.label.toLowerCase());
  return open.length ? `Please send: ${open.join(", ")}.` : null;
}
const revokeSchema = z.object({ id: z.string().uuid() }).strict();
// `ageConfirmed` is the sign-up checkbox "I am 13 or older". Absent from an older app build (accepted); false is refused.
const acceptSchema = z.object({ token: z.string().trim().min(10).max(200), ageConfirmed: z.boolean().optional() }).strict();
const previewSchema = z.object({ token: z.string().trim().min(10).max(200) });

export default async function inviteRoutes(app: FastifyInstance) {
  // Counselor invites a student by email — creates the invitation and emails it.
  app.post(
    "/",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:create", 30, 3600)] },
    async (request, reply) => {
      const body = inviteSchema.parse(request.body);
      const { email } = body;

      const already = (await addressStatuses(request, [email])).get(email);
      if (already === "accepted" || already === "joined") throw conflict(ALREADY_JOINED);

      // A real roster doesn't send 100 invites a day.
      await enforceQuota(request.auth.userId, "invites", "day", 100, QUOTA_MESSAGE);

      const requests = body.intakeRequests ?? [];
      const note =
        body.note ?? (body.sendRequests ? requestNote(requests) : null);

      // Supersedes any still-pending invite to the same address, so a resend
      // doesn't pile up duplicates — the newest link is the one that works.
      const { row, emailSent } = await createInvitation(request, {
        email,
        note,
        source: body.source ?? (requests.length || body.fullName ? "intake" : "single"),
        fullName: body.fullName ?? null,
        gradeLevel: body.gradeLevel ?? null,
        gradYear: body.gradYear ?? null,
        timezone: body.timezone ?? null,
        intakeRequests: requests,
        requestedAt: body.sendRequests ? new Date().toISOString() : null,
      });

      return reply.code(201).send({ ...toInvitationDetail(row), emailSent });
    }
  );

  // Counselor lists their invitations (pending + accepted + revoked).
  // v10 sync (overview): the full invitation, with expiry, what it asked for,
  // where it came from and which family referred it ("Referred by").
  app.get(
    "/",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:list", 120, 60)] },
    async (request) => {
      const { data, error } = await request.db
        .from("invitations")
        .select(
          `${INVITATION_COLUMNS}, accepted_by_profile:profiles!invitations_accepted_by_fkey(full_name)`
        )
        .eq("counselor_id", request.auth.userId)
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw fromPostgrest(error);

      const rows = (data ?? []) as unknown as Record<string, unknown>[];
      const ids = rows.map((r) => String(r.id));
      const [referredBy, deliveries] = await Promise.all([referralsFor(request, ids), invitationDeliveries(request, ids)]);
      return rows.map((row) => ({
        ...toInvitationDetail(row, referredBy.get(String(row.id)) ?? null),
        // The invite email's latest status (B5); null when none is on record.
        delivery: deliveries.get(String(row.id)) ?? null,
      }));
    }
  );

  /**
   * The "Building profile" cards on Overview: every student this counselor
   * invited (New student, the onboarding invite step, Mass invite), until the
   * counselor confirms them (new-student onboarding). Each request carries
   * where it stands: the student's file or answer, AxIS's read as advice. A
   * family invitation is the parent's link, not a student, so it stays off.
   */
  app.get(
    "/building",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:building", 120, 60)] },
    async (request) => {
      const { data, error } = await request.db
        .from("invitations")
        .select(INVITATION_COLUMNS)
        .eq("counselor_id", request.auth.userId)
        .in("source", ["intake", "single", "mass"])
        .eq("audience", "student")
        .is("dismissed_at", null)
        .is("confirmed_at", null)
        .in("status", ["pending", "accepted"])
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw fromPostgrest(error);
      const rows = (data ?? []) as unknown as Record<string, unknown>[];
      const [items, deliveries, infoCounts] = await Promise.all([
        intakeItemsByInvitation(
          request,
          rows.filter((r) => r.status === "accepted").map((r) => String(r.id))
        ),
        invitationDeliveries(request, rows.map((r) => String(r.id))),
        infoCountsByInvitation(request, rows.map((r) => String(r.id))),
      ]);

      const profileById = await profileInfo(
        request,
        rows.map((r) => (r.accepted_by ? String(r.accepted_by) : "")).filter(Boolean)
      );

      const imported = await importDataByInvitation(request, rows.map((r) => String(r.id)));
      const held = await heldInvitationIds(
        request,
        rows.filter((r) => r.status === "accepted").map((r) => String(r.id))
      );
      const documentCounts = await documentCountsByInvitation(
        request,
        rows.filter((r) => r.status === "pending" || held.has(String(r.id))).map((r) => String(r.id))
      );
      const heldStaging = await heldStagingByInvitation(
        request,
        rows
          .filter((r) => held.has(String(r.id)))
          .map((r) => ({ id: String(r.id), acceptedBy: r.accepted_by ? String(r.accepted_by) : null }))
      );

      return rows.map((r) => {
        const detail = toInvitationDetail(r);
        const byRequest = items.get(detail.id);
        const profile = r.accepted_by ? profileById.get(String(r.accepted_by)) : undefined;
        return {
          ...detail,
          // Once they have joined, their own name wins over the one typed on the invitation.
          acceptedByName: profile?.name ?? detail.acceptedByName,
          // The CSV columns this student came in with; null for anyone else.
          importData: imported.get(detail.id) ?? null,
          studentId: r.accepted_by ? String(r.accepted_by) : null,
          // Files staged for a student who hasn't joined yet; 0 once they have (they are in the student's folder),
          // unless they are held (below).
          documentCount: documentCounts.get(detail.id) ?? 0,
          // Someone other than the invited address's own account joined, so the staged files and details were not
          // filed (20261216000007). Confirming the student files them; until then they stay with the invitation.
          stagedHeld: held.has(detail.id),
          // While held: the joined account's sign-in email (to set beside the invited `email`) and the held files'
          // names, so the counselor can decide before Confirm (20261217000002). Null / [] otherwise.
          joinedEmail: heldStaging.get(detail.id)?.joinedEmail ?? null,
          heldFiles: heldStaging.get(detail.id)?.heldFiles ?? [],
          // What the counselor has filled in for them so far. Absent (not 0) while the column is missing:
          // the app reads its presence as "this API takes draft details".
          ...(infoCounts ? { infoCount: infoCounts.get(detail.id) ?? 0 } : {}),
          profileStatus: profile?.status ?? null,
          delivery: deliveries.get(detail.id) ?? null,
          intakeItems: detail.intakeRequests.map((q) => {
            const item = byRequest?.get(q.id) ?? null;
            return {
              requestId: q.id,
              taskId: item?.taskId ?? null,
              status: itemStatus(item ? { status: item.taskStatus, sentBackNote: item.sentBackNote } : null, q.provided),
              answer: item?.answer ?? null,
              sentBackNote: item?.sentBackNote ?? null,
              files: item?.files ?? [],
              axis: item?.axis ?? null,
            };
          }),
          canConfirm: canConfirm({ status: detail.status, requests: detail.intakeRequests }),
        };
      });
    }
  );

  /** Why a draft or document write is refused, or null while the invitation is still pending. */
  const closedBecause = (status: unknown, joined = "They've joined. Add the file to their folder instead."): HttpError | null =>
    status === "accepted"
      ? new HttpError(409, joined, "invitation_accepted")
      : status !== "pending"
        ? new HttpError(409, "That invitation is no longer open.", "invitation_closed")
        : null;

  /**
   * Documents for a student who hasn't joined yet. The file goes straight from the browser to the documents
   * bucket at `<counselor id>/<invitation id>/<ts>-<name>`; these routes list, register and remove the row that
   * holds it against the invitation. The moment the student accepts, a database trigger files each one in their
   * folder (20261124000008), so after that the app uses the student's own Files routes.
   */
  const pendingInvitation = async (request: FastifyRequest, id: string): Promise<void> => {
    await requireInvitationDocuments(request);
    const { data, error } = await request.db
      .from("invitations")
      .select("status")
      .eq("id", id)
      .eq("counselor_id", request.auth.userId)
      .maybeSingle();
    if (error) throw fromPostgrest(error);
    if (!data) throw notFound("No invitation of yours matches that");
    const closed = closedBecause(data.status);
    if (closed) throw closed;
  };

  app.get(
    "/:id/documents",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:documents", 240, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      await requireInvitationDocuments(request);
      const { data, error } = await request.db
        .from("invitation_documents")
        .select(INVITATION_DOCUMENT_COLUMNS)
        .eq("invitation_id", id)
        .eq("counselor_id", request.auth.userId)
        .order("created_at", { ascending: true })
        .limit(MAX_STAGED_PER_INVITATION);
      if (error) throw fromPostgrest(error);
      return (data ?? []).map((r) => toInvitationDocument(r as unknown as Record<string, unknown>));
    }
  );

  app.post(
    "/:id/documents",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:documents:add", 120, 60)] },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const b = invitationDocumentBody.parse(request.body);
      await pendingInvitation(request, id);
      // Same rules as POST /files/documents: only the documents bucket, a path of the shape the app writes, no
      // SVG/HTML, never over someone else's object. Here the path must also be this invitation's own.
      if (!isSafeStoragePath(b.storagePath) || !stagedPathOk(b.storagePath, request.auth.userId, id)) {
        throw badRequest("That file path isn't one the app uploads to");
      }
      if (isActiveContentFile(b.filename, b.mimeType) || isActiveContentFile(b.storagePath, null)) {
        throw badRequest("SVG, HTML and XML files can't be added. Save it as a PDF or an image instead.");
      }
      await assertPathClaimable(request, b.storagePath);
      await enforceQuota(request.auth.userId, "uploads", "day", 500, "You've registered a lot of files today.");

      const { count, error: countError } = await request.db
        .from("invitation_documents")
        .select("id", { count: "exact", head: true })
        .eq("invitation_id", id);
      if (countError) throw fromPostgrest(countError);
      if ((count ?? 0) >= MAX_STAGED_PER_INVITATION) {
        throw new HttpError(409, `You can add up to ${MAX_STAGED_PER_INVITATION} files before they join.`, "too_many_documents");
      }

      const { data, error } = await request.db
        .from("invitation_documents")
        .insert({
          invitation_id: id,
          counselor_id: request.auth.userId,
          bucket: DOCUMENTS_BUCKET,
          storage_path: b.storagePath,
          filename: b.filename,
          title: b.title ?? null,
          mime_type: b.mimeType ?? null,
          size_bytes: b.sizeBytes ?? null,
          kind: b.kind,
        })
        .select(INVITATION_DOCUMENT_COLUMNS)
        .single();
      if (error) throw fromPostgrest(error);
      return reply.code(201).send(toInvitationDocument(data as unknown as Record<string, unknown>));
    }
  );

  app.delete(
    "/:id/documents/:docId",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:documents:remove", 120, 60)] },
    async (request, reply) => {
      const { id, docId } = z.object({ id: z.string().uuid(), docId: z.string().uuid() }).parse(request.params);
      await requireInvitationDocuments(request);
      const { data, error } = await request.db
        .from("invitation_documents")
        .delete()
        .eq("id", docId)
        .eq("invitation_id", id)
        .eq("counselor_id", request.auth.userId)
        .select("bucket, storage_path")
        .maybeSingle();
      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("No document of yours matches that");
      await removeDeletedDocumentObject(request, data as { bucket?: unknown; storage_path?: unknown });
      return reply.code(204).send();
    }
  );

  /** Edit what a New student card says, or take it off Overview. */
  app.patch(
    "/:id",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:patch", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = patchInviteSchema.parse(request.body);
      if (body.receive || body.sendBack || body.confirmed) {
        return onboardingStep(request, id, body);
      }
      const update: Record<string, unknown> = {};
      if (body.fullName !== undefined) update.full_name = body.fullName;
      if (body.gradeLevel !== undefined) update.grade_level = body.gradeLevel;
      if (body.gradYear !== undefined) update.grad_year = body.gradYear;
      if (body.timezone !== undefined) update.timezone = body.timezone;
      if (body.intakeRequests !== undefined) update.intake_requests = body.intakeRequests;
      if (body.dismissed !== undefined) update.dismissed_at = body.dismissed ? new Date().toISOString() : null;
      if (Object.keys(update).length === 0) throw badRequest("Nothing to change");

      const { data, error } = await request.db
        .from("invitations")
        .update(update)
        .eq("id", id)
        .eq("counselor_id", request.auth.userId)
        .select(INVITATION_COLUMNS)
        .maybeSingle();
      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("No invitation of yours matches that");
      return toInvitationDetail(data as unknown as Record<string, unknown>);
    }
  );

  /**
   * What the counselor fills in for a student who hasn't joined yet (`invitations.info`, 20261127000001), shown
   * and edited as the info card. The column is read apart from INVITATION_COLUMNS, so a database without it
   * keeps listing invitations and these routes answer 503. On the caller's client, so RLS says whose it is.
   */
  type DraftRow = {
    id: string;
    email: string;
    status: "pending" | "accepted" | "revoked";
    full_name: string | null;
    grad_year: number | null;
    accepted_by: string | null;
    info: Record<string, unknown> | null;
  };

  const readDraft = async (request: FastifyRequest, id: string): Promise<DraftRow> => {
    const { data, error } = await request.db
      .from("invitations")
      .select("id, email, status, full_name, grad_year, accepted_by, info")
      .eq("counselor_id", request.auth.userId)
      .eq("id", id)
      .maybeSingle();
    if (error) {
      throw MISSING_COLUMN.has(error.code ?? "")
        ? new HttpError(503, "Draft details aren't switched on yet.", "invitation_info_unavailable")
        : fromPostgrest(error);
    }
    if (!data) throw notFound("No invitation of yours matches that");
    return data as unknown as DraftRow;
  };

  const draftAnswer = async (request: FastifyRequest, row: DraftRow) => ({
    info: draftInfoView(row),
    privateNote: typeof row.info?.privateNote === "string" ? row.info.privateNote : "",
    invitation: {
      id: row.id,
      email: row.email,
      fullName: row.full_name ?? "",
      status: row.status,
      // Named only while the roster bears the acceptance out (as the New student steps do), so a student who
      // joined another counselor's roster is not exposed.
      studentId:
        row.status === "accepted" && row.accepted_by && (await acceptedStudentOnRoster(request, row.accepted_by))
          ? row.accepted_by
          : null,
    },
  });

  const JOINED_DETAILS = "They've joined, so their details live on their own page now.";

  app.get(
    "/:id/info",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:info", 240, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return draftAnswer(request, await readDraft(request, id));
    }
  );

  app.patch(
    "/:id/info",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:patch", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const patch = draftInfoPatchSchema.parse(request.body);
      if (Object.keys(patch).length === 0) throw badRequest("Nothing to change");
      const closedAnswer = (status: unknown) => closedBecause(status, JOINED_DETAILS);
      const draft = await readDraft(request, id);
      const closed = closedAnswer(draft.status);
      if (closed) throw closed;
      // A GPA or birthday the student's tables would refuse would drop a whole block at accept: refuse it now.
      const problem = draftValueProblem(draft.info ?? {}, patch);
      if (problem) throw badRequest(problem);
      // A write that lost a race with the student accepting (or a revoke) answers the same 409 as one that came late.
      const lostRace = async () => closedAnswer((await readDraft(request, id)).status) ?? notFound("No invitation of yours matches that");

      // Matched on every patch that names a school: splitDraftPatch drops the stored link when it gets no id.
      const { set, remove, gradYear } = splitDraftPatch(patch, patch.highSchool ? await matchHighSchool(request.db, patch.highSchool) : null);
      if (Object.keys(set).length > 0 || remove.length > 0) {
        // One atomic merge, so two quick edits to different fields never lose one.
        const { data, error } = await request.db.rpc("merge_invitation_info", { p_id: id, p_set: set, p_remove: remove });
        if (error) throw error.code === "23514" ? badRequest("That's more than a draft can hold.") : fromPostgrest(error);
        if (data === null) throw await lostRace();
      }
      if (gradYear !== undefined) {
        const { data, error } = await request.db
          .from("invitations")
          .update({ grad_year: gradYear })
          .eq("id", id)
          .eq("counselor_id", request.auth.userId)
          .eq("status", "pending")
          .select("id")
          .maybeSingle();
        if (error) throw fromPostgrest(error);
        if (!data) throw await lostRace();
      }
      return draftAnswer(request, await readDraft(request, id));
    }
  );

  /** Send it again with a fresh link, keeping everything it carried. */
  app.post(
    "/:id/resend",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:create", 30, 3600)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { data, error } = await request.db
        .from("invitations")
        .select(INVITATION_COLUMNS)
        .eq("id", id)
        .eq("counselor_id", request.auth.userId)
        .maybeSingle();
      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("No invitation of yours matches that");
      const old = toInvitationDetail(data as unknown as Record<string, unknown>);
      if (old.status === "accepted") throw conflict(ALREADY_JOINED);

      await enforceQuota(request.auth.userId, "invites", "day", 100, QUOTA_MESSAGE);
      const { row, emailSent } = await createInvitation(request, {
        email: old.email,
        fullName: old.fullName,
        gradeLevel: old.gradeLevel,
        gradYear: old.gradYear,
        timezone: old.timezone,
        note: old.note,
        audience: old.audience,
        source: old.source,
        intakeRequests: old.intakeRequests,
        requestedAt: old.requestedAt ? new Date().toISOString() : null,
        resendOf: id,
      });
      // A referral pointing at the old invitation follows it to the new one.
      await request.db
        .from("referrals")
        .update({ invitation_id: row.id as string })
        .eq("counselor_id", request.auth.userId)
        .eq("invitation_id", id);
      return { ...toInvitationDetail(row), emailSent };
    }
  );

  // ---- Mass invite (v10) ----------------------------------------------------

  /**
   * AxIS sorts a pasted list. Rules first, then Haiku for names and the
   * repairs the rules could not make, every address it returns checked
   * against the paste. Nothing is sent here.
   */
  app.post(
    "/mass/sort",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:sort", 30, 3600)] },
    async (request) => {
      const { text } = sortSchema.parse(request.body);
      if (!text.trim()) throw badRequest("Paste some addresses first");

      const parsed = preParse(text);
      let sorted: PreParse = parsed;
      let axis: "used" | "not-needed" | "unavailable" = "not-needed";
      let axisUnavailableReason: string | null = null;

      if (needsModel(text, parsed)) {
        if (!hasAnthropic) {
          axis = "unavailable";
          axisUnavailableReason = "AxIS isn't configured on this server, so the list was sorted by rules alone.";
        } else {
          try {
            const output = await runStructured({
              request,
              module: "mass-invite",
              system: MASS_INVITE_SYSTEM,
              prompt: massInvitePrompt(text, parsed),
              schema: MASS_INVITE_SCHEMA as unknown as Record<string, unknown>,
              toolName: "sorted_addresses",
              maxTokens: 4096,
              validate: parseModelOutput,
            });
            sorted = groundModelEntries(text, parsed, output);
            axis = "used";
          } catch (err) {
            // The rules' result stands; say why AxIS did not add to it.
            const status = (err as { statusCode?: number }).statusCode;
            if (status === 429) throw err;
            axis = "unavailable";
            axisUnavailableReason = "AxIS couldn't read the list just now, so it was sorted by rules alone.";
          }
        }
      }

      const statuses = await addressStatuses(request, sorted.ready.map((r) => r.email));
      return {
        ready: sorted.ready.map((r) => ({ ...r, already: statuses.get(r.email) ?? null })),
        unreadable: sorted.unreadable,
        duplicates: sorted.duplicates,
        axis,
        axisUnavailableReason,
      };
    }
  );

  /** Deterministic check for a row the counselor fixed by hand. */
  app.post(
    "/mass/check",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:check", 120, 60)] },
    async (request) => {
      const { emails } = checkSchema.parse(request.body);
      const repaired = emails.map((raw) => ({ raw, email: repairAddress(raw) }));
      const valid = repaired.filter((r) => isValidEmail(r.email)).map((r) => r.email);
      const statuses = await addressStatuses(request, valid);
      return repaired.map((r) => ({
        input: r.raw,
        email: r.email,
        valid: isValidEmail(r.email),
        already: statuses.get(r.email) ?? null,
      }));
    }
  );

  /**
   * Send the sorted list at once. Same daily quota as a single invite, charged
   * for what is actually sent; an address that already has a live invitation
   * or has joined is skipped, and one failed address does not stop the rest.
   */
  app.post(
    "/bulk",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:bulk", 10, 3600)] },
    async (request) => {
      const { recipients, note, intakeRequests, sendRequests } = bulkSchema.parse(request.body);
      const requests = intakeRequests ?? [];
      const bulkNote = note ?? (sendRequests ? requestNote(requests) : null);
      const unique = [...new Map(recipients.map((r) => [r.email, r])).values()];
      const statuses = await addressStatuses(request, unique.map((r) => r.email));
      const toSend = unique.filter((r) => !statuses.has(r.email));

      if (toSend.length > 0) {
        await enforceQuota(request.auth.userId, "invites", "day", 100, QUOTA_MESSAGE, toSend.length);
      }

      const results: {
        email: string;
        status: "sent" | "queued" | "skipped" | "failed";
        reason: string | null;
        invitationId: string | null;
      }[] = unique
        .filter((r) => statuses.has(r.email))
        .map((r) => ({
          email: r.email,
          status: "skipped" as const,
          reason: statuses.get(r.email) === "pending" ? "Already has a pending invitation" : ALREADY_JOINED,
          invitationId: null,
        }));

      for (const r of toSend) {
        try {
          const { row, emailSent } = await createInvitation(request, {
            email: r.email,
            fullName: r.name ?? null,
            gradeLevel: r.gradeLevel ?? null,
            gradYear: r.gradYear ?? null,
            timezone: r.timezone ?? null,
            note: bulkNote,
            source: "mass",
            intakeRequests: requests,
            requestedAt: sendRequests ? new Date().toISOString() : null,
            importData: r.extras ?? null,
          });
          results.push({
            email: r.email,
            // Recorded but not emailed (no mail provider): say so, never "sent".
            status: emailSent ? "sent" : "queued",
            reason: emailSent ? null : "Recorded, but email isn't configured on this server",
            invitationId: String(row.id),
          });
        } catch (err) {
          const held = err instanceof HttpError && err.code === "address_holds_other_student";
          if (!held) request.log.error({ err }, "mass invite row failed");
          results.push({
            email: r.email,
            status: "failed",
            reason: held ? (err as HttpError).message : "Could not send an invitation to this address",
            invitationId: null,
          });
        }
      }

      return {
        sent: results.filter((r) => r.status === "sent").length,
        queued: results.filter((r) => r.status === "queued").length,
        skipped: results.filter((r) => r.status === "skipped").length,
        failed: results.filter((r) => r.status === "failed").length,
        results,
      };
    }
  );

  // Counselor revokes a still-pending invitation.
  app.post(
    "/revoke",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("invites:revoke", 60, 3600)] },
    async (request) => {
      const { id } = revokeSchema.parse(request.body);
      const { data, error } = await request.db
        .from("invitations")
        .update({ status: "revoked" })
        .eq("id", id)
        .eq("counselor_id", request.auth.userId)
        .eq("status", "pending")
        .select("id, email, status, created_at, expires_at, accepted_at")
        .maybeSingle();

      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("No pending invitation of yours matches that");
      return toInvitation(data);
    }
  );

  // Public: the accept landing page shows who invited the student, before they
  // have an account. The token is the secret; this returns nothing an invited
  // student doesn't already know.
  app.get("/preview", async (request) => {
    const { token } = previewSchema.parse(request.query);
    const { data, error } = await anonClient().rpc("invitation_preview", { p_token: token });
    if (error) throw fromPostgrest(error);
    const row = (Array.isArray(data) ? data[0] : data) as
      | { counselor_name?: string | null; invited_email?: string | null; valid?: boolean }
      | undefined;
    return {
      counselorName: row?.counselor_name ?? null,
      invitedEmail: row?.invited_email ?? null,
      valid: Boolean(row?.valid),
    };
  });

  // Signed-in student accepts an invitation → linked to the counselor.
  app.post(
    "/accept",
    {
      preHandler: [
        app.authenticate,
        requireRole("student"),
        limit("invites:accept", 15, 3600, "Too many attempts. Try again in an hour."),
      ],
    },
    async (request) => {
      const { token, ageConfirmed } = acceptSchema.parse(request.body);
      if (ageConfirmed === false) throw badRequest(UNDER_AGE_MESSAGE);

      const { error } = await request.db.rpc("accept_invitation", { p_token: token });
      if (error) {
        const message =
          error.message?.replace(/^ERROR:\s*/i, "") || "Could not accept that invitation";
        const isConflict = /already been used|already connected/i.test(message);
        throw isConflict ? conflict(message) : badRequest(message);
      }

      const { data: profile, error: profileError } = await request.db
        .from("profiles")
        .select("*")
        .eq("id", request.auth.userId)
        .single();
      if (profileError) throw fromPostgrest(profileError);

      let counselorName: string | null = null;
      if (profile.counselor_id) {
        const { data } = await request.db
          .from("profiles")
          .select("full_name")
          .eq("id", profile.counselor_id)
          .maybeSingle();
        counselorName = data?.full_name ?? null;
      }

      // Someone other than the invited address joined and the staged files and details were held: the database has
      // already written the counselor's bell notice; email them too (once, never throws, nothing comes back here).
      await emailStagedHold(request);

      return toMeridiesUser(profile as never, { counselorName });
    }
  );
}

/** Which invitations a referral became, for the "Referred by" column. */
async function referralsFor(
  request: FastifyRequest,
  invitationIds: string[]
): Promise<Map<string, ReferredBy>> {
  const out = new Map<string, ReferredBy>();
  if (invitationIds.length === 0) return out;
  const { data, error } = await request.db
    .from("referrals")
    .select("id, invitation_id, from_student_id, from_student:profiles!referrals_from_student_id_fkey(full_name)")
    .eq("counselor_id", request.auth.userId)
    .in("invitation_id", invitationIds);
  if (error) throw fromPostgrest(error);
  for (const r of (data ?? []) as unknown as Record<string, unknown>[]) {
    const from = r.from_student as { full_name?: string | null } | null;
    out.set(String(r.invitation_id), {
      referralId: String(r.id),
      fromStudentId: String(r.from_student_id),
      fromStudentName: from?.full_name ?? null,
    });
  }
  return out;
}
