/**
 * Contact Pipeline (demo v7-v10) and its Payment Tracker (v8).
 *
 * Families from first inquiry to active student, as stage columns of cards.
 * Everything here is the practice's private CRM: counselor-only, scoped to the
 * caller's workspace (their firm's, or their own when solo) by RLS, with the
 * workspace read through `lib/crm.ts`. Students never reach any of it.
 *
 * Multi-row operations (seeding the default stages, deleting a stage and
 * moving its contacts, reordering, writing a dragged layout back) are single
 * database functions so a half-applied drag can't leave the board torn.
 *
 * A contact becomes a student through the normal email invitation
 * (`POST /pipeline/contacts/:id/invite`, via lib/invites.ts createInvitation);
 * the contact keeps the invitation, and a trigger fills `studentId` when it
 * is accepted, at which point the four sections open the real student.
 *
 * Money is integer cents. Balances and statuses are derived on every read by
 * lib/payments.ts and never stored.
 *
 * Card payments (Stripe Connect, 20261102000001): once the practice's Stripe
 * account takes charges, an open invoice has a pay link (`GET
 * /invoices/:id/pay-link`), the invoice email carries one, and Stripe's
 * webhook records what the family pays (routes/stripeWebhook.ts). A payment
 * taken by card can't be removed here: it is refunded in Stripe.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { crmError, fillTemplate, loadWorkspace, paragraphs, todayIn, workspaceFrom, type Workspace } from "../lib/crm.js";
import { brandedEmail, brandedText, sendEmail, sendSms } from "../lib/email.js";
import { invoiceStatus, practiceFrom, readPractice, type PracticeIdentity } from "../lib/invoiceDocument.js";
import { draftInvoice, draftStatus, invoiceEmail, type InvoiceDraft } from "../lib/invoiceSend.js";
import {
  checkAgreementRecipients,
  checkInvoiceAgreement,
  type DraftSender,
  goesOnlyToFamily,
  INVOICE_AGREEMENT_TEMPLATE,
  invoiceAgreementInput,
  issueInvoiceAgreement,
  resolveInvoiceAgreement,
  withAgreementSubject,
} from "../lib/invoiceAgreement.js";
import { contactTextBody, guardianFootnote } from "../lib/parentCopy.js";
import { replyAddressFor } from "../lib/replyRouting.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { activeStudentMessage, isValidPhone, missingForActiveStudent } from "../lib/contactRules.js";
import { createInvitation } from "../lib/invites.js";
import { contactHasSignedAgreement, isSignedAgreementRestrict, SIGNED_AGREEMENT_CONTACT_MESSAGE } from "../lib/agreements.js";
import { enforceQuota, limit } from "../lib/limits.js";
import { listRead } from "../lib/listReads.js";
import { readCardIssues, withCardIssues } from "../lib/cardIssues.js";
import { deriveAccount, formatUsd, PAYMENT_METHODS, planInvoice, planLine, planPayment, totals, type AccountDTO } from "../lib/payments.js";
import {
  CONTACT_EXTRA_COLUMNS,
  extrasUnavailable,
  FOLLOWUP_COLUMNS,
  NO_FOLLOWUPS,
  pipelineExtrasReady,
  summarizeFollowups,
  type FollowupSummary,
} from "../lib/pipelineExtras.js";
import { serializeErr } from "../lib/requestLog.js";
import { isResultsNotApplied } from "../lib/resultsAvailability.js";
import { invoiceOwed, payLinkBlock, stripeUnavailable } from "../lib/stripeConnect.js";
import { mintPayLink, practiceAccount, stripeConfigured } from "../lib/stripePractice.js";
import { serviceClient } from "../lib/supabase.js";
import { sendFamilyAddressNotices } from "../lib/familyAddressNotice.js";
import { buildExtras, composerUnavailable, practiceIdOf, readStyle, settingsError, sourceFromInvoiceRow, type InvoiceExtras } from "../lib/invoiceSettings.js";
import { composerFields, composerProblem, hasComposerFields, toStoredLines } from "../lib/invoiceComposer.js";
import { snapshotOf, styleFields } from "../lib/invoiceStyle.js";
import { takesCardMethod } from "../lib/paymentMethods.js";
import { textingAvailable, textingUnavailable } from "../lib/invoiceTexting.js";
import { contractAttachment } from "../lib/invoiceAgreement.js";
import { isResultsNotApplied as columnsMissing } from "../lib/resultsAvailability.js";
import { templateToPackage, toTemplateDTO } from "../lib/packageTemplates.js";

type Row = Record<string, unknown>;

export const LIFECYCLE_GROUPS = ["prospect", "lead", "client", "current"] as const;
export type LifecycleGroup = (typeof LIFECYCLE_GROUPS)[number];

const uuid = z.string().uuid();
const idParam = z.object({ id: uuid }).strict();
const shortText = (max: number) => z.string().trim().max(max);
const optionalEmail = z.union([z.literal(""), z.string().trim().toLowerCase().email().max(320)]);
const optionalPhone = z.union([z.literal(""), shortText(40).refine(isValidPhone, "Enter a valid phone number, 10 to 15 digits")]);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date");

/** The info-card fields a contact carries before they are a student. */
const contactInfo = z
  .object({
    address: shortText(300),
    gender: shortText(60),
    birthday: shortText(20),
    citizenship: shortText(60),
    highSchool: shortText(200),
    firstGen: shortText(20),
    livingWithParent: shortText(20),
    maritalStatus: shortText(40),
    gpaWeighted: shortText(10),
    gpaUnweighted: shortText(10),
    classRank: shortText(40),
    sat: shortText(10),
    act: shortText(10),
    rigor: shortText(200),
    intendedMajors: shortText(300),
  })
  .partial()
  .strict();

/** "New contact" and friends are what an unsaved form says, not a family's name. */
const PLACEHOLDER_NAME = /^(new contact|new student|untitled( contact)?|unnamed|name|student name)$/i;
const contactName = shortText(200).refine((n) => n.length > 0 && !PLACEHOLDER_NAME.test(n), {
  message: "Give the contact a name first",
});

const contactFields = {
  studentName: contactName,
  gradYear: z.number().int().min(2000).max(2100).nullable(),
  studentEmail: optionalEmail,
  studentPhone: optionalPhone,
  parentName: shortText(200),
  parentEmail: optionalEmail,
  parentPhone: optionalPhone,
  nextStep: shortText(300),
  ownerId: uuid.nullable(),
  info: contactInfo,
  source: shortText(80),
};

/** Won, lost or still open; a reason goes with "lost" only. */
const CONTACT_STATUSES = ["open", "won", "lost"] as const;
type ContactStatus = (typeof CONTACT_STATUSES)[number];
const statusFields = {
  status: z.enum(CONTACT_STATUSES),
  lostReason: shortText(300),
};

const CONTACT_COLUMNS_BASE =
  "id, firm_id, counselor_id, stage_id, position, student_name, grad_year, student_email, student_phone, " +
  "parent_name, parent_email, parent_phone, next_step, owner_id, info, stage_entered_at, invitation_id, " +
  "invited_at, student_id, created_at, updated_at";

/** The extra columns only once the history migration is in (20261028000003). */
async function contactColumns(request: FastifyRequest): Promise<string> {
  return (await pipelineExtrasReady(request)) ? `${CONTACT_COLUMNS_BASE}, ${CONTACT_EXTRA_COLUMNS}` : CONTACT_COLUMNS_BASE;
}

const STAGE_COLUMNS = "id, name, position, lifecycle_group";

// ---- Serializers -----------------------------------------------------------

export function toStage(r: Row) {
  return {
    id: String(r.id),
    name: String(r.name),
    position: Number(r.position ?? 0),
    lifecycleGroup: String(r.lifecycle_group) as LifecycleGroup,
  };
}

export type ContactConversion = "not-invited" | "invited" | "joined";

