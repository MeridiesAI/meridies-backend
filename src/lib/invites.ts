/**
 * Invitation tokens.
 *
 * Shared by `routes/invites.ts` (one student at a time) and `routes/roster.ts`
 * (a whole imported roster), so the two cannot drift into producing links of
 * different strength.
 */

import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { env } from "../env.js";
import { sendInviteEmail } from "./email.js";
import { fromPostgrest } from "./errors.js";
import { assertAddressFreeFor } from "./imports/heldAddresses.js";
import { moveStagedDocuments } from "./invitationDocuments.js";
import { carryInvitationInfo } from "./invitationInfo.js";

/** Unguessable capability. base64url of 24 random bytes ≈ 192 bits. */
export function newInviteToken(): string {
  return randomBytes(24).toString("base64url");
}

export function appJoinUrl(token: string): string {
  return `${env.APP_URL.replace(/\/+$/, "")}/join/${token}`;
}

// ---- v10 sync: overview ----------------------------------------------------
//
// One way to create an invitation, used by the single invite, New student,
// Mass invite and referrals, so every path supersedes a pending invite the same
// way and sends the same email.

type Row = Record<string, unknown>;

export type IntakeRequest = { id: string; label: string; provided: boolean };
export type InvitationSource = "single" | "intake" | "mass" | "roster" | "referral";

export type CreateInvitationInput = {
  email: string;
  fullName?: string | null;
  gradeLevel?: string | null;
  gradYear?: number | null;
  timezone?: string | null;
  note?: string | null;
  audience?: "student" | "family";
  source?: InvitationSource;
  intakeRequests?: IntakeRequest[];
  requestedAt?: string | null;
  /** Extra columns from a CSV import, label -> value (20261029000003). */
  importData?: Record<string, string> | null;
  /** The import item this invitation is for (lib/imports/invitations.ts): it never blocks itself. */
  importItemId?: string;
  /** The invitation this one sends again (POST /invites/:id/resend): its own held data never blocks it. */
  resendOf?: string;
};

/** PostgREST's "no such column" answers. */
export const MISSING_COLUMN = new Set(["42703", "PGRST204"]);

export const INVITATION_COLUMNS =
  "id, email, status, created_at, expires_at, accepted_at, accepted_by, full_name, grade_level, " +
  "grad_year, timezone, note, audience, source, intake_requests, requested_at, dismissed_at, " +
  "submitted_at, confirmed_at";

/**
 * Supersede any still-pending invite to the same address (the newest link is
 * the one that works), insert, and email it. Runs on the caller's client, so
 * RLS decides it is the caller's own invitation.
 */
export async function createInvitation(
  request: FastifyRequest,
  input: CreateInvitationInput
): Promise<{ row: Row; emailSent: boolean }> {
  const { row, token } = await insertInvitation(request, input);
  const sent = await emailInvitation(request, row, token, input);
  return { row, emailSent: sent };
}

/**
 * The first half of createInvitation: supersede and insert, no email. For a
 * caller that must record the invitation somewhere before it is sent (an
 * import ties its held data to the invitation first, lib/imports/invitations.ts).
 *
 * Refused (409 `address_holds_other_student`) when one of the caller's
 * invitations to the address carries another student's held import data:
 * accepting this one would hand that data to whoever accepts
 * (lib/imports/heldAddresses.ts). Every route that invites comes through here.
 */
