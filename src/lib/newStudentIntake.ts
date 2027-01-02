/**
 * New-student onboarding: the round trip between the New student page and
 * the student (20261015000001).
 *
 * The counselor's requests (Transcript, Resume, "GPA"…) are counselor tasks
 * on the student's To-Do, one per request (20261012000001). The student
 * answers each with a file (attached, not handed in) or a typed answer, then
 * presses Submit: every outstanding item goes to `review` at once, AxIS reads
 * the files as advice, and the counselor hears once. The counselor ticks each
 * item received (the request's `provided`, which completes the task) or sends
 * it back with a note, and then confirms. Confirmed is what makes the
 * "Building profile" card a student.
 */

import type { FastifyRequest } from "fastify";
import { env } from "../env.js";
import { brandedEmail, brandedText, sendEmail } from "./email.js";
import { academicsFor, storedValues, withCurrent, type HandInValueRead } from "./handInValues.js";
import { badRequest, conflict, fromPostgrest, notFound } from "./errors.js";
import { serviceClient } from "./supabase.js";
import { startSubmissionReview } from "./submissionReview.js";
import { isCounselorApproved } from "./access.js";
import { consumeRateLimit } from "./limits.js";

type Row = Record<string, unknown>;

export type IntakeItemStatus = "requested" | "submitted" | "received" | "sent-back";

/** Where one request stands, read off its task. */
export function itemStatus(task: { status: string; sentBackNote?: string | null } | null, provided: boolean): IntakeItemStatus {
  if (provided || task?.status === "complete") return "received";
  if (task?.status === "review") return "submitted";
  if (task?.sentBackNote) return "sent-back";
  return "requested";
}

/**
 * Every request received; with nothing requested, joining is enough. The
 * counselor may confirm over a request they don't need yet by naming it in
 * `waived`: it stays open, so the student still owes it and keeps their red
 * card for it. An id that isn't one of this invitation's requests waives
 * nothing and refuses the whole confirm.
 */
export function canConfirm(
  inv: { status: string; requests: { id?: string; provided: boolean }[] },
  waived: string[] = []
): boolean {
  if (inv.status !== "accepted") return false;
  const known = new Set(inv.requests.map((r) => r.id));
  if (waived.some((id) => !known.has(id))) return false;
  return inv.requests.every((r) => r.provided || (r.id !== undefined && waived.includes(r.id)));
}

/**
 * What confirming over open requests writes: each request not yet received and
 * named in `waived` gets `waived: true` on the invitation's own list. The
 * waiver is stored, never inferred, so only these requests keep the student's
 * red card and the Submit that follows confirmation; a task left open any
 * other way (a request removed after its task was made, a legacy
 * confirmation) never does.
 */
export function markWaived<T extends { id?: unknown; provided?: unknown }>(requests: T[], waived: string[] | undefined): T[] {
  if (!waived?.length) return requests;
  const named = new Set(waived);
  return requests.map((q) => (!q.provided && named.has(String(q.id)) ? { ...q, waived: true } : q));
}

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** A file the student sent: enough for the counselor to open it. */
export type IntakeFile = {
  documentId: string;
  filename: string;
  bucket: string | null;
  storagePath: string | null;
  externalWebUrl: string | null;
};

/** A request item, as the counselor's Overview card reads it. */
export type IntakeItem = {
  requestId: string;
  taskId: string | null;
  status: IntakeItemStatus;
  answer: string | null;
  sentBackNote: string | null;
  files: IntakeFile[];
  /** AxIS's latest read of a handed-in file: advice, never a decision. */
  axis: { verdict: "accepted" | "needs-fix"; note: string; findings: string[]; values: HandInValueRead[] | null } | null;
};

/** A request item before its status is worked out, with the task's own. */
export type IntakeTaskItem = Omit<IntakeItem, "status"> & { taskStatus: string };

/**
 * One request's item from its task, the files handed in on it (`deliverable_documents` rows with their document) and
 * AxIS's latest read (a `deliverable_tracker_latest` row). `academics` is the student's record, which a value copied
 * off a file is set beside.
 */