function daysBetween(fromIso: string, today: string, timezone: string | null): number {
  const from = todayAt(new Date(fromIso), timezone);
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

function todayAt(d: Date, timezone: string | null): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone?.trim() || "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function toContact(
  r: Row,
  ctx: {
    today: string;
    timezone: string | null;
    groups: Map<string, LifecycleGroup>;
    /** Open follow-ups per contact; absent before the history migration. */
    followups?: Map<string, FollowupSummary>;
  }
) {
  const stageId = String(r.stage_id);
  const studentId = (r.student_id as string | null) ?? null;
  const invitationId = (r.invitation_id as string | null) ?? null;
  const followups = ctx.followups?.get(String(r.id)) ?? NO_FOLLOWUPS;
  return {
    id: String(r.id),
    stageId,
    lifecycleGroup: ctx.groups.get(stageId) ?? "prospect",
    position: Number(r.position ?? 0),
    studentName: String(r.student_name ?? ""),
    gradYear: (r.grad_year as number | null) ?? null,
    studentEmail: String(r.student_email ?? ""),
    studentPhone: String(r.student_phone ?? ""),
    parentName: String(r.parent_name ?? ""),
    parentEmail: String(r.parent_email ?? ""),
    parentPhone: String(r.parent_phone ?? ""),
    nextStep: String(r.next_step ?? ""),
    ownerId: (r.owner_id as string | null) ?? null,
    info: (r.info as Record<string, string> | null) ?? {},
    stageEnteredAt: String(r.stage_entered_at),
    daysInStage: daysBetween(String(r.stage_entered_at), ctx.today, ctx.timezone),
    conversion: (studentId ? "joined" : invitationId ? "invited" : "not-invited") as ContactConversion,
    invitationId,
    invitedAt: (r.invited_at as string | null) ?? null,
    studentId,
    source: String(r.source ?? ""),
    status: ((r.status as ContactStatus | undefined) ?? "open") as ContactStatus,
    lostReason: String(r.lost_reason ?? ""),
    lastContactedAt: (r.last_contacted_at as string | null | undefined) ?? null,
    openFollowups: followups.openFollowups,
    nextFollowup: followups.nextFollowup,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export type ContactDTO = ReturnType<typeof toContact>;

// ---- Helpers ---------------------------------------------------------------

async function workspaceStages(request: FastifyRequest, ws: Workspace): Promise<Row[]> {
  let q = request.db.from("pipeline_stages").select(STAGE_COLUMNS);
  q = ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null).eq("counselor_id", request.auth.userId);
  const { data, error } = await q.order("position").order("created_at").limit(200);
  if (error) throw crmError(error);
  return (data ?? []) as unknown as Row[];
}

async function loadContactRow(request: FastifyRequest, id: string): Promise<Row> {
  const { data, error } = await request.db
    .from("pipeline_contacts")
    .select(await contactColumns(request))
    .eq("id", id)
    .maybeSingle();
  if (error) throw crmError(error);
  if (!data) throw notFound("That contact isn't in your pipeline");
  return data as unknown as Row;
}

/**
 * A card can only enter a "current" (Active student) stage with a student
 * email, a phone and an address on it. `fields` overlays what this request
 * changes on the card. Cards already in a current stage are never held up.
 */
async function assertActiveStudentReady(
  request: FastifyRequest,
  ws: Workspace,
  moves: { row: Row; toStageId: string; fields?: { studentEmail?: string; studentPhone?: string; parentPhone?: string; address?: string } }[]
): Promise<void> {
  if (moves.length === 0) return;
  const groups = new Map((await workspaceStages(request, ws)).map((st) => [String(st.id), String(st.lifecycle_group)]));
  for (const { row, toStageId, fields } of moves) {
    if (groups.get(toStageId) !== "current" || groups.get(String(row.stage_id)) === "current") continue;
    const info = (row.info as Record<string, string> | null) ?? {};
    const missing = missingForActiveStudent({
      studentEmail: fields?.studentEmail ?? String(row.student_email ?? ""),
      studentPhone: fields?.studentPhone ?? String(row.student_phone ?? ""),
      parentPhone: fields?.parentPhone ?? String(row.parent_phone ?? ""),
      address: fields?.address ?? info.address,
    });
    if (missing.length > 0) {
      throw new HttpError(409, activeStudentMessage(String(row.student_name ?? ""), missing), "active_student_info_required");
    }
  }
}

/**
 * Open follow-ups, summarised per contact: the whole workspace's for the board,
 * or one contact's after a single-card write. Empty before the migration.
 */
async function openFollowupSummaries(
  request: FastifyRequest,
  ws: Workspace,
  today: string,
  contactId?: string
): Promise<Map<string, FollowupSummary> | undefined> {
  if (!(await pipelineExtrasReady(request))) return undefined;
  let q = request.db.from("pipeline_followups").select(FOLLOWUP_COLUMNS).eq("done", false);
  if (contactId) q = q.eq("contact_id", contactId);
  else q = ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null).eq("counselor_id", request.auth.userId);
  const { data, error } = await q.order("due_on", { ascending: true, nullsFirst: false }).limit(5000);
  if (error) throw crmError(error);
  return summarizeFollowups((data ?? []) as unknown as Row[], today);
}

async function contactContext(request: FastifyRequest, ws: Workspace, contactId?: string) {
  const today = todayIn(request.profile.timezone);
  const [stages, followups] = await Promise.all([
    workspaceStages(request, ws),
    openFollowupSummaries(request, ws, today, contactId),
  ]);
  return {
    today,
    timezone: request.profile.timezone,
    groups: new Map(stages.map((s) => [String(s.id), String(s.lifecycle_group) as LifecycleGroup])),
    followups,
  };
}

async function serializeOne(request: FastifyRequest, ws: Workspace, row: Row) {
  return toContact(row, await contactContext(request, ws, String(row.id)));
}

/** The workspace's consultants (for the Owner picker), names only. */
export async function consultants(request: FastifyRequest): Promise<{ id: string; name: string }[]> {
  const { data, error } = await request.db.rpc("firm_consultants");
  if (error) throw crmError(error);
  return ((data ?? []) as Row[]).map((r) => ({ id: String(r.profile_id), name: String(r.full_name ?? "") }));
}

function contactPatchToRow(
  b: Partial<z.infer<z.ZodObject<typeof contactFields>>> & { status?: ContactStatus; lostReason?: string }
): Row {
  const row: Row = {};
  if (b.source !== undefined) row.source = b.source;
  if (b.status !== undefined) row.status = b.status;
  if (b.lostReason !== undefined) row.lost_reason = b.lostReason;
  if (b.studentName !== undefined) row.student_name = b.studentName;
  if (b.gradYear !== undefined) row.grad_year = b.gradYear;
  if (b.studentEmail !== undefined) row.student_email = b.studentEmail;
  if (b.studentPhone !== undefined) row.student_phone = b.studentPhone;
  if (b.parentName !== undefined) row.parent_name = b.parentName;
  if (b.parentEmail !== undefined) row.parent_email = b.parentEmail;
  if (b.parentPhone !== undefined) row.parent_phone = b.parentPhone;
  if (b.nextStep !== undefined) row.next_step = b.nextStep;
  if (b.ownerId !== undefined) row.owner_id = b.ownerId;
  return row;
}

/**
 * A contact in the workspace (lost ones too) whose student or parent email is
 * one of these, other than `exceptId` (the card being edited).
 */
async function findContactByEmail(
  request: FastifyRequest,
  ws: Workspace,
  emails: string[],
  exceptId?: string
): Promise<Row | null> {
  for (const column of ["student_email", "parent_email"] as const) {
    let q = request.db.from("pipeline_contacts").select("id, student_name").in(column, emails);
    if (exceptId) q = q.neq("id", exceptId);
    q = ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null).eq("counselor_id", request.auth.userId);
    const { data, error } = await q.limit(1);
    if (error) throw crmError(error);
    const hit = (data ?? [])[0] as Row | undefined;
    if (hit) return hit;
  }
  return null;
}

async function nextPosition(request: FastifyRequest, stageId: string): Promise<number> {
  const { data, error } = await request.db
    .from("pipeline_contacts")
    .select("position")
    .eq("stage_id", stageId)
    .order("position", { ascending: false })
    .limit(1);
  if (error) throw crmError(error);
  const top = (data ?? [])[0] as Row | undefined;
  return top ? Number(top.position) + 1 : 0;
}

/** Billing is for the firm's owners/admins and the contact's owner (RLS: crm_can_bill). */
// ---- Payment credits (20261029000001) ----------------------------------------
// A zero-row probe; ready is kept for the process, missing for 30 s. Until the
// migration is applied an overpayment and a refund are refused (409
// payment_credits_unavailable) and invoices apply no credit.

const CREDITS_RECHECK_MS = 30_000;
let creditsReady = false;
let creditsMissingAt = 0;

export async function paymentCreditsReady(request: FastifyRequest): Promise<boolean> {
  if (creditsReady) return true;
  if (Date.now() - creditsMissingAt < CREDITS_RECHECK_MS) return false;
  const [pay, inv, ref] = await Promise.all([
    request.db.from("pipeline_payments").select("credit_cents").limit(0),
    request.db.from("pipeline_invoices").select("credit_applied_cents").limit(0),
    request.db.from("pipeline_credit_refunds").select("id").limit(0),
  ]);
  const error = pay.error ?? inv.error ?? ref.error;
  if (!error) {
    creditsReady = true;
    return true;
  }
  if (isResultsNotApplied(error)) {
    creditsMissingAt = Date.now();
    return false;
  }
  throw crmError(error);
}

const creditsUnavailable = () =>
  new HttpError(409, "Recording credit isn't switched on yet. Record the payment for what's left on the package.", "payment_credits_unavailable");

/** The database refused spending more credit than the family holds (a race, or a forged row). */
function isCreditGuard(error: { code?: string; message?: string } | null): boolean {
  return error?.code === "23514" && /credit than this family holds|pipeline_credit/.test(error.message ?? "");
}

