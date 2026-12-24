/**
 * Parent account invitations (migration 20261123000002): minting a link, the counselor's Invite / Resend, the
 * status a chip shows, and turning a good link into an account.
 *
 * Who may invite is the database's answer: `parent_invite_create_as` accepts the guardian's own student or a
 * counselor who manages that student's parents (and refuses an address that already has an account, or a parent the
 * counselor switched off), judged for the CALLER's id from their verified token. The token is made here, only its
 * sha256 goes to the database, and the token itself leaves the server only in the parent's email; the delivery
 * record keeps the email without its link (`recordText`). No client may record a token: one a client chose is one a
 * client can redeem, so a student could hold a parent account for any address (bug sweep 2026-11-28, A3;
 * 20261204000001).
 *
 * AUTHORIZATION, where the service role is used: `mintParentInvite`, whose actor is always `request.auth.userId`
 * (the counselor's Invite route, or the student adding their own parent), and the function re-checks that actor's
 * relationship to the guardian row; and `redeemParentInvite`, which creates the auth user for exactly the address
 * the invitation was emailed to (the token, which only that inbox received, is the proof the address is theirs) and
 * then lets `parent_invite_redeem` (service role only) decide, in one transaction, whether that brand-new account
 * becomes a parent account. If it refuses, the user is deleted again.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { brandedEmail, brandedText, sendEmail } from "./email.js";
import { HttpError, fromPostgrest } from "./errors.js";
import { normEmail } from "./parentCopy.js";
import {
  EMAIL_TAKEN,
  PARENT_INVITE_TEMPLATE,
  claimDecision,
  isFreshAccount,
  PASSWORD_MIN,
  hashInviteToken,
  hintOf,
  newInviteToken,
  oneLine,
  parentInviteEmail,
  parentJoinUrl,
  parentLoginUrl,
  parentSchemaMissing,
  toParentAccount,
  type ParentAccount,
} from "./parentAccounts.js";
import { replyAddressFor } from "./replyRouting.js";
import { serviceClient } from "./supabase.js";

type Row = Record<string, unknown>;
type Log = { warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };

export const parentAccountsUnavailable = () =>
  new HttpError(503, "Parent accounts aren't switched on yet", "parent_accounts_unavailable");

/** What minting a link came to. `signin`: the address already has a parent account, so there is nothing to join. */
export type Minted =
  | { kind: "join"; token: string; inviteId: string; studentId: string; email: string; expiresAt: string }
  | { kind: "signin" }
  | { kind: "unavailable" }
  | { kind: "refused"; code: string; message: string };

/**
 * A new link for one guardian row, for `actorId`: ALWAYS the signed-in caller's own id from their verified token
 * (`request.auth.userId`; a student for their own parent, or a counselor who manages that student's parents), never
 * a value from the request. The database function runs on the service role (no client may record a token, A3) and
 * re-checks that actor's relationship to the row.
 */
export async function mintParentInvite(actorId: string, guardianId: string, svc: SupabaseClient | null = serviceClient()): Promise<Minted> {
  if (!svc) return { kind: "unavailable" };
  const token = newInviteToken();
  const { data, error } = await svc.rpc("parent_invite_create_as", {
    p_actor: actorId,
    p_guardian: guardianId,
    p_token_hash: hashInviteToken(token),
  });
  if (error) {
    if (parentSchemaMissing(error)) return { kind: "unavailable" };
    const hint = hintOf(error);
    if (hint === "has_account") return { kind: "signin" };
    if (hint === "other_account") return { kind: "refused", code: "parent_email_taken", message: "That address already has a Meridies account that isn't a parent account. Ask for a different email." };
    if (hint === "guardian_off") return { kind: "refused", code: "guardian_off", message: "Switch this parent on first. A parent you've switched off can't see anything." };
    if (hint === "no_email") return { kind: "refused", code: "guardian_no_email", message: "Add an email for this parent first." };
    if (error.code === "P0002") return { kind: "refused", code: "guardian_not_found", message: "That parent isn't on file." };
    throw fromPostgrest(error);
  }
  const row = ((Array.isArray(data) ? data[0] : data) ?? {}) as Row;
  return {
    kind: "join",
    token,
    inviteId: String(row.id),
    studentId: String(row.student_id),
    email: String(row.email),
    expiresAt: String(row.expires_at),
  };
}

/** Which email carried the link, so the chip can show its delivery status. Best effort. */
export async function recordInviteDelivery(db: SupabaseClient, inviteId: string, deliveryId: string | null, log?: Log): Promise<void> {
  if (!deliveryId) return;
  const { error } = await db.rpc("parent_invite_set_delivery", { p_invite: inviteId, p_delivery: deliveryId });
  if (error) log?.warn({ code: error.code }, "parent invite: delivery not linked");
}