export function toIntakeItem(task: Row, documents: Row[], check: Row | null, academics: Row | null): IntakeTaskItem {
  let axis: IntakeItem["axis"] = null;
  if (check && check.source === "ai") {
    const values = storedValues(check.extracted_values);
    axis = {
      verdict: check.verdict === "on-track" ? "accepted" : "needs-fix",
      note: String(check.note ?? ""),
      findings: Array.isArray(check.findings) ? (check.findings as string[]) : [],
      values: values ? withCurrent(values, academics) : null,
    };
  }
  return {
    requestId: String(task.intake_request_id),
    taskId: String(task.id),
    taskStatus: String(task.status),
    answer: (task.intake_answer as string | null) ?? null,
    sentBackNote: (task.sent_back_note as string | null) ?? null,
    files: documents.map((d) => {
      const doc = (d.document ?? {}) as Row;
      return {
        documentId: String(d.document_id),
        filename: String(doc.title ?? doc.filename ?? "File"),
        bucket: (doc.bucket as string | null) ?? null,
        storagePath: (doc.storage_path as string | null) ?? null,
        externalWebUrl: (doc.external_web_url as string | null) ?? null,
      };
    }),
    axis,
  };
}

/**
 * The task side of each invitation's requests, keyed invitation → request id.
 * Runs on the caller's client: a counselor sees their own students' tasks.
 */
export async function intakeItemsByInvitation(
  request: FastifyRequest,
  invitationIds: string[]
): Promise<Map<string, Map<string, IntakeTaskItem>>> {
  const out = new Map<string, Map<string, IntakeTaskItem>>();
  if (invitationIds.length === 0) return out;

  const { data: tasks, error } = await request.db
    .from("deliverables")
    .select("id, status, intake_invitation_id, intake_request_id, intake_answer, sent_back_note")
    .in("intake_invitation_id", invitationIds);
  if (error) throw fromPostgrest(error);
  const rows = (tasks ?? []) as Row[];
  const ids = rows.map((t) => String(t.id));

  const documents = new Map<string, Row[]>();
  const checkOf = new Map<string, Row>();
  let academics = new Map<string, Row>();
  if (ids.length) {
    const [docs, checks] = await Promise.all([
      request.db
        .from("deliverable_documents")
        .select("deliverable_id, document_id, document:documents(filename, title, bucket, storage_path, external_web_url)")
        .in("deliverable_id", ids)
        .eq("role", "submission"),
      request.db
        .from("deliverable_tracker_latest")
        // `*`: extracted_values is there only after 20261108000005.
        .select("*")
        .in("deliverable_id", ids),
    ]);
    if (docs.error) throw fromPostgrest(docs.error);
    if (checks.error) throw fromPostgrest(checks.error);
    for (const d of (docs.data ?? []) as unknown as Row[]) {
      const key = String(d.deliverable_id);
      documents.set(key, [...(documents.get(key) ?? []), d]);
    }
    for (const c of (checks.data ?? []) as Row[]) checkOf.set(String(c.deliverable_id), c);
    academics = await academicsFor(request.db, (checks.data ?? []) as Row[]);
  }

  for (const t of rows) {
    const inv = String(t.intake_invitation_id);
    if (!out.has(inv)) out.set(inv, new Map());
    const check = checkOf.get(String(t.id)) ?? null;
    out
      .get(inv)!
      .set(
        String(t.intake_request_id),
        toIntakeItem(t, documents.get(String(t.id)) ?? [], check, check ? (academics.get(String(check.student_id)) ?? null) : null)
      );
  }
  return out;
}

/** The student's own request card: what the invitation says, without reading it. */
export async function loadMyIntake(request: FastifyRequest) {
  const card = await loadMyIntakeCard(request);
  return card && withWaived(request, card);
}

export type MyIntakeCard = {
  invitationId: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  counselorName: string | null;
};

/** The card without the waived requests, for a caller that doesn't need them or reads them beside something else. */
export async function loadMyIntakeCard(request: FastifyRequest): Promise<MyIntakeCard | null> {
  const { data, error } = await request.db.rpc("my_intake");
  if (error) throw fromPostgrest(error);
  const row = ((data ?? []) as Row[])[0];
  if (!row) return null;
  return {
    invitationId: String(row.invitation_id),
    submittedAt: (row.submitted_at as string | null) ?? null,
    confirmedAt: (row.confirmed_at as string | null) ?? null,
    counselorName: (row.counselor_name as string | null) ?? null,
  };
}

export async function withWaived(request: FastifyRequest, card: MyIntakeCard) {
  return {
    ...card,
    // The requests the counselor confirmed over (20261101000001): the student's red card stays for these only.
    // Before that migration there are none, which is the card as it was: gone once confirmed.
    waivedRequestIds: card.confirmedAt ? await myWaivedRequestIds(request) : [],
  };
}

async function myWaivedRequestIds(request: FastifyRequest): Promise<string[]> {
  const { data, error } = await request.db.rpc("my_waived_requests");
  if (error) return [];
  return Array.isArray(data) ? (data as unknown[]).map(String) : [];
}