export async function insertInvitation(
  request: FastifyRequest,
  input: CreateInvitationInput
): Promise<{ row: Row; token: string }> {
  const email = input.email.trim().toLowerCase();
  await assertAddressFreeFor(request, email, input.fullName, { item: input.importItemId, resendOf: input.resendOf });

  const { data: superseded, error: supersedeError } = await request.db
    .from("invitations")
    .update({ status: "revoked" })
    .eq("counselor_id", request.auth.userId)
    .eq("email", email)
    .eq("status", "pending")
    .select("id, full_name");
  if (supersedeError) throw fromPostgrest(supersedeError);

  const token = newInviteToken();
  const base = {
    counselor_id: request.auth.userId,
    email,
    token,
    full_name: input.fullName ?? null,
    grade_level: input.gradeLevel ?? null,
    grad_year: input.gradYear ?? null,
    timezone: input.timezone ?? null,
    note: input.note ?? null,
    audience: input.audience ?? "student",
    source: input.source ?? "single",
    intake_requests: input.intakeRequests ?? [],
    requested_at: input.requestedAt ?? null,
  };
  const extras = input.importData && Object.keys(input.importData).length > 0 ? input.importData : null;
  const insert = (row: Record<string, unknown>) =>
    request.db.from("invitations").insert(row).select(INVITATION_COLUMNS).single();

  let { data, error } = await insert(extras ? { ...base, import_data: extras } : base);
  // Before 20261029000003 the column is missing: save the invitation without
  // the extras rather than losing the student.
  if (error && extras && MISSING_COLUMN.has(error.code ?? "")) {
    ({ data, error } = await insert(base));
  }
  if (error) throw fromPostgrest(error);
  // What the counselor staged (files) and drafted (info) on the invitation this one replaces follows a Resend or
  // the same name, never a sibling at the same address.
  const supersededRows = ((superseded ?? []) as Row[]).map((r) => ({
    id: String(r.id),
    full_name: typeof r.full_name === "string" ? r.full_name : null,
  }));
  const supersededIds = supersededRows.map((r) => r.id);
  const newId = String((data as unknown as Row).id);
  const newFullName = input.fullName ?? null;
  await moveStagedDocuments(request, supersededRows, newId, { newFullName, resendOf: input.resendOf });
  await carryInvitationInfo(request, supersededIds, newId, newFullName, input.resendOf);
  return { row: data as unknown as Row, token };
}

/** The second half: the invitation email for a row insertInvitation made. */
export async function emailInvitation(
  request: FastifyRequest,
  row: Row,
  token: string,
  input: CreateInvitationInput,
  idempotencyKey?: string
): Promise<boolean> {
  const { sent } = await sendInviteEmail({
    to: String(row.email),
    counselorName: request.profile.full_name ?? null,
    acceptUrl: appJoinUrl(token),
    invitationId: String(row.id),
    note: input.note ?? null,
    audience: input.audience ?? "student",
    idempotencyKey,
    logger: request.log,
  });
  return sent;
}

export type AddressStatus = "accepted" | "pending" | "joined";

/**
 * Which of these addresses already has a live invitation from this counselor,
 * or already sits on their roster. Pending-but-expired does not count: those
 * can be invited again.
 */
export async function addressStatuses(
  request: FastifyRequest,
  emails: string[]
): Promise<Map<string, AddressStatus>> {
  const wanted = [...new Set(emails.map((e) => e.trim().toLowerCase()))].filter(Boolean);
  const out = new Map<string, AddressStatus>();
  if (wanted.length === 0) return out;

  const [invites, roster] = await Promise.all([
    request.db
      .from("invitations")
      .select("email, status, expires_at")
      .eq("counselor_id", request.auth.userId)
      .in("email", wanted)
      .in("status", ["pending", "accepted"]),
    request.db.from("profiles").select("email").eq("counselor_id", request.auth.userId).limit(5000),
  ]);
  if (invites.error) throw fromPostgrest(invites.error);
  if (roster.error) throw fromPostgrest(roster.error);

  const now = Date.now();
  for (const r of (invites.data ?? []) as Row[]) {
    const email = String(r.email).toLowerCase();
    if (r.status === "accepted") out.set(email, "accepted");
    else if (!out.has(email) && Date.parse(String(r.expires_at)) >= now) out.set(email, "pending");
  }
  const wantedSet = new Set(wanted);
  for (const p of (roster.data ?? []) as Row[]) {
    const email = String(p.email ?? "").toLowerCase();
    if (wantedSet.has(email)) out.set(email, "joined");
  }
  return out;
}

export type ReferredBy = { referralId: string; fromStudentId: string; fromStudentName: string | null };