async function loadAccount(request: FastifyRequest, contactId: string): Promise<AccountDTO | null> {
  const credits = await paymentCreditsReady(request);
  const [pkg, invoices, payments, refunds] = await Promise.all([
    request.db.from("pipeline_packages").select("*").eq("contact_id", contactId).maybeSingle(),
    request.db.from("pipeline_invoices").select("*").eq("contact_id", contactId).limit(500),
    request.db.from("pipeline_payments").select("*").eq("contact_id", contactId).limit(500),
    credits
      ? request.db.from("pipeline_credit_refunds").select("*").eq("contact_id", contactId).limit(500)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (pkg.error) throw crmError(pkg.error);
  if (invoices.error) throw crmError(invoices.error);
  if (payments.error) throw crmError(payments.error);
  if (refunds.error) throw crmError(refunds.error);
  if (!pkg.data) return null;
  const account = deriveAccount(
    pkg.data as Row,
    (invoices.data ?? []) as Row[],
    (payments.data ?? []) as Row[],
    todayIn(request.profile.timezone),
    (refunds.data ?? []) as Row[]
  );
  return withCardIssues(account, await cardIssuesFor(request, [contactId]), (payments.data ?? []) as Row[]);
}

/** Failed card payments and disputes (lib/cardIssues.ts). Never fails the tracker: without them it reads as before. */
async function cardIssuesFor(request: FastifyRequest, contactIds: string[]): Promise<Row[]> {
  try {
    return await readCardIssues(request.db, contactIds);
  } catch (err) {
    request.log.warn({ err: serializeErr(err) }, "pipeline: could not read card issues");
    return [];
  }
}

/** The invoice email, the same for the preview and the send. A pay link adds a "Pay by card" button. */
/**
 * Who a family hears from and where a reply goes, for every email a counselor
 * sends from the pipeline: their name on the From line, and a Reply-To that
 * lands the family's answer on this contact's timeline (the counselor's own
 * address when reply routing isn't switched on). The contact was just read on
 * the caller's own client, so the route is theirs to mint.
 */
async function senderFields(
  request: FastifyRequest,
  contactId: string,
  party: "parent" | "student"
): Promise<{ fromName: string | null; replyTo?: string }> {
  const routed = await replyAddressFor({ counselorId: request.auth.userId, party, contactId }, request.log);
  const replyTo = routed ?? request.profile.email ?? undefined;
  return { fromName: request.profile.full_name ?? null, ...(replyTo ? { replyTo } : {}) };
}

/** The practice an invoice to this contact comes from (its firm, or its solo counselor). */
function practiceOf(request: FastifyRequest, contact: Row): Promise<PracticeIdentity> {
  const counselorId = String(contact.counselor_id);
  const firmId = (contact.firm_id as string | null) ?? null;
  // A solo counselor's own name is already on the request; anyone else's is read.
  const own = !firmId && counselorId === request.auth.userId ? request.profile.full_name ?? null : null;
  return readPractice(request.db, { firmId, counselorId }, own);
}

/**
 * The signer of a drafted contract: the caller, with the practice name the acceptance emails use (the firm's name,
 * else the sender's own). Read only when a draft is attached.
 */
async function draftSender(request: FastifyRequest, contact: Row, input: object | undefined): Promise<DraftSender | undefined> {
  if (!input || !("draftId" in input)) return undefined;
  const counselorName = request.profile.full_name ?? "";
  const firmId = (contact.firm_id as string | null) ?? null;
  const practiceName = (await readPractice(request.db, { firmId, counselorId: request.auth.userId }, counselorName || null)).name;
  return { counselorId: request.auth.userId, counselorName, practiceName };
}

async function requireAccount(request: FastifyRequest, contactId: string): Promise<AccountDTO> {
  // Visible contact first, so "no package" and "not yours" read differently.
  await loadContactRow(request, contactId);
  const account = await loadAccount(request, contactId);
  if (!account) {
    throw notFound("Set up a package for this family first, or ask a firm admin to");
  }
  return account;
}

/**
 * A pay link for an invoice when the practice takes cards, else null. Never
 * fails the caller: an invoice still goes out without one. Only for the email or
 * text going to the family (never return this url to the caller). `family`: the
 * message goes to the card's family address and nobody else (`goesOnlyToFamily`);
 * only then is the token marked `sentToFamily`, which lets the pay page offer the
 * invoice's agreement.
 */
async function payLinkIfCards(request: FastifyRequest, invoice: Row, owedCents: number, family: boolean): Promise<string | null> {
  if (owedCents <= 0) return null;
  try {
    if (!(await stripeConfigured(request.db))) return null;
    const acct = await practiceAccount(request.db, String(invoice.number_scope));
    if (acct?.charges_enabled !== true) return null;
    return await mintPayLink(serviceClient(), String(invoice.id), request.auth.userId, { sentToFamily: family, fallback: request.db });
  } catch (err) {
    request.log.warn({ err: serializeErr(err) }, "pipeline: could not make a pay link");
    return null;
  }
}

/**
 * The invoice's own page link when it has no card button (it names ways to pay that aren't card, or the practice
 * doesn't take cards yet): a pay token the page opens with, view only. Never fails the caller: without the card
 * migration (no tokens table) there is simply no link.
 */
async function viewLinkFor(request: FastifyRequest, invoice: Row, family: boolean): Promise<string | null> {
  try {
    return await mintPayLink(serviceClient(), String(invoice.id), request.auth.userId, { sentToFamily: family, fallback: request.db });
  } catch (err) {
    request.log.warn({ err: serializeErr(err) }, "pipeline: could not make a view link");
    return null;
  }
}

/** Whether an invoice from this practice would carry a pay link (the Send preview's button). Mints nothing. */
async function takesCards(request: FastifyRequest, practiceId: string): Promise<boolean> {
  try {
    if (!(await stripeConfigured(request.db))) return false;
    return (await practiceAccount(request.db, practiceId))?.charges_enabled === true;
  } catch {
    return false;
  }
}

/** Create or change a family's package (the PUT and the from-template copy share it). */
async function savePackage(
  request: FastifyRequest,
  id: string,
  b: { packageName: string; totalCents: number; installments: number; durationMonths?: number | null }
): Promise<AccountDTO> {
  await loadContactRow(request, id);

  const existing = await request.db.from("pipeline_packages").select("contact_id").eq("contact_id", id).maybeSingle();
  if (existing.error) throw crmError(existing.error);
  const row = {
    package_name: b.packageName,
    total_cents: b.totalCents,
    installments: b.installments,
    ...(b.durationMonths !== undefined ? { duration_months: b.durationMonths } : {}),
  };
  const { error } = existing.data
    ? await request.db.from("pipeline_packages").update(row).eq("contact_id", id)
    : await request.db.from("pipeline_packages").insert({ ...row, contact_id: id, created_by: request.auth.userId });
  if (error) {
    if (error.code === "42501") throw forbidden("Only a firm admin or this family's owner can bill them");
    // The package-length migration isn't applied: say so, the app resends without it.
    if (error.code === "42703" && b.durationMonths !== undefined) {
      throw new HttpError(503, "Package length isn't switched on yet", "package_duration_unavailable");
    }
    throw crmError(error);
  }
  const account = await loadAccount(request, id);
  if (!account) throw forbidden("Only a firm admin or this family's owner can bill them");
  return account;
}

/** `pipeline_board_read`; null for someone with no practice workspace. */
type BoardRead = { firm_id: string | null; is_admin: boolean; stages: Row[]; contacts: Row[]; followups: Row[]; consultants: Row[] };

/** Everything the Payment Tracker is derived from: `payment_tracker_read`, or the reads it replaces. */
type TrackerRows = {
  contacts: Row[];
  packages: Row[];
  invoices: Row[];
  payments: Row[];
  refunds: Row[];
  cardIssues: Row[];
};
type TrackerRead = TrackerRows & { firm_id: string | null; is_admin: boolean; practice: Row | null };

/** The tracker's page from its rows: every family with a package and its derived balances, then those without one. */
export function trackerPage(rows: TrackerRows, o: { today: string; userId: string; isAdmin: boolean }) {
  const group = (list: Row[]) => {
    const m = new Map<string, Row[]>();
    for (const r of list) {
      const k = String(r.contact_id);
      const hit = m.get(k);
      if (hit) hit.push(r);
      else m.set(k, [r]);
    }
    return m;
  };
  const inv = group(rows.invoices);
  const pay = group(rows.payments);
  const ref = group(rows.refunds);
  const issues = group(rows.cardIssues);
  const accounts = rows.packages.map((p) => {
    const id = String(p.contact_id);
    const payments = pay.get(id) ?? [];
    return withCardIssues(deriveAccount(p, inv.get(id) ?? [], payments, o.today, ref.get(id) ?? []), issues.get(id) ?? [], payments);
  });
  const billed = new Set(accounts.map((a) => a.contactId));
  const unbilled = rows.contacts
    .filter((c) => !billed.has(String(c.id)) && (o.isAdmin || c.owner_id === o.userId))
    .map((c) => ({ contactId: String(c.id), studentName: String(c.student_name ?? "") }));
  return { today: o.today, accounts, totals: totals(accounts), unbilled, canBillAll: o.isAdmin };
}

export default async function pipelineRoutes(app: FastifyInstance) {
  const counselor = [app.authenticate, requireRole("counselor")];
  const read = (name: string, max = 120) => [...counselor, limit(name, max, 60)];
  const write = (name: string, max = 120) => [...counselor, limit(name, max, 60)];

  // ---- Board -----------------------------------------------------------------

  /** The whole board: stages (seeded on first open), contacts, consultants. */
  app.get("/", { preHandler: read("pipeline:board") }, async (request) => {
    const board = await listRead<BoardRead | null>(request.db, "pipeline_board_read", {}, crmError);
    // One trip (migration 20261223300003). A board with no stages is a practice's first open: the reads below seed it.
    const own = board === undefined ? null : workspaceFrom(board);
    if (board && own && board.stages.length > 0) {
      const today = todayIn(request.profile.timezone);
      const ctx = {
        today,
        timezone: request.profile.timezone,
        groups: new Map(board.stages.map((s) => [String(s.id), String(s.lifecycle_group) as LifecycleGroup])),
        followups: summarizeFollowups(board.followups, today),
      };
      return {
        workspace: { firmId: own.firmId, isAdmin: own.isAdmin },
        historyEnabled: true, // the function reads the history columns, so it exists only where they do
        stages: board.stages.map(toStage),
        contacts: board.contacts.map((r) => toContact(r, ctx)),
        consultants: board.consultants.map((r) => ({ id: String(r.profile_id), name: String(r.full_name ?? "") })),
      };
    }

    const ws = await loadWorkspace(request);
    const history = await pipelineExtrasReady(request);
    const today = todayIn(request.profile.timezone);
    // The stages wait for the seed; the contacts and the consultants don't, so
    // they go out alongside it. A lost contact leaves the board (GET /lost).
    let q = request.db.from("pipeline_contacts").select(await contactColumns(request));
    q = ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null).eq("counselor_id", request.auth.userId);
    if (history) q = q.neq("status", "lost");
    const [stages, { data, error }, people, followups] = await Promise.all([
      (async () => {
        const seeded = await request.db.rpc("ensure_pipeline_stages");
        if (seeded.error) throw crmError(seeded.error);
        return workspaceStages(request, ws);
      })(),
      q.order("position").order("created_at").limit(2000),
      consultants(request),
      openFollowupSummaries(request, ws, today),
    ]);
    if (error) throw crmError(error);

    const ctx = {
      today,
      timezone: request.profile.timezone,
      groups: new Map(stages.map((s) => [String(s.id), String(s.lifecycle_group) as LifecycleGroup])),
      followups,
    };
    return {
      workspace: { firmId: ws.firmId, isAdmin: ws.isAdmin },
      // False until the history migration is applied; the app hides the timeline and follow-ups.
      historyEnabled: history,
      stages: stages.map(toStage),
      contacts: ((data ?? []) as unknown as Row[]).map((r) => toContact(r, ctx)),
      consultants: people,
    };
  });

  /** Contacts marked lost, newest first, so one can be reopened (`PATCH` status "open"). */
  app.get("/lost", { preHandler: read("pipeline:lost") }, async (request) => {
    if (!(await pipelineExtrasReady(request))) throw extrasUnavailable();
    const ws = await loadWorkspace(request);
    let q = request.db.from("pipeline_contacts").select(await contactColumns(request)).eq("status", "lost");
    q = ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null).eq("counselor_id", request.auth.userId);
    const { data, error } = await q.order("updated_at", { ascending: false }).limit(500);
    if (error) throw crmError(error);
    const ctx = await contactContext(request, ws);
    return { contacts: ((data ?? []) as unknown as Row[]).map((r) => toContact(r, ctx)) };
  });

  /**
   * Write a dragged layout back: { stageId: [contactId, ...] } in order. `moved` is the card that was dragged: only it
   * may change stage, so a board opened before a teammate's move can't undo that move. Without it (an older app, AxIS)
   * every listed card is written into the stage it is listed under.
   */
  app.put("/layout", { preHandler: write("pipeline:layout", 240) }, async (request) => {
    const b = z
      .object({ layout: z.record(uuid, z.array(uuid).max(2000)), moved: uuid.optional() })
      .strict()
      .parse(request.body);
    if (Object.keys(b.layout).length > 200) throw badRequest("Too many stages in one layout");
    // A drop into an Active student column must carry the contact details the
    // board asked for; the app prompts for them first, this keeps a stale or
    // hand-made request honest.
    const ws = await loadWorkspace(request);
    const placed = new Map<string, string>();
    for (const [stageId, ids] of Object.entries(b.layout)) for (const id of ids) placed.set(id, stageId);
    if (b.moved && !placed.has(b.moved)) throw badRequest("The moved card must be in the layout");
    const checkReady = async (ids: string[]): Promise<void> => {
      if (ids.length === 0) return;
      const { data, error: rowsError } = await request.db
        .from("pipeline_contacts")
        .select("id, stage_id, student_name, student_email, student_phone, parent_phone, info")
        .in("id", ids);
      if (rowsError) throw crmError(rowsError);
      await assertActiveStudentReady(
        request,
        ws,
        ((data ?? []) as unknown as Row[])
          .filter((row) => placed.get(String(row.id)) !== String(row.stage_id))
          .map((row) => ({ row, toStageId: placed.get(String(row.id)) as string }))
      );
    };
    if (b.moved) {
      await checkReady([b.moved]);
      const { error } = await request.db.rpc("move_pipeline_card", { p_layout: b.layout, p_moved: b.moved });
      if (!error) return { ok: true };
      // Before 20261229700001 is applied there is no such function: write the whole layout, as before.
      if (error.code !== "PGRST202" && error.code !== "42883") throw crmError(error);
    }
    await checkReady([...placed.keys()]);
    const { error } = await request.db.rpc("apply_pipeline_layout", { p_layout: b.layout });
    if (error) throw crmError(error);
    return { ok: true };
  });

  // ---- Stages ----------------------------------------------------------------

  app.post("/stages", { preHandler: write("pipeline:stages") }, async (request, reply) => {
    const b = z
      .object({
        name: z.string().trim().min(1).max(120).default("New stage"),
        lifecycleGroup: z.enum(LIFECYCLE_GROUPS).default("prospect"),
      })
      .strict()
      .parse(request.body ?? {});
    const ws = await loadWorkspace(request);
    const stages = await workspaceStages(request, ws);
    if (stages.length >= 40) throw badRequest("A pipeline can have at most 40 stages");

    const { data, error } = await request.db
      .from("pipeline_stages")
      .insert({
        firm_id: ws.firmId,
        counselor_id: request.auth.userId,
        name: b.name,
        lifecycle_group: b.lifecycleGroup,
        position: stages.length,
      })
      .select(STAGE_COLUMNS)
      .single();
    if (error) throw crmError(error);
    return reply.code(201).send(toStage(data as unknown as Row));
  });

  /** Rename in place, or move the stage to another lifecycle group. */
  app.patch("/stages/:id", { preHandler: write("pipeline:stages") }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        lifecycleGroup: z.enum(LIFECYCLE_GROUPS).optional(),
      })
      .strict()
      .parse(request.body);
    const update: Row = {};
    if (b.name !== undefined) update.name = b.name;
    if (b.lifecycleGroup !== undefined) update.lifecycle_group = b.lifecycleGroup;
    if (Object.keys(update).length === 0) throw badRequest("Nothing to change");

    const { data, error } = await request.db
      .from("pipeline_stages")
      .update(update)
      .eq("id", id)
      .select(STAGE_COLUMNS)
      .maybeSingle();
    if (error) throw crmError(error);
    if (!data) throw notFound("That stage isn't in your pipeline");
    return toStage(data as unknown as Row);
  });

  /** Drag & drop to re-order: every stage id, in the new order. */
  app.put("/stages/order", { preHandler: write("pipeline:stages") }, async (request) => {
    const b = z.object({ ids: z.array(uuid).min(1).max(40) }).strict().parse(request.body);
    const { error } = await request.db.rpc("reorder_pipeline_stages", { p_ids: b.ids });
    if (error) throw crmError(error);
    const ws = await loadWorkspace(request);
    return (await workspaceStages(request, ws)).map(toStage);
  });

  /** Delete a stage; its contacts move to the stage before it (the first's go to the last). */
  app.delete("/stages/:id", { preHandler: write("pipeline:stages") }, async (request) => {
    const { id } = idParam.parse(request.params);
    const { data, error } = await request.db.rpc("delete_pipeline_stage", { p_stage: id });
    if (error) throw crmError(error);
    return { movedTo: String(data) };
  });

  // ---- Contacts --------------------------------------------------------------

  app.post("/contacts", { preHandler: write("pipeline:contacts") }, async (request, reply) => {
    const b = z
      .object({ stageId: uuid, ...contactFields, allowDuplicate: z.boolean() })
      .partial()
      .required({ stageId: true, studentName: true })
      .strict()
      .parse(request.body);
    const ws = await loadWorkspace(request);
    if (b.ownerId && b.ownerId !== request.auth.userId && !ws.isAdmin) {
      throw forbidden("Only a firm admin can give a new family to another consultant");
    }

    // The same family twice is the usual way a pipeline goes wrong. The email
    // is the match; "Add anyway" sends allowDuplicate.
    const emails = [...new Set([b.studentEmail, b.parentEmail].filter((e): e is string => !!e))];
    if (emails.length > 0 && !b.allowDuplicate) {
      const existing = await findContactByEmail(request, ws, emails);
      if (existing) {
        throw new HttpError(
          409,
          `${String(existing.student_name) || "A contact"} is already in your pipeline with that email`,
          "duplicate_contact"
        );
      }
    }

    const row = contactPatchToRow(b);
    // A source can only be saved once the history migration is in.
    if (!(await pipelineExtrasReady(request))) delete row.source;

    const { data, error } = await request.db
      .from("pipeline_contacts")
      .insert({
        ...row,
        info: b.info ?? {},
        firm_id: ws.firmId,
        counselor_id: request.auth.userId,
        stage_id: b.stageId,
        position: await nextPosition(request, b.stageId),
      })
      .select(await contactColumns(request))
      .single();
    if (error) throw crmError(error);
    return reply.code(201).send(await serializeOne(request, ws, data as unknown as Row));
  });

  /**
   * Inline edits (autosaved), and a move to another stage (the card goes to
   * the bottom of that column and its days in stage restart). `info` merges
   * key by key; an empty string clears a key.
   */
  app.patch("/contacts/:id", { preHandler: write("pipeline:contacts", 240) }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = z
      .object({ stageId: uuid, ...contactFields, ...statusFields, allowDuplicate: z.boolean() })
      .partial()
      .strict()
      .parse(request.body);
    const ws = await loadWorkspace(request);
    const current = await loadContactRow(request, id);
    // The owner can bill the family (crm_can_bill), so only a firm admin or the
    // current owner hands a family to someone; a seat can't claim one.
    if (b.ownerId !== undefined && b.ownerId !== ((current.owner_id as string | null) ?? null) && !ws.isAdmin && current.owner_id !== request.auth.userId) {
      throw forbidden("Only a firm admin or this family's owner can change who owns them");
    }

    // A new address that another card already has: say so, once. Re-saving the
    // address a card already holds never asks.
    const newEmails = [
      b.studentEmail && b.studentEmail !== String(current.student_email ?? "").toLowerCase() ? b.studentEmail : "",
      b.parentEmail && b.parentEmail !== String(current.parent_email ?? "").toLowerCase() ? b.parentEmail : "",
    ].filter(Boolean);
    if (newEmails.length > 0 && !b.allowDuplicate) {
      const existing = await findContactByEmail(request, ws, [...new Set(newEmails)], id);
      if (existing) {
        throw new HttpError(
          409,
          `${String(existing.student_name) || "A contact"} is already in your pipeline with that email`,
          "duplicate_contact"
        );
      }
    }

    if (b.stageId !== undefined && b.stageId !== current.stage_id) {
      await assertActiveStudentReady(request, ws, [
        {
          row: current,
          toStageId: b.stageId,
          fields: {
            studentEmail: b.studentEmail,
            studentPhone: b.studentPhone,
            parentPhone: b.parentPhone,
            address: b.info?.address,
          },
        },
      ]);
    }

    const update = contactPatchToRow(b);
    if (
      (b.source !== undefined || b.status !== undefined || b.lostReason !== undefined) &&
      !(await pipelineExtrasReady(request))
    ) {
      throw extrasUnavailable();
    }
    if (b.info) {
      const merged: Record<string, string> = { ...((current.info as Record<string, string> | null) ?? {}) };
      for (const [k, v] of Object.entries(b.info)) {
        if (v === undefined) continue;
        if (v === "") delete merged[k];
        else merged[k] = v;
      }
      update.info = merged;
    }
    if (b.stageId !== undefined && b.stageId !== current.stage_id) {
      update.stage_id = b.stageId;
      update.position = await nextPosition(request, b.stageId);
    }
    // The invitation was sent to the old address; a new one has to be re-sent.
    if (
      b.studentEmail !== undefined &&
      b.studentEmail !== String(current.student_email ?? "").toLowerCase() &&
      current.invitation_id &&
      !current.student_id &&
      current.counselor_id === request.auth.userId
    ) {
      update.invitation_id = null;
    }
    if (Object.keys(update).length === 0) return serializeOne(request, ws, current);

    const { data, error } = await request.db
      .from("pipeline_contacts")
      .update(update)
      .eq("id", id)
      .select(await contactColumns(request))
      .maybeSingle();
    if (error) throw crmError(error);
    if (!data) throw notFound("That contact isn't in your pipeline");
    // A changed family address may have cancelled agreement links sent to the old one: the database queued a notice to
    // that address (20261218000004). Send it now, after the response is decided; the dispatch cron sends what's left.
    if (update.parent_email !== undefined || update.student_email !== undefined) {
      const svc = serviceClient();
      if (svc) void sendFamilyAddressNotices(svc, request.log, { contactId: id });
    }
    return serializeOne(request, ws, data as unknown as Row);
  });

  app.delete("/contacts/:id", { preHandler: write("pipeline:contacts") }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    await loadContactRow(request, id);
    // A signed agreement is a permanent record (20261111000010): say so, rather than blame billing.
    if (await contactHasSignedAgreement(request.db, id)) {
      throw new HttpError(409, SIGNED_AGREEMENT_CONTACT_MESSAGE, "agreement_on_file");
    }
    const { error } = await request.db.from("pipeline_contacts").delete().eq("id", id);
    if (error) {
      if (isSignedAgreementRestrict(error)) throw new HttpError(409, SIGNED_AGREEMENT_CONTACT_MESSAGE, "agreement_on_file");
      if (error.code === "23503") {
        throw conflict("This family has invoices or payments on file, so the contact stays.");
      }
      throw crmError(error);
    }
    return reply.code(204).send();
  });

  /**
   * Invite the contact's student to Meridies. The same invitation every other
   * path sends (lib/invites.ts), linked back to the contact; when it is
   * accepted the contact learns which student it became.
   */
  app.post(
    "/contacts/:id/invite",
    { preHandler: [...counselor, limit("invites:create", 30, 3600)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const ws = await loadWorkspace(request);
      const c = await loadContactRow(request, id);
      if (c.student_id) throw conflict("This contact has already joined as a student");
      const email = String(c.student_email ?? "").trim().toLowerCase();
      if (!email) throw badRequest("Add the student's email to the card first");

      await enforceQuota(
        request.auth.userId,
        "invites",
        "day",
        100,
        "You've sent a lot of invitations today. Try again tomorrow."
      );

      const { row, emailSent } = await createInvitation(request, {
        email,
        fullName: String(c.student_name ?? "").trim() || null,
        gradYear: (c.grad_year as number | null) ?? null,
        // The student answers this themselves in onboarding. The counselor's own
        // zone used to go here, and accepting the invitation copied it into the
        // student's blank profile, so the Basics step arrived already answered.
        timezone: null,
        source: "single",
      });

      const { data, error } = await request.db
        .from("pipeline_contacts")
        .update({ invitation_id: row.id })
        .eq("id", id)
        .select(await contactColumns(request))
        .maybeSingle();
      if (error) throw crmError(error);
      if (!data) throw notFound("That contact isn't in your pipeline");
      return { contact: await serializeOne(request, ws, data as unknown as Row), emailSent };
    }
  );

  /**
   * Email a contact: the Follow-up and Contract proposal templates (or
   * anything else the counselor wrote) to the student, the parent, or both.
   * Addresses come from the card, never from the request.
   */
  app.post(
    "/contacts/:id/email",
    {
      preHandler: [
        ...counselor,
        limit("pipeline:email", 30, 3600, "You've emailed a lot of families this hour. Give it a moment."),
      ],
    },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = z
        .object({
          subject: z.string().trim().min(1).max(300),
          body: z.string().trim().min(1).max(20_000),
          to: z.array(z.enum(["student", "parent"])).min(1).max(2),
          templateId: uuid.optional(),
        })
        .strict()
        .parse(request.body);
      const c = await loadContactRow(request, id);

      const studentName = String(c.student_name ?? "").trim();
      const last = studentName.split(/\s+/).slice(-1)[0] ?? "";
      const targets = [...new Set(b.to)].map((who) =>
        who === "student"
          ? { who, email: String(c.student_email ?? ""), first: studentName.split(/\s+/)[0] ?? "" }
          : {
              who,
              email: String(c.parent_email ?? ""),
              first: String(c.parent_name ?? "").trim().split(/\s+/)[0] || (last ? `${last} family` : ""),
            }
      );
      const missing = targets.filter((t) => !t.email).map((t) => t.who);
      if (missing.length === targets.length) {
        throw badRequest(`Add the ${missing.join(" and ")}'s email to the card first`);
      }

      const results = [];
      for (const t of targets) {
        if (!t.email) {
          results.push({ to: t.who, email: null, sent: false, error: "No email address on the card" });
          continue;
        }
        const body = fillTemplate(b.body, { first: t.first, me: request.profile.full_name });
        const subject = fillTemplate(b.subject, { first: t.first, me: request.profile.full_name });
        const template = {
          heading: subject,
          paragraphs: paragraphs(body),
          footnote:
            t.who === "parent"
              ? guardianFootnote(request.profile.full_name ?? null)
              : request.profile.full_name
                ? `Sent by ${request.profile.full_name} through Meridies. Reply to this email and ${request.profile.full_name} will receive it directly.`
                : "Sent through Meridies.",
        };
        const sent = await sendEmail({
          ...(await senderFields(request, id, t.who)),
          to: t.email,
          subject,
          html: brandedEmail(template),
          text: brandedText(template),
          template: "pipeline-email",
          recipient_kind: t.who === "parent" ? "guardian" : "student",
          logger: request.log,
        });
        results.push({ to: t.who, email: t.email, sent: sent.sent, error: sent.sent ? null : "Not delivered" });
      }
      const delivered = results.filter((r) => r.sent);
      // The timeline records what went out. The email already left, so a
      // failure to log it is reported, never raised.
      if (delivered.length > 0 && (await pipelineExtrasReady(request))) {
        const { error: logError } = await request.db.from("pipeline_activities").insert({
          contact_id: id,
          kind: "email",
          body: `Emailed the ${delivered.map((r) => r.to).join(" and ")}: ${b.subject}`.slice(0, 4000),
        });
        if (logError) request.log.warn({ err: logError }, "pipeline: could not log the email to the timeline");
      }
      return { results, sentCount: delivered.length };
    }
  );

  /**
   * Text a contact: the parent, the student, or both, at the phone numbers on
   * the card (never from the request). It goes from the counselor's own number
   * when they have one, skips a number that answered STOP, and is logged on the
   * contact's timeline with what was said. A text recorded `queued` means
   * texting isn't switched on for this deployment yet; it is never reported
   * as sent.
   */
  app.post(
    "/contacts/:id/text",
    {
      preHandler: [
        ...counselor,
        limit("pipeline:text", 30, 3600, "You've texted a lot of families this hour. Give it a moment."),
      ],
    },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = z
        .object({
          body: z.string().trim().min(1).max(1000),
          to: z.array(z.enum(["student", "parent"])).min(1).max(2),
        })
        .strict()
        .parse(request.body);
      const c = await loadContactRow(request, id);

      const studentName = String(c.student_name ?? "").trim();
      const targets = [...new Set(b.to)].map((who) => ({
        who,
        phone: String(who === "parent" ? c.parent_phone ?? "" : c.student_phone ?? "").trim(),
        name: String(who === "parent" ? c.parent_name ?? "" : c.student_name ?? "").trim(),
      }));
      const missing = targets.filter((t) => !t.phone).map((t) => t.who);
      if (missing.length === targets.length) {
        throw badRequest(`Add the ${missing.join(" and ")}'s phone number to the card first`);
      }

      const results: Array<{ to: string; status: "sent" | "queued" | "failed" | "unavailable"; error: string | null }> = [];
      for (const t of targets) {
        if (!t.phone) {
          results.push({ to: t.who, status: "unavailable", error: "No phone number on the card" });
          continue;
        }
        const sms = await sendSms({
          to: t.phone,
          body: contactTextBody(b.body, { who: t.who, name: t.name }, { counselorName: request.profile.full_name ?? null, studentName }),
          template: "pipeline-text",
          recipient_kind: t.who === "parent" ? "guardian" : "student",
          counselorId: request.auth.userId,
          logger: request.log,
        });
        results.push({ to: t.who, status: sms.status, error: sms.error });
      }

      // The timeline records what was texted. The text already left (or was held), so a
      // failure to log it is reported, never raised.
      const reached = results.filter((r) => r.status === "sent" || r.status === "queued");
      if (reached.length > 0 && (await pipelineExtrasReady(request))) {
        const { error: logError } = await request.db.from("pipeline_activities").insert({
          contact_id: id,
          kind: "sms",
          body: `Texted the ${reached.map((r) => r.to).join(" and ")}: ${b.body}`.slice(0, 4000),
        });
        if (logError) request.log.warn({ err: logError }, "pipeline: could not log the text to the timeline");
      }
      return { results, sentCount: results.filter((r) => r.status === "sent").length, queuedCount: results.filter((r) => r.status === "queued").length };
    }
  );

  // ---- Payment Tracker -------------------------------------------------------

  /**
   * Every family the caller may bill, with derived balances, plus the
   * workspace's contacts that have no package yet (for "set up a package").
   */
  app.get("/payments", { preHandler: read("pipeline:payments") }, async (request) => {
    const today = todayIn(request.profile.timezone);
    const userId = request.auth.userId;
    const all = await listRead<TrackerRead | null>(request.db, "payment_tracker_read", {}, crmError);
    if (all !== undefined) {
      const ws = workspaceFrom(all);
      // Whose invoices these are: the header every invoice view draws (additive).
      const practice = practiceFrom(all!.practice, ws.firmId ? null : request.profile.full_name ?? null);
      return { ...trackerPage(all!, { today, userId, isAdmin: ws.isAdmin }), practice };
    }

    // Before the migration (20261223300003): the same rows, one read after another.
    const ws = await loadWorkspace(request);
    const practice = await readPractice(
      request.db,
      { firmId: ws.firmId, counselorId: userId },
      ws.firmId ? null : request.profile.full_name ?? null
    );
    let cq = request.db.from("pipeline_contacts").select("id, student_name, owner_id");
    cq = ws.firmId ? cq.eq("firm_id", ws.firmId) : cq.is("firm_id", null).eq("counselor_id", userId);
    const contacts = await cq.limit(2000);
    if (contacts.error) throw crmError(contacts.error);
    const ids = ((contacts.data ?? []) as Row[]).map((r) => String(r.id));
    const none = { data: [], error: null };
    const credits = ids.length > 0 && (await paymentCreditsReady(request));
    const [pkgs, invoices, payments, refunds] =
      ids.length === 0
        ? [none, none, none, none]
        : await Promise.all([
            request.db.from("pipeline_packages").select("*").in("contact_id", ids).limit(2000),
            request.db.from("pipeline_invoices").select("*").in("contact_id", ids).limit(10000),
            request.db.from("pipeline_payments").select("*").in("contact_id", ids).limit(10000),
            credits ? request.db.from("pipeline_credit_refunds").select("*").in("contact_id", ids).limit(10000) : none,
          ]);
    if (pkgs.error) throw crmError(pkgs.error);
    if (invoices.error) throw crmError(invoices.error);
    if (payments.error) throw crmError(payments.error);
    if (refunds.error) throw crmError(refunds.error);
    const packages = (pkgs.data ?? []) as Row[];
    const rows: TrackerRows = {
      contacts: (contacts.data ?? []) as Row[],
      packages,
      invoices: (invoices.data ?? []) as Row[],
      payments: (payments.data ?? []) as Row[],
      refunds: (refunds.data ?? []) as Row[],
      cardIssues: await cardIssuesFor(request, packages.map((p) => String(p.contact_id))),
    };
    return { ...trackerPage(rows, { today, userId, isAdmin: ws.isAdmin }), practice };
  });

  /** Set up (or change) a family's package. */
  app.put("/contacts/:id/package", { preHandler: write("pipeline:billing", 60) }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = z
      .object({
        packageName: z.string().trim().min(1).max(200),
        totalCents: z.number().int().min(0).max(100_000_000),
        installments: z.number().int().min(1).max(60),
        durationMonths: z.number().int().min(1).max(120).nullable().optional(),
      })
      .strict()
      .parse(request.body);
    return savePackage(request, id, b);
  });

  /**
   * Set a family up from a package in the practice's library: the template is COPIED into the family's package
   * (name, total, installments, length), which stays editable on its own. Answers the account and the payment
   * plan the template describes (deposit first, then even installments), so the composer can prefill the first
   * invoice. 404 for an archived or another practice's template.
   */
  app.post("/contacts/:id/package/from-template", { preHandler: write("pipeline:billing", 60) }, async (request) => {
    const { id } = idParam.parse(request.params);
    const b = z.object({ templateId: uuid }).strict().parse(request.body);
    const contact = await loadContactRow(request, id);
    const { data, error } = await request.db.from("pipeline_package_templates").select("*").eq("id", b.templateId).maybeSingle();
    if (error) throw settingsError(error);
    const row = data as Row | null;
    if (!row || row.archived_at || String(row.practice_id) !== practiceIdOf(contact)) throw notFound("That package isn't in your library");
    const t = toTemplateDTO(row);
    const account = await savePackage(request, id, templateToPackage(t));
    return { account, template: { id: t.id, name: t.name, depositCents: t.depositCents }, plan: t.plan };
  });

  const invoiceBody = z.object({
    label: z.string().trim().min(1).max(120),
    amountCents: z.number().int().min(1).max(100_000_000),
    dueOn: isoDate,
  });

  /** The composer's optional fields (lib/invoiceComposer.ts): all absent on an old payload, which then means what it always did. */
  const composerShape = { ...composerFields };
  const styleOverrideInput = z.object(styleFields).partial().strict();
  type ComposerBody = z.infer<z.ZodObject<typeof composerShape>> & { amountCents: number; send?: boolean };

  /** Refuse the composer fields that can't be right (lines that don't add up, bad reminders, a text that isn't sent), before anything is written. */
  function checkComposer(b: ComposerBody): void {
    const problem = composerProblem(b);
    if (problem) throw new HttpError(400, problem.message, problem.code);
  }

  /** The document extras for a preview or a send: null for a plain invoice, so its document is the original. */
  async function composeExtras(request: FastifyRequest, contact: Row, b: Partial<ComposerBody>, styleOverride?: z.infer<typeof styleOverrideInput>): Promise<InvoiceExtras | null> {
    const practiceId = practiceIdOf(contact);
    return buildExtras(request.db, practiceId, {
      acceptedKeys: b.methods ?? null,
      styleOverride: styleOverride ? { ...(await readStyle(request.db, practiceId)), ...styleOverride } : null,
      note: b.note ?? null,
      passCardFee: b.passCardFee ?? null,
      lines: b.lines ? toStoredLines(b.lines) : null,
      to: b.to ?? null,
      cc: b.cc ?? null,
      force: hasComposerFields(b),
    });
  }

  /** The text-message address on the card (parent first), or a 400 naming what to add. */
  const phoneOf = (contact: Row): string => {
    const phone = String(contact.parent_phone || contact.student_phone || "").trim();
    if (!phone) throw new HttpError(400, "Add a phone number to the contact's card first", "contact_no_phone");
    return phone;
  };

  /**
   * What "Send to parent" would send, without sending it or numbering it: the
   * recipient, subject and text, and the amount, credit applied and amount due.
   * Refused the same way the send is (409 nothing_to_invoice / over_billable).
   */
  app.post(
    "/contacts/:id/invoices/preview",
    { preHandler: [...counselor, limit("pipeline:invoice-preview", 60, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const b = invoiceBody
        .extend({ agreement: invoiceAgreementInput.optional(), style: styleOverrideInput.optional(), ...composerShape })
        .strict()
        .parse(request.body);
      checkComposer(b);
      const contact = await loadContactRow(request, id);
      const account = await requireAccount(request, id);
      const today = todayIn(request.profile.timezone);
      if (b.dueOn < today) throw badRequest("The due date has already passed");
      const draft = draftInvoice(account, await paymentCreditsReady(request), b, today);
      // An agreement to go with it: checked and read, nothing saved and no link minted.
      checkInvoiceAgreement(b.agreement, { to: b.to || String(contact.parent_email || contact.student_email || ""), send: true });
      // With an agreement: the card's address only, no Cc (the composer learns it here, before Send).
      checkAgreementRecipients(b.agreement, { to: b.to, cc: b.cc, contact });
      const agreement = b.agreement ? await resolveInvoiceAgreement(request.db, id, b.agreement, await draftSender(request, contact, b.agreement)) : null;
      const practiceId = String(contact.firm_id ?? contact.counselor_id);
      const [practice, cards, extras] = await Promise.all([practiceOf(request, contact), takesCards(request, practiceId), composeExtras(request, contact, b, b.style)]);
      // Card button: only when cards are accepted on this invoice (an invoice with no list takes them, as always).
      const cardOk = takesCardMethod(b.methods ?? null);
      const mail = invoiceEmail(
        contact,
        draft,
        null,
        request.profile.full_name ?? null,
        practice,
        draftStatus(draft),
        // With an agreement, a stand-in pay link so its block reads as the email will ("before you pay");
        // without one, the preview is what it always was.
        (agreement || extras) && cards && cardOk && draft.amountDueCents > 0 ? "" : null,
        agreement ? { title: agreement.title, url: null } : null,
        extras
      );
      return {
        to: mail.to || null,
        subject: mail.subject,
        text: mail.text,
        grossCents: draft.grossCents,
        creditAppliedCents: draft.creditAppliedCents,
        alreadyPaidCents: draft.alreadyPaidCents,
        amountDueCents: draft.amountDueCents,
        // The invoice as the family will see it (additive; an older app ignores these).
        practice,
        issuedOn: today,
        packageName: draft.packageName,
        plan: draft.plan,
        payByCard: cards && cardOk && draft.amountDueCents > 0,
        // Only when one was asked for (additive): what the agreement block will say.
        ...(agreement ? { agreement: { id: agreement.id, title: agreement.title } } : {}),
        // The composer's live preview (additive): the email as HTML, the text message, and what shapes them.
        html: mail.html,
        sms: mail.sms,
        cc: mail.cc,
        style: extras?.style ?? null,
        methods: extras?.methods ?? [],
        lines: extras?.lines ?? [{ description: draft.packageName, detail: draft.label, amountCents: draft.grossCents }],
        feeCents: mail.doc.feeCents ?? 0,
        textAvailable: await textingAvailable(request.auth.userId),
      };
    }
  );

  /**
   * Send an invoice. With `send`, it is emailed to the parent (or the student
   * when no parent address is on the card). The email states the amount and due
   * date, and carries a pay link when the practice's Stripe account takes cards.
   */
  app.post(
    "/contacts/:id/invoices",
    { preHandler: [...counselor, limit("pipeline:invoices", 30, 3600)] },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const b = invoiceBody
        .extend({ send: z.boolean().default(true), agreement: invoiceAgreementInput.optional(), ...composerShape })
        .strict()
        .parse(request.body);
      checkComposer(b);
      const contact = await loadContactRow(request, id);
      const account = await requireAccount(request, id);
      const today = todayIn(request.profile.timezone);
      if (b.dueOn < today) throw badRequest("The due date has already passed");
      const credits = await paymentCreditsReady(request);
      const draft = draftInvoice(account, credits, b, today);
      const text = b.channel === "text";
      const to = b.to || String(contact.parent_email || contact.student_email || "");
      // An agreement to send with it is checked before the invoice is numbered, so a refusal leaves nothing behind.
      checkInvoiceAgreement(b.agreement, { to, send: b.send });
      // An agreement goes only to the family's address on the card: a changed To or any Cc is refused (bug sweep A7).
      checkAgreementRecipients(b.agreement, { to: b.to, cc: b.cc, contact });
      if (text) {
        if (b.agreement) throw new HttpError(400, "An agreement goes with the invoice email, so it can't go in a text", "text_no_agreement");
        phoneOf(contact);
        if (b.send && !(await textingAvailable(request.auth.userId))) throw textingUnavailable();
      }
      const resolved = b.agreement ? await resolveInvoiceAgreement(request.db, id, b.agreement, await draftSender(request, contact, b.agreement)) : null;
      const composer = hasComposerFields(b);
      let extras = await composeExtras(request, contact, b);
      const cardOk = takesCardMethod(b.methods ?? null);

      const { data, error } = await request.db
        .from("pipeline_invoices")
        .insert({
          contact_id: id,
          label: b.label,
          amount_cents: draft.grossCents,
          ...(credits && draft.creditAppliedCents > 0 ? { credit_applied_cents: draft.creditAppliedCents } : {}),
          issued_on: today,
          due_on: b.dueOn,
          created_by: request.auth.userId,
          // The composer's columns are named only when the composer was used, so an old payload is the insert it always was.
          ...(composer && extras
            ? {
                line_items: b.lines ? toStoredLines(b.lines) : null,
                accepted_methods: b.methods ?? null,
                pass_card_fee: b.passCardFee === true,
                note: b.note?.trim() || null,
                cc: b.cc ?? null,
                reminders: b.reminders ? [...new Set(b.reminders)].sort((x, y) => x - y) : null,
                style_snapshot: snapshotOf(extras.style),
              }
            : {}),
        })
        .select("*")
        .single();
      if (composer && columnsMissing(error)) throw composerUnavailable();
      if (isCreditGuard(error)) throw new HttpError(409, "The family's credit changed. Open the invoice again to see what's due.", "credit_changed");
      if (error) throw crmError(error);
      const invoice = data as Row;

      let emailSent = false;
      let agreement: { id: string; title: string; url: string; contract?: Awaited<ReturnType<typeof issueInvoiceAgreement>>["contract"] } | null = null;
      if (b.agreement && resolved) {
        try {
          agreement = await issueInvoiceAgreement(request.db, { contactId: id, counselorId: request.auth.userId, input: b.agreement, resolved, logger: request.log });
          // Which agreement came with this invoice, so the pay page can offer it (a failure here costs only that link).
          // Only the API links an agreement to an invoice (20261218000003 took the client grant away), right after the
          // insert and before any pay token is minted. Without the service key, the caller's client as before.
          const linked = await (serviceClient() ?? request.db).from("pipeline_invoices").update({ agreement_id: agreement.id }).eq("id", String(invoice.id));
          if (linked.error) request.log.warn({ code: linked.error.code }, "pipeline: could not link the agreement to the invoice");
        } catch (err) {
          // Rare (the agreement was read a moment ago): the invoice is on file, unsent. Say so.
          const e = err instanceof HttpError ? err : new HttpError(500, "Something went wrong");
          // signature_changed says what to do itself: the new agreement is void, so the old "send it again" would be a dead end.
          throw new HttpError(
            e.statusCode,
            `Invoice ${String(invoice.number)} was saved but not sent: ${e.message}${e.code === "signature_changed" ? "" : ". Send it again from the family's history."}`,
            e.code
          );
        }
      }
      const wantsLink = b.send && (to || text);
      // The links count as the family's only when the email goes to the card's address and nobody else.
      const family = goesOnlyToFamily({ text, to: text ? phoneOf(contact) : to, cc: b.cc, contact });
      const cardLink = wantsLink && cardOk ? await payLinkIfCards(request, invoice, draft.amountDueCents, family) : null;
      // An invoice that names its ways to pay always gets its own page: the card link when there is one, else a view-only link.
      const viewLink = wantsLink && (composer || text) && !cardLink ? await viewLinkFor(request, invoice, family) : null;
      if (extras && viewLink) extras = { ...extras, viewUrl: viewLink };
      const payLink = cardLink;
      const practice = await practiceOf(request, contact);
      const mail = invoiceEmail(
        contact,
        draft,
        String(invoice.number),
        request.profile.full_name ?? null,
        practice,
        draftStatus(draft),
        payLink,
        agreement ? { title: agreement.title, url: agreement.url } : null,
        extras,
        viewLink
      );
      let sentTo: string | null = null;
      if (b.send && text) {
        const phone = phoneOf(contact);
        const sms = await sendSms({
          to: phone,
          body: mail.sms,
          template: "pipeline-invoice-sms",
          recipient_kind: contact.parent_phone ? "guardian" : "student",
          counselorId: request.auth.userId,
          logger: request.log,
        });
        emailSent = sms.status === "sent";
        sentTo = phone;
        await request.db
          .from("pipeline_invoices")
          .update({ sent_to: phone, sent_at: emailSent ? new Date().toISOString() : null, message_delivery_id: sms.deliveryId })
          .eq("id", String(invoice.id));
      } else if (b.send && to) {
        const attachments = await contractAttachment(agreement?.contract);
        const sent = await sendEmail({
          ...(await senderFields(request, id, contact.parent_email ? "parent" : "student")),
          to,
          ...(mail.cc.length ? { cc: mail.cc } : {}),
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
          ...(mail.recordText !== undefined ? { recordText: mail.recordText } : {}),
          // A contract's PDF (5 MB or less) goes along with the email; the link in it opens the file for the family.
          ...(attachments ? { attachments } : {}),
          template: agreement ? INVOICE_AGREEMENT_TEMPLATE : "pipeline-invoice",
          recipient_kind: mail.recipientKind,
          logger: request.log,
        });
        emailSent = sent.sent;
        sentTo = to;
        await request.db
          .from("pipeline_invoices")
          .update({
            sent_to: to,
            sent_at: sent.sent ? new Date().toISOString() : null,
            message_delivery_id: sent.deliveryId,
          })
          .eq("id", String(invoice.id));
      }

      return reply.code(201).send({
        account: await requireAccount(request, id),
        invoiceNumber: String(invoice.number),
        sentTo: b.send ? sentTo : null,
        emailSent,
        ...(agreement ? { agreement: { id: agreement.id, title: agreement.title } } : {}),
      });
    }
  );

  /** Cancel an invoice sent in error. It stays on the record, stops counting, and the family is told. */
  app.post("/invoices/:id/void", { preHandler: write("pipeline:billing", 60) }, async (request) => {
    const { id } = idParam.parse(request.params);
    const { data, error } = await request.db
      .from("pipeline_invoices")
      .update({ voided_at: new Date().toISOString() })
      .eq("id", id)
      .is("voided_at", null)
      .select("contact_id, number, label, amount_cents, sent_to, sent_at")
      .maybeSingle();
    if (error) throw crmError(error);
    if (!data) throw notFound("No open invoice of yours matches that");
    const invoice = data as Row;
    // Only a family that was actually emailed this invoice hears it was cancelled.
    if (invoice.sent_to && invoice.sent_at) {
      const template = {
        heading: `Invoice ${String(invoice.number)} cancelled`,
        paragraphs: [
          `Invoice ${String(invoice.number)} (${String(invoice.label)}, ${formatUsd(Number(invoice.amount_cents))}) has been cancelled. You don't need to pay it.`,
          "Reply to this email with any questions.",
        ],
        footnote: guardianFootnote(request.profile.full_name ?? null),
      };
      const contact = await loadContactRow(request, String(invoice.contact_id));
      const sent = await sendEmail({
        ...(await senderFields(request, String(invoice.contact_id), String(contact.parent_email ?? "").trim().toLowerCase() === String(invoice.sent_to).trim().toLowerCase() ? "parent" : "student")),
        to: String(invoice.sent_to),
        subject: `Invoice ${String(invoice.number)} cancelled`,
        html: brandedEmail(template),
        text: brandedText(template),
        template: "pipeline-invoice-cancelled",
        recipient_kind: contact.parent_email ? "guardian" : "student",
        logger: request.log,
      });
      if (!sent.sent) request.log.warn({ invoice: id }, "pipeline: the cancellation email didn't go out");
    }
    return requireAccount(request, String(invoice.contact_id));
  });

  /**
   * The invoice's pay link (`<PUBLIC_API_URL>/pay/<token>`): a page that opens a
   * fresh Stripe Checkout for what is still owed, so a link never expires. Each
   * call mints a new token; the old ones keep working. 503 stripe_unavailable
   * until card payments are switched on.
   */
  app.get("/invoices/:id/pay-link", { preHandler: write("pipeline:pay-link", 60) }, async (request) => {
    const { id } = idParam.parse(request.params);
    if (!(await stripeConfigured(request.db))) throw stripeUnavailable();
    const { data, error } = await request.db.from("pipeline_invoices").select("*").eq("id", id).maybeSingle();
    if (error) throw crmError(error);
    if (!data) throw notFound("No invoice of yours matches that");
    const invoice = data as Row;
    const account = await requireAccount(request, String(invoice.contact_id));
    const { state, owedCents } = invoiceOwed(account, id);
    const acct = await practiceAccount(request.db, String(invoice.number_scope));
    const reason = payLinkBlock(state, owedCents, acct?.charges_enabled === true);
    if (reason) return { url: null, reason };
    // Copy pay link: the url goes to the biller, not the family, so this token can pay but never opens the agreement's
    // Review on the pay page (bug sweep 2026-11-28, A7 follow-up).
    return { url: await mintPayLink(serviceClient(), id, request.auth.userId, { sentToFamily: false, fallback: request.db }), reason: null };
  });

  /**
   * Email an open invoice again, for what it still asks, with its pay link when
   * the practice takes cards. Works without Stripe too (`hasPayLink: false`).
   */
  app.post(
    "/invoices/:id/send",
    { preHandler: [...counselor, limit("pipeline:invoices", 30, 3600)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      // No body is Send again as it always was; `agreement` sends one of the family's agreements with it.
      const b = z
        .object({ agreement: invoiceAgreementInput.optional() })
        .strict()
        .parse(request.body ?? {});
      const { data, error } = await request.db.from("pipeline_invoices").select("*").eq("id", id).maybeSingle();
      if (error) throw crmError(error);
      if (!data) throw notFound("No invoice of yours matches that");
      const invoice = data as Row;
      const contactId = String(invoice.contact_id);
      const contact = await loadContactRow(request, contactId);
      const account = await requireAccount(request, contactId);
      const { state, owedCents, invoice: dto } = invoiceOwed(account, id);
      if (!dto || state === "void") throw new HttpError(409, "That invoice was voided", "invoice_void");
      if (state === "paid" || owedCents <= 0) throw new HttpError(409, "Nothing is owed on that invoice", "invoice_paid");

      const to = String(contact.parent_email || contact.student_email || "");
      checkInvoiceAgreement(b.agreement, { to, send: true });
      if (!to) return { sentTo: null, emailSent: false, hasPayLink: false };
      const agreement = b.agreement
        ? await issueInvoiceAgreement(request.db, {
            contactId,
            counselorId: request.auth.userId,
            input: b.agreement,
            resolved: await resolveInvoiceAgreement(request.db, contactId, b.agreement, await draftSender(request, contact, b.agreement)),
            logger: request.log,
          })
        : null;
      // An invoice the composer made resends with the look, ways to pay, lines and note it went out with.
      let extras = await buildExtras(request.db, practiceIdOf(contact), sourceFromInvoiceRow(invoice));
      // An invoice that carries an agreement (sent with this one, or linked when it was made) goes only to the card's
      // address: its stored Cc is left off (bug sweep A7). Without one, Send again is what it always was.
      if (extras && extras.cc.length > 0 && (b.agreement || typeof invoice.agreement_id === "string")) extras = { ...extras, cc: [] };
      const family = goesOnlyToFamily({ to, cc: extras?.cc, contact });
      const payLink = takesCardMethod(extras?.acceptedKeys) ? await payLinkIfCards(request, invoice, owedCents, family) : null;
      if (extras && !payLink) {
        const view = await viewLinkFor(request, invoice, family);
        if (view) extras = { ...extras, viewUrl: view };
      }
      // Which payment of the package this invoice is: its place among the live invoices, oldest first.
      const live = account.invoices
        .filter((i) => i.state !== "void")
        .sort((a, b) => a.issuedOn.localeCompare(b.issuedOn) || a.number.localeCompare(b.number, undefined, { numeric: true }));
      const draft: InvoiceDraft = {
        label: dto.label,
        packageName: account.packageName,
        issuedOn: dto.issuedOn,
        grossCents: dto.amountCents,
        creditAppliedCents: dto.creditAppliedCents,
        alreadyPaidCents: dto.paidCents,
        amountDueCents: owedCents,
        dueOn: dto.dueOn,
        plan: planLine(account, live.findIndex((i) => i.id === id) + 1),
      };
      const practice = await practiceOf(request, contact);
      const mail = invoiceEmail(
        contact,
        draft,
        dto.number,
        request.profile.full_name ?? null,
        practice,
        invoiceStatus(dto.state),
        payLink,
        agreement ? { title: agreement.title, url: agreement.url } : null,
        extras
      );
      const sent = await sendEmail({
        ...(await senderFields(request, String(contact.id), contact.parent_email ? "parent" : "student")),
        to,
        ...(mail.cc.length ? { cc: mail.cc } : {}),
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        ...(mail.recordText !== undefined ? { recordText: mail.recordText } : {}),
        template: agreement ? INVOICE_AGREEMENT_TEMPLATE : "pipeline-invoice",
        recipient_kind: mail.recipientKind,
        logger: request.log,
      });
      await request.db
        .from("pipeline_invoices")
        .update({
          sent_to: to,
          sent_at: sent.sent ? new Date().toISOString() : dto.sentAt,
          message_delivery_id: sent.deliveryId,
        })
        .eq("id", id);
      return {
        sentTo: to,
        emailSent: sent.sent,
        hasPayLink: Boolean(payLink),
        ...(agreement ? { agreement: { id: agreement.id, title: agreement.title } } : {}),
      };
    }
  );

  app.post("/contacts/:id/payments", { preHandler: write("pipeline:billing", 60) }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const b = z
      .object({
        amountCents: z.number().int().min(1).max(100_000_000),
        receivedOn: isoDate,
        method: z.enum(PAYMENT_METHODS as [string, ...string[]]),
        note: z.string().trim().max(300).optional(),
        // The counselor's answer to the overpayment warning: hold the extra as credit.
        overpayment: z.literal("credit").optional(),
      })
      .strict()
      .parse(request.body);
    const account = await requireAccount(request, id);
    if (b.receivedOn > todayIn(request.profile.timezone)) throw badRequest("That date is in the future");

    const { overpaymentCents } = planPayment(account, b.amountCents);
    if (overpaymentCents > 0 && b.overpayment !== "credit") {
      return reply.code(409).send({
        error: `That's ${formatUsd(overpaymentCents)} more than the ${formatUsd(account.remainingCents)} left on this package.`,
        code: "overpayment",
        remainingCents: account.remainingCents,
        overpaymentCents,
      });
    }
    const credits = await paymentCreditsReady(request);
    if (overpaymentCents > 0 && !credits) throw creditsUnavailable();

    const { error } = await request.db.from("pipeline_payments").insert({
      contact_id: id,
      amount_cents: b.amountCents,
      ...(overpaymentCents > 0 ? { credit_cents: overpaymentCents } : {}),
      received_on: b.receivedOn,
      method: b.method,
      note: b.note || null,
      created_by: request.auth.userId,
    });
    if (error) throw crmError(error);
    return reply.code(201).send(await requireAccount(request, id));
  });

  /**
   * "Mark refunded": the held credit went back to the family. Records all of
   * it; nothing is ever refunded automatically.
   */
  app.post("/contacts/:id/credit/refund", { preHandler: write("pipeline:billing", 60) }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const b = z
      .object({ refundedOn: isoDate, note: z.string().trim().max(300).optional() })
      .strict()
      .parse(request.body);
    const account = await requireAccount(request, id);
    if (!(await paymentCreditsReady(request))) throw creditsUnavailable();
    if (b.refundedOn > todayIn(request.profile.timezone)) throw badRequest("That date is in the future");
    if (account.creditCents <= 0) throw new HttpError(409, "This family has no credit to refund", "no_credit");

    const { error } = await request.db.from("pipeline_credit_refunds").insert({
      contact_id: id,
      amount_cents: account.creditCents,
      refunded_on: b.refundedOn,
      note: b.note || null,
      created_by: request.auth.userId,
    });
    if (isCreditGuard(error)) throw new HttpError(409, "The family's credit changed. Check it and try again.", "credit_changed");
    if (error) {
      if (error.code === "42501") throw forbidden("Only a firm admin or this family's owner can bill them");
      throw crmError(error);
    }
    return reply.code(201).send(await requireAccount(request, id));
  });

  /** Remove a payment recorded by mistake. A card payment stays: refund it in Stripe. */
  app.delete("/payments/:id", { preHandler: write("pipeline:billing", 60) }, async (request) => {
    const { id } = idParam.parse(request.params);
    // `*` so this reads via_stripe once the card payments migration is in, and nothing before it.
    const existing = await request.db.from("pipeline_payments").select("*").eq("id", id).maybeSingle();
    if (existing.error) throw crmError(existing.error);
    if ((existing.data as Row | null)?.via_stripe === true) {
      throw new HttpError(409, "A card payment can't be removed here. Refund it in Stripe and the refund will show here.", "stripe_payment");
    }
    // A payment whose credit was applied to an invoice or refunded can't go
    // first: that would leave the family owing a credit they never had.
    if (await paymentCreditsReady(request)) {
      const held = await request.db.from("pipeline_payments").select("contact_id, credit_cents").eq("id", id).maybeSingle();
      if (held.error) throw crmError(held.error);
      const row = held.data as Row | null;
      if (row && Number(row.credit_cents ?? 0) > 0) {
        const account = await loadAccount(request, String(row.contact_id));
        if (account && account.creditCents < Number(row.credit_cents)) {
          throw new HttpError(409, "Part of this payment's credit is already on an invoice or refunded. Void that invoice first.", "credit_in_use");
        }
      }
    }
    const { data, error } = await request.db
      .from("pipeline_payments")
      .delete()
      .eq("id", id)
      .select("contact_id")
      .maybeSingle();
    if (error) throw crmError(error);
    if (!data) throw notFound("No payment of yours matches that");
    return requireAccount(request, String((data as Row).contact_id));
  });
}