/**
 * Each parent row's account state for these students, as the caller (a counselor) may see it. Null when the
 * migration isn't applied: the app then shows no Invite at all. Never throws for an unreadable answer: the
 * composer and the directory carry on without the field.
 */
export async function loadParentAccounts(db: SupabaseClient, studentIds: string[], log?: Log): Promise<Map<string, ParentAccount> | null> {
  const ids = [...new Set(studentIds)];
  const out = new Map<string, ParentAccount>();
  if (ids.length === 0) return out;
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.rpc("parent_invite_status", { p_students: ids.slice(i, i + 200) });
    if (error) {
      if (!parentSchemaMissing(error)) log?.warn({ code: error.code }, "parent account status unreadable");
      return null;
    }
    for (const [id, account] of parentAccountsFrom((data ?? []) as Row[])) out.set(id, account);
  }
  return out;
}

/** `parent_invite_status` rows by guardian (also as `guardian_directory_read` carries them). */
export function parentAccountsFrom(rows: readonly Row[], now = Date.now()): Map<string, ParentAccount> {
  return new Map(rows.map((r) => [String(r.guardian_id), toParentAccount(r, now)]));
}

export type CounselorInviteResult = { parentAccount: ParentAccount; emailed: boolean };

/**
 * The counselor's "Invite to Meridies" / "Resend invite" for one parent row. The database decides whether they may
 * (parent_invite_create_as, for `counselorId`, which the route takes from request.auth.userId); a parent who already
 * has an account gets the "it's on your parent view" email.
 */
export async function counselorInvite(args: {
  db: SupabaseClient;
  guardianId: string;
  counselorId: string;
  counselorName: string | null;
  counselorEmail: string | null;
  log?: Log;
  // `svc`: the service client the link is minted on (tests pass a fake, or null for "not configured").
  deps?: { send?: typeof sendEmail; svc?: SupabaseClient | null };
}): Promise<CounselorInviteResult> {
  const { db, guardianId, log } = args;
  const send = args.deps?.send ?? sendEmail;
  const { data: g, error: gErr } = await db.from("guardians").select("id, student_id, full_name, email").eq("id", guardianId).maybeSingle();
  if (gErr) throw fromPostgrest(gErr);
  if (!g) throw new HttpError(404, "That parent isn't on file", "guardian_not_found");
  const guardian = g as Row;
  const studentId = String(guardian.student_id);

  const svc = args.deps && "svc" in args.deps ? (args.deps.svc ?? null) : serviceClient();
  const minted = await mintParentInvite(args.counselorId, guardianId, svc);
  if (minted.kind === "unavailable") throw parentAccountsUnavailable();
  if (minted.kind === "refused") throw new HttpError(409, minted.message, minted.code);

  const { data: s } = await db.from("profiles").select("full_name").eq("id", studentId).maybeSingle();
  const studentName = oneLine((s as Row | null)?.full_name as string | null);
  const to = minted.kind === "join" ? minted.email : (normEmail(guardian.email as string | null) as string);
  const copy = parentInviteEmail({
    studentName,
    parentName: String(guardian.full_name ?? ""),
    counselorName: args.counselorName,
    kind: minted.kind,
    url: minted.kind === "join" ? parentJoinUrl(minted.token) : parentLoginUrl(),
  });
  const replyTo =
    (await replyAddressFor({ counselorId: args.counselorId, party: "parent", studentId, guardianId }, log)) ??
    normEmail(args.counselorEmail) ??
    undefined;
  const template = { heading: copy.heading, paragraphs: copy.paragraphs, cta: copy.cta, footnote: copy.footnote };
  const result = await send({
    to,
    subject: copy.subject,
    html: brandedEmail(template),
    text: brandedText(template),
    // The delivery record never keeps the link: it is the capability to make the account.
    recordText: brandedText({ ...template, cta: undefined }),
    template: PARENT_INVITE_TEMPLATE,
    fromName: args.counselorName,
    tags: [{ name: "category", value: PARENT_INVITE_TEMPLATE }],
    student_id: studentId,
    recipient_kind: "guardian",
    recipient_id: guardianId,
    ...(replyTo ? { replyTo } : {}),
    logger: log as never,
  });

  if (minted.kind === "join") {
    await recordInviteDelivery(db, minted.inviteId, result.deliveryId ?? null, log);
    const status = await loadParentAccounts(db, [studentId], log);
    const fresh = status?.get(guardianId);
    return {
      parentAccount: fresh ?? { state: "invited", invitedAt: new Date().toISOString(), expiresAt: minted.expiresAt, delivery: null },
      emailed: result.sent,
    };
  }
  return { parentAccount: { state: "joined", invitedAt: null, expiresAt: null, delivery: null }, emailed: result.sent };
}