/** The v10 invitation DTO: a superset of the original `toInvitation`. */
export function toInvitationDetail(r: Row, referredBy: ReferredBy | null = null) {
  const accepter = r.accepted_by_profile as Row | null | undefined;
  const status = String(r.status) as "pending" | "accepted" | "revoked";
  const expiresAt = r.expires_at ? String(r.expires_at) : null;
  const requests = Array.isArray(r.intake_requests) ? (r.intake_requests as Row[]) : [];
  return {
    id: String(r.id),
    email: String(r.email),
    status,
    createdAt: String(r.created_at),
    expiresAt,
    acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
    acceptedByName: accepter ? String(accepter.full_name ?? "") || null : null,
    acceptedBy: r.accepted_by ? String(r.accepted_by) : null,
    /** Pending past its expiry: the link no longer works. */
    expired: status === "pending" && expiresAt !== null && Date.parse(expiresAt) < Date.now(),
    fullName: r.full_name ? String(r.full_name) : null,
    gradeLevel: r.grade_level ? String(r.grade_level) : null,
    gradYear: typeof r.grad_year === "number" ? r.grad_year : null,
    timezone: r.timezone ? String(r.timezone) : null,
    note: r.note ? String(r.note) : null,
    audience: (r.audience === "family" ? "family" : "student") as "student" | "family",
    source: (r.source ? String(r.source) : "single") as InvitationSource,
    intakeRequests: requests.map((q) => ({
      id: String(q.id),
      label: String(q.label),
      provided: q.provided === true,
    })),
    requestedAt: r.requested_at ? String(r.requested_at) : null,
    dismissedAt: r.dismissed_at ? String(r.dismissed_at) : null,
    /** The student pressed Submit on what was asked for (new-student onboarding). */
    submittedAt: r.submitted_at ? String(r.submitted_at) : null,
    /** The counselor confirmed: no longer "Building profile". */
    confirmedAt: r.confirmed_at ? String(r.confirmed_at) : null,
    referredBy,
  };
}
export type InvitationDetail = ReturnType<typeof toInvitationDetail>;

/**
 * The CSV columns kept on these invitations (20261029000003). Read apart from
 * INVITATION_COLUMNS so a database without the column still lists its cards:
 * any error here is "none".
 */
export async function importDataByInvitation(
  request: FastifyRequest,
  ids: string[]
): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  if (ids.length === 0) return out;
  const { data, error } = await request.db
    .from("invitations")
    .select("id, import_data")
    .eq("counselor_id", request.auth.userId)
    .in("id", ids)
    .not("import_data", "is", null);
  if (error) return out;
  for (const r of (data ?? []) as unknown as { id: string; import_data: unknown }[]) {
    const clean = toImportData(r.import_data);
    if (clean) out.set(r.id, clean);
  }
  return out;
}

/** A stored `import_data` as the card shows it: its text values, or null when it holds none. */
export function toImportData(d: unknown): Record<string, string> | null {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(d as Record<string, unknown>)) if (typeof v === "string") clean[k] = v;
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Invitations whose staged files and details are held (`invitations.staged_held_at`, 20261216000007): an account
 * other than the invited address's own accepted the link, so nothing staged was filed. The counselor's Confirm
 * releases them. Read apart from INVITATION_COLUMNS so a database without the column still lists its cards: then
 * (or if the read fails) nothing reads as held.
 */
export async function heldInvitationIds(request: FastifyRequest, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const { data, error } = await request.db
    .from("invitations")
    .select("id")
    .eq("counselor_id", request.auth.userId)
    .in("id", ids)
    .not("staged_held_at", "is", null);
  if (error) {
    if (!MISSING_COLUMN.has(error.code ?? "")) request.log.warn({ code: error.code }, "held invitations unreadable");
    return out;
  }
  for (const r of (data ?? []) as { id: string }[]) out.add(String(r.id));
  return out;
}

/**
 * How many things each draft holds (`invitations.info`, 20261127000001): its key count, 0 for `{}`. Read apart
 * from INVITATION_COLUMNS so a database without the column still lists its cards. `null` means the column is
 * not there (or the read failed): the caller leaves `infoCount` off, which is how the app knows the API
 * cannot take draft details.
 */
export async function infoCountsByInvitation(
  request: FastifyRequest,
  ids: string[]
): Promise<Map<string, number> | null> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const { data, error } = await request.db
    .from("invitations")
    .select("id, info")
    .eq("counselor_id", request.auth.userId)
    .in("id", ids);
  if (error) {
    if (!MISSING_COLUMN.has(error.code ?? "")) request.log.warn({ code: error.code }, "invitation info counts unreadable");
    return null;
  }
  for (const r of (data ?? []) as unknown as { id: string; info: unknown }[]) {
    const info = r.info;
    out.set(r.id, info && typeof info === "object" && !Array.isArray(info) ? Object.keys(info).length : 0);
  }
  return out;
}