/** The student types an answer instead of a file. Locked once it is with the counselor. */
export async function saveMyAnswer(request: FastifyRequest, taskId: string, answer: string | null) {
  const { data: task, error } = await request.db
    .from("deliverables")
    .select("id, status, intake_request_id")
    .eq("id", taskId)
    .eq("student_id", request.auth.userId)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!task || !task.intake_request_id) throw notFound("That request isn't yours");
  if (task.status === "review" || task.status === "complete") throw conflict("This is with your consultant now.");

  const { error: updateError } = await request.db
    .from("deliverables")
    .update({ intake_answer: answer?.trim() ? answer.trim() : null, last_activity_at: new Date().toISOString() })
    .eq("id", taskId);
  if (updateError) throw fromPostgrest(updateError);
}

/**
 * Submit: everything outstanding goes to the counselor at once. The database
 * decides it is complete (submit_intake); AxIS then reads each file as advice,
 * and the counselor gets one notification and one email.
 */
export async function submitMyIntake(request: FastifyRequest): Promise<string[]> {
  // What is already with the counselor before this Submit: only items that
  // move to review now get an AxIS read and a mention to the counselor, so a
  // repeated Submit re-reads nothing and emails nobody. submit_intake returns
  // only the items it moved since 20261024000043; this keeps the rule on a
  // database without it.
  const { data: before, error: beforeError } = await request.db
    .from("deliverables")
    .select("id, status")
    .eq("student_id", request.auth.userId)
    .not("intake_request_id", "is", null);
  if (beforeError) throw fromPostgrest(beforeError);
  const alreadyWithCounselor = new Set(
    ((before ?? []) as Row[]).filter((t) => t.status === "review" || t.status === "complete").map((t) => String(t.id))
  );

  const { data, error } = await request.db.rpc("submit_intake");
  if (error) {
    if (error.code === "23514" || error.code === "P0002") throw badRequest(error.message);
    throw fromPostgrest(error);
  }
  const taskIds = ((data ?? []) as string[]).map(String).filter((id) => !alreadyWithCounselor.has(id));
  if (!taskIds.length) return [];

  const { data: docs } = await request.db
    .from("deliverable_documents")
    .select("deliverable_id, document_id")
    .in("deliverable_id", taskIds)
    .eq("role", "submission");
  for (const d of (docs ?? []) as Row[]) {
    // An item moves to review again only after the counselor sends it back
    // (the student can't take it back themselves since 20261024000044), so a
    // few reads a day per item is every honest round. On a database without
    // that migration this is what stops a loop of reads.
    const taskId = String(d.deliverable_id);
    if (!(await consumeRateLimit(`intake-read:${taskId}`, INTAKE_READS_PER_ITEM_DAY, 86_400, request.log))) continue;
    await startSubmissionReview(request, { taskId, documentId: String(d.document_id) });
  }

  // One notice and one email per Submit, at most INTAKE_NOTICES_PER_DAY a day
  // per student: an honest student submits once, and again after each item
  // the counselor sends back. The Building profile card shows every submit
  // whether or not the counselor was emailed about it.
  if (await consumeRateLimit(`intake-submit-notice:${request.auth.userId}`, INTAKE_NOTICES_PER_DAY, 86_400, request.log)) {
    await tellCounselor(request, taskIds).catch((err) => request.log.error({ err }, "intake submit notify failed"));
  }
  return taskIds;
}

/** Counselor notices (bell and email) about a student's Submit, per day. */
export const INTAKE_NOTICES_PER_DAY = 3;
/** AxIS reads of one New student item, per day. */
export const INTAKE_READS_PER_ITEM_DAY = 3;
/** How much of the student's own display name an email subject carries. */
export const SUBJECT_NAME_MAX = 60;

/** "<name> sent what you asked for", with the student's display name (which they write) cut short. */
export function intakeSubmittedHeading(fullName: unknown): string {
  const name = oneLine(String(fullName ?? ""), SUBJECT_NAME_MAX) || "Your new student";
  return `${name} sent what you asked for`;
}