// ---- the join page ------------------------------------------------------------------------------------------------

export type InvitePreview = {
  valid: boolean;
  /** Why not, when it isn't: invalid | expired | used | removed. */
  reason: string | null;
  email: string | null;
  studentFirstName: string | null;
  counselorName: string | null;
  /** The address already has a parent account: sign in instead. */
  hasAccount: boolean;
};

export async function previewParentInvite(anon: SupabaseClient, token: string): Promise<InvitePreview> {
  const { data, error } = await anon.rpc("parent_invite_preview", { p_token_hash: hashInviteToken(token) });
  if (error) {
    if (parentSchemaMissing(error)) throw parentAccountsUnavailable();
    throw fromPostgrest(error);
  }
  const r = ((Array.isArray(data) ? data[0] : data) ?? {}) as Row;
  return {
    valid: r.valid === true,
    reason: r.valid === true ? null : typeof r.reason === "string" ? r.reason : "invalid",
    email: r.valid === true ? ((r.email as string | null) ?? null) : null,
    studentFirstName: r.valid === true ? oneLine(r.student_first as string | null, 60) || null : null,
    counselorName: r.valid === true ? oneLine(r.counselor_name as string | null) || null : null,
    hasAccount: r.has_account === true,
  };
}

const REDEEM_WORDS: Record<string, { status: number; message: string }> = {
  invalid: { status: 404, message: "This link isn't valid. Ask for a new invitation." },
  used: { status: 409, message: "This link has already been used. Sign in instead." },
  expired: { status: 410, message: "This link has expired. Ask for a new invitation." },
  removed: { status: 410, message: "This invitation is no longer valid. Ask for a new one." },
  wrong_account: { status: 409, message: "This invitation can't be used with that account." },
};

/**
 * Create the parent's account from a good link: the auth user for the invited address (confirmed, since the link
 * only reached that inbox), then `parent_invite_redeem` in one transaction. Answers the address to sign in with.
 */
export async function redeemParentInvite(args: {
  token: string;
  fullName: string;
  password: string;
  anon: SupabaseClient;
  log?: Log;
  deps?: { svc?: SupabaseClient | null };
}): Promise<{ email: string }> {
  const svc = args.deps?.svc !== undefined ? args.deps.svc : serviceClient();
  if (!svc) throw parentAccountsUnavailable();
  if (args.password.length < PASSWORD_MIN) throw new HttpError(400, `Use at least ${PASSWORD_MIN} characters for your password.`, "weak_password");

  const preview = await previewParentInvite(args.anon, args.token);
  if (!preview.valid || !preview.email) {
    if (preview.reason === "used" || preview.hasAccount) throw new HttpError(409, "You already have a parent account. Sign in instead.", "parent_has_account");
    const w = REDEEM_WORDS[preview.reason ?? "invalid"] ?? REDEEM_WORDS.invalid!;
    throw new HttpError(w.status, w.message, `invite_${preview.reason ?? "invalid"}`);
  }
  if (preview.hasAccount) throw new HttpError(409, "You already have a parent account. Sign in instead.", "parent_has_account");
  const email = preview.email;

  const created = await svc.auth.admin.createUser({
    email,
    password: args.password,
    email_confirm: true,
    user_metadata: { full_name: oneLine(args.fullName, 120) },
  });
  if (created.error || !created.data.user) {
    const e = created.error as { status?: number; code?: string; message?: string } | null;
    if (e?.code === "email_exists" || e?.status === 422 && /already/i.test(e?.message ?? "")) {
      throw new HttpError(409, EMAIL_TAKEN, "email_taken");
    }
    if (e?.code === "weak_password" || /password/i.test(e?.message ?? "")) {
      throw new HttpError(400, oneLine(e?.message, 200) || "Choose a stronger password.", "weak_password");
    }
    args.log?.error({ status: e?.status, code: e?.code }, "parent account: create user failed");
    throw new HttpError(503, "Couldn't create your account right now. Try again in a few minutes.", "parent_signup_failed");
  }
  const userId = created.data.user.id;

  const { error } = await svc.rpc("parent_invite_redeem", { p_token_hash: hashInviteToken(args.token), p_user: userId });
  if (error) {
    // The account was made for this link only: take it back so the address isn't left holding a student account.
    const { error: delErr } = await svc.auth.admin.deleteUser(userId);
    if (delErr) args.log?.error({ status: delErr.status }, "parent account: cleanup after a refused redeem failed");
    const hint = hintOf(error);
    if (hint && REDEEM_WORDS[hint]) throw new HttpError(REDEEM_WORDS[hint]!.status, REDEEM_WORDS[hint]!.message, `invite_${hint}`);
    if (parentSchemaMissing(error)) throw parentAccountsUnavailable();
    args.log?.error({ code: error.code }, "parent account: redeem failed");
    throw new HttpError(503, "Couldn't create your account right now. Try again in a few minutes.", "parent_signup_failed");
  }
  return { email };
}


// ---- Google on the parent path ------------------------------------------------------------------------------------

export type ClaimResult =
  | { outcome: "parent" }
  | { outcome: "refused"; status: number; code: string; message: string; maskedEmail?: string; signedOut: boolean };

/**
 * A signed-in OAuth user (Google) arriving on the parent path, with the invitation that rode the round trip in an
 * httpOnly cookie (or none, from the login page's Parent card). `claimDecision` decides; this does the reads and the
 * one write. The address compared is the auth user's own, read with the service role, with the provider's
 * verification (`email_confirmed_at`); `parent_invite_redeem` checks it again in its transaction.
 *
 * AUTHORIZATION: the service role reads only the CALLER's auth user (their verified id from the JWT), redeems an
 * invitation for that same id (the function refuses anything but a matching, verified, role-less account), and
 * deletes the caller's own account only when the parent path itself just made it (`isFreshAccount`: no role, nothing
 * in it, under 15 minutes old), so a refused Google sign-in never leaves a stray account to be onboarded as a student.
 */
export async function claimParentInvite(args: {
  userId: string;
  profile: { role: string; role_confirmed: boolean; counselor_id: string | null; firm_id?: string | null; onboarding_step: number; onboarding_complete: boolean };
  token: string | null;
  anon: SupabaseClient;
  log?: Log;
  now?: number;
  deps?: { svc?: SupabaseClient | null };
}): Promise<ClaimResult> {
  const svc = args.deps?.svc !== undefined ? args.deps.svc : serviceClient();
  if (!svc) throw parentAccountsUnavailable();
  const { data: au, error: auErr } = await svc.auth.admin.getUserById(args.userId);
  if (auErr || !au?.user) {
    args.log?.error({ status: auErr?.status }, "parent claim: auth user unreadable");
    throw new HttpError(503, "Couldn't check your account right now. Try again.", "parent_signup_failed");
  }
  const preview = args.token ? await previewParentInvite(args.anon, args.token) : null;
  const p = args.profile;
  const input = {
    role: p.role,
    roleConfirmed: p.role_confirmed === true,
    counselorId: p.counselor_id ?? null,
    firmId: p.firm_id ?? null,
    onboardingStep: Number(p.onboarding_step ?? 0),
    onboardingComplete: p.onboarding_complete === true,
    authEmail: au.user.email ?? null,
    emailVerified: Boolean(au.user.email_confirmed_at),
    createdAt: au.user.created_at ?? null,
    hasToken: Boolean(args.token),
    preview,
    now: args.now ?? Date.now(),
  };
  const decision = claimDecision(input);
  if (decision.kind === "parent") return { outcome: "parent" };

  const takeBack = async () => {
    const { error } = await svc.auth.admin.deleteUser(args.userId);
    if (error) args.log?.error({ status: error.status }, "parent claim: a fresh account wasn't taken back");
    return !error;
  };

  if (decision.kind === "refuse") {
    const signedOut = decision.deleteFresh ? await takeBack() : false;
    const { kind: _kind, deleteFresh: _d, ...rest } = decision;
    return { outcome: "refused", ...rest, signedOut };
  }

  const { error } = await svc.rpc("parent_invite_redeem", { p_token_hash: hashInviteToken(args.token as string), p_user: args.userId });
  if (error) {
    if (parentSchemaMissing(error)) throw parentAccountsUnavailable();
    const hint = hintOf(error);
    const w = (hint && REDEEM_WORDS[hint]) || null;
    args.log?.warn({ code: error.code, hint }, "parent claim: redeem refused");
    const fresh = isFreshAccount(input) ? await takeBack() : false;
    return {
      outcome: "refused",
      status: w?.status ?? 503,
      code: hint ? `invite_${hint}` : "parent_signup_failed",
      message: w?.message ?? "Couldn't make your parent account right now. Try again in a few minutes.",
      signedOut: fresh,
    };
  }
  return { outcome: "parent" };
}