async function tellCounselor(request: FastifyRequest, taskIds: string[]) {
  const svc = serviceClient();
  const counselorId = request.profile.counselor_id;
  if (!svc || !counselorId) return;
  if (!(await isCounselorApproved(svc, counselorId))) return;
  const { data: tasks } = await request.db.from("deliverables").select("title").in("id", taskIds);
  const items = ((tasks ?? []) as Row[]).map((t) => String(t.title));
  const heading = intakeSubmittedHeading(request.profile.full_name);
  // Before confirmation the items are ticked off on the Building profile card; after it that card is gone,
  // so a student who sends what the counselor confirmed over is read on their own page.
  const confirmed = Boolean((await loadMyIntake(request).catch(() => null))?.confirmedAt);
  const href = confirmed ? `/dashboard/counselor/students/${request.auth.userId}` : "/dashboard/counselor#student-profiles";

  const { error } = await svc.from("notifications").insert({
    recipient_id: counselorId,
    student_id: request.auth.userId,
    kind: "invite",
    urgency: "normal",
    title: heading,
    body: confirmed
      ? `Open their page to look at ${items.length ? items.join(", ") : "it"}.`
      : items.length
        ? `Check each one off on Overview: ${items.join(", ")}.`
        : "Check it off on Overview.",
    href,
    action_items: items.slice(0, 5),
    created_by: request.auth.userId,
  });
  if (error) request.log.error({ err: error }, "intake submit notification insert failed");

  const { data: counselor } = await svc.from("profiles").select("email").eq("id", counselorId).maybeSingle();
  const to = (counselor?.email as string | null) ?? null;
  if (!to) return;
  const template = {
    heading,
    paragraphs: ["Open Overview to look through each item, check off what you received, and confirm the student."],
    bullets: items.slice(0, 8),
    cta: { label: "Open Overview", url: `${env.APP_URL}${href}` },
  };
  await sendEmail({
    to,
    subject: heading.slice(0, 150),
    html: brandedEmail(template),
    text: brandedText(template),
    template: "intake-submitted-counselor",
    student_id: request.auth.userId,
    recipient_id: counselorId,
    recipient_kind: "counselor",
    logger: request.log,
  });
}

/**
 * Whether the profile an invitation names as having accepted it is really a
 * student on the caller's roster. Only accept_invitation should write the
 * accepted state, but a database without 20261024000023 still lets a
 * counselor write it on their own invitation, so the API never acts on an
 * acceptance (emails, notifications, task changes) that the roster doesn't
 * bear out. Read on the caller's client: RLS shows a counselor only their own
 * students. An errored read throws (fail closed).
 */
export async function acceptedStudentOnRoster(request: FastifyRequest, studentId: string): Promise<boolean> {
  const { data, error } = await request.db
    .from("profiles")
    .select("id, role, counselor_id")
    .eq("id", studentId)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  return isRosterStudent(data as Row | null, request.auth.userId);
}

/** The pure half of acceptedStudentOnRoster. */
export function isRosterStudent(profile: Row | null, counselorId: string): boolean {
  return !!profile && profile.role === "student" && profile.counselor_id === counselorId;
}

/**
 * The counselor sends one item back: the task returns to the student with the
 * note, the files they attached come off it (they stay in My documents), and
 * Submit opens again. The student hears by notification and email.
 */
export async function sendItemBack(
  request: FastifyRequest,
  inv: { id: string; acceptedBy: string },
  taskId: string,
  title: string,
  note: string
) {
  const { error } = await request.db
    .from("deliverables")
    .update({ status: "in-progress", sent_back_note: note, progress_pct: 0 })
    .eq("id", taskId);
  if (error) throw fromPostgrest(error);
  const { error: detachError } = await request.db
    .from("deliverable_documents")
    .delete()
    .eq("deliverable_id", taskId)
    .eq("role", "submission");
  if (detachError) throw fromPostgrest(detachError);
  const { error: invError } = await request.db.from("invitations").update({ submitted_at: null }).eq("id", inv.id);
  if (invError) throw fromPostgrest(invError);

  const svc = serviceClient();
  if (!svc) return;
  const heading = oneLine(`Your consultant needs your ${title} again`, 200);
  await svc.from("notifications").insert({
    recipient_id: inv.acceptedBy,
    student_id: inv.acceptedBy,
    kind: "invite",
    urgency: "high",
    title: heading,
    body: note,
    href: "/dashboard/student",
    action_items: [],
    created_by: request.auth.userId,
  });
  const { data: student } = await svc.from("profiles").select("email").eq("id", inv.acceptedBy).maybeSingle();
  const to = (student?.email as string | null) ?? null;
  if (!to) return;
  const template = {
    heading,
    paragraphs: [note],
    cta: { label: "Open your dashboard", url: `${env.APP_URL}/dashboard/student` },
  };
  await sendEmail({
    to,
    subject: heading.slice(0, 150),
    html: brandedEmail(template),
    text: brandedText(template),
    template: "intake-sent-back-student",
    student_id: inv.acceptedBy,
    deliverable_id: taskId,
    recipient_id: inv.acceptedBy,
    recipient_kind: "student",
    logger: request.log,
  }).catch((err) => request.log.error({ err }, "send-back email failed"));
}
