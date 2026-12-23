/**
 * Someone other than the invited address joined, and the staged files and details are on hold
 * (20261216000007, A2 follow-up 20261217000002).
 *
 * The database writes the counselor's bell notification itself, the moment the hold is set, so a direct
 * `rpc/accept_invitation` is covered too. This file adds the two things the API does:
 *
 * - `emailStagedHold`: one email to the counselor after POST /invites/accept made a hold, in the same plain words
 *   as the bell row. Runs inside the JOINING student's request, so it never trusts anything the request carries: it
 *   reads, with the service role, only the invitation this caller has just been named the acceptor of
 *   (`accepted_by` = request.auth.userId, held in the last few minutes, not confirmed), and writes only to that
 *   invitation's counselor while approved (fail closed). Once per invitation (`consumeRateLimit`). The joining
 *   account gets nothing back from it: it runs after the response is decided and never throws.
 * - `heldStagingByInvitation`: for the counselor's New student card, the joined account's sign-in email and the held
 *   files' names (never paths or ids), read on the counselor's own client (RLS: their invitations, their staged
 *   rows, their roster's profiles).
 */

import type { FastifyRequest } from "fastify";
import { env } from "../env.js";
import { isCounselorApproved } from "./access.js";
import { brandedEmail, brandedText, sendEmail } from "./email.js";
import { consumeRateLimit } from "./limits.js";
import { serviceClient } from "./supabase.js";

type Row = Record<string, unknown>;

/** How long after the hold the accept's own email may still go out (the request that made it). */
const RECENT_HOLD_MS = 5 * 60_000;
/** Names shown on the card and in the email. */
export const HELD_FILES_SHOWN = 50;

/** One line, at most `max` characters, or null (the database's private.staged_hold_label). */
export function holdLabel(text: unknown, max = 80): string | null {
  if (typeof text !== "string") return null;
  const one = text.replace(/\s+/g, " ").trim().slice(0, max);
  return one || null;
}

export type StagedHoldFacts = {
  invitedEmail: string | null;
  joinedEmail: string | null;
  joinedName: string | null;
  /** The joined account's sign-in email is confirmed. */
  joinedConfirmed: boolean;
  fileNames: string[];
  fileCount: number;
  hasDetails: boolean;
};

/** The words of the notice, the same as the bell row the database writes. */
export function stagedHoldWords(f: StagedHoldFacts): { heading: string; paragraphs: string[] } {
  const invited = holdLabel(f.invitedEmail?.toLowerCase());
  const joined = holdLabel(f.joinedEmail?.toLowerCase());
  const name = holdLabel(f.joinedName);
  const who = `${joined ?? "An account without an email"}${name ? ` (${name})` : ""}`;
  const files = f.fileCount === 1 ? "1 file" : `${f.fileCount} files`;
  const held =
    f.fileCount > 0 && f.hasDetails
      ? `The ${files} and the details you added for this student are`
      : f.fileCount > 0
        ? `The ${files} you added for this student ${f.fileCount === 1 ? "is" : "are"}`
        : "The details you added for this student are";
  const unconfirmed = joined && joined === invited && !f.joinedConfirmed ? " They haven't confirmed that email address yet." : "";
  return {
    heading: `Someone other than ${invited ?? "the invited email"} joined with your invitation`.slice(0, 300),
    paragraphs: [
      `${who} joined using the invitation you sent to ${invited ?? "another address"}.${unconfirmed}`,
      `${held} on hold: they haven't been added to this account. Check who this is on the New student card on Overview. Confirm only if it is your student; confirming adds them.`,
    ],
  };
}

/**
 * After POST /invites/accept: email the counselor when that accept made a hold. Never throws.
 */
export async function emailStagedHold(request: FastifyRequest): Promise<void> {
  try {
    const svc = serviceClient();
    if (!svc) return;
    const since = new Date(Date.now() - RECENT_HOLD_MS).toISOString();
    const { data: inv, error } = await svc
      .from("invitations")
      .select("id, email, counselor_id, info, staged_held_at")
      .eq("accepted_by", request.auth.userId)
      .eq("status", "accepted")
      .is("confirmed_at", null)
      .gte("staged_held_at", since)
      .order("staged_held_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !inv) return;
    const counselorId = String(inv.counselor_id);
    if (!(await isCounselorApproved(svc, counselorId))) return;
    // One email per held invitation, whatever retries.
    if (!(await consumeRateLimit(`staged-hold-email:${inv.id}`, 1, 30 * 86_400, request.log))) return;

    const [{ data: docs }, { data: counselor }, { data: auth }] = await Promise.all([
      svc
        .from("invitation_documents")
        .select("filename, title")
        .eq("invitation_id", inv.id)
        .order("created_at", { ascending: true })
        .limit(HELD_FILES_SHOWN),
      svc.from("profiles").select("email").eq("id", counselorId).maybeSingle(),
      svc.auth.admin.getUserById(request.auth.userId),
    ]);
    const to = (counselor?.email as string | null) ?? null;
    if (!to) return;
    const fileNames = ((docs ?? []) as Row[]).map(heldFileName);
    const info = inv.info as Record<string, unknown> | null;
    const words = stagedHoldWords({
      invitedEmail: String(inv.email ?? ""),
      joinedEmail: auth?.user?.email ?? null,
      joinedName: request.profile.full_name ?? null,
      joinedConfirmed: Boolean(auth?.user?.email_confirmed_at),
      fileNames,
      fileCount: fileNames.length,
      hasDetails: !!info && Object.keys(info).length > 0,
    });
    const template = {
      heading: words.heading,
      paragraphs: words.paragraphs,
      bullets: fileNames.slice(0, 8),
      cta: { label: "Open Overview", url: `${env.APP_URL}/dashboard/counselor#student-profiles` },
    };
    await sendEmail({
      to,
      subject: words.heading.slice(0, 150),
      html: brandedEmail(template),
      text: brandedText(template),
      template: "staged-hold-counselor",
      student_id: request.auth.userId,
      recipient_id: counselorId,
      recipient_kind: "counselor",
      logger: request.log,
    });
  } catch (err) {
    request.log.error({ msg: err instanceof Error ? err.message : "unknown" }, "staged hold email failed");
  }
}

/** A held file's name on the card and in the email. */
export const heldFileName = (d: { title?: unknown; filename?: unknown }): string =>
  holdLabel(d.title) ?? holdLabel(d.filename) ?? "A file";

export type HeldStaging = { joinedEmail: string | null; heldFiles: string[] };

/**
 * For held invitations (ids the caller already knows are held and theirs): who joined and the held files' names.
 * On the counselor's own client. A failed read leaves the entry with what it has (the card still says "on hold").
 */
export async function heldStagingByInvitation(
  request: FastifyRequest,
  held: { id: string; acceptedBy: string | null }[]
): Promise<Map<string, HeldStaging>> {
  const out = new Map<string, HeldStaging>();
  if (held.length === 0) return out;
  for (const h of held) out.set(h.id, { joinedEmail: null, heldFiles: [] });

  const studentIds = [...new Set(held.map((h) => h.acceptedBy).filter((x): x is string => !!x))];
  const [docs, profiles] = await Promise.all([
    request.db
      .from("invitation_documents")
      .select("invitation_id, filename, title")
      .eq("counselor_id", request.auth.userId)
      .in("invitation_id", held.map((h) => h.id))
      .order("created_at", { ascending: true })
      .limit(held.length * HELD_FILES_SHOWN),
    studentIds.length
      ? request.db.from("profiles").select("id, email").in("id", studentIds)
      : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  if (docs.error) request.log.warn({ code: docs.error.code }, "held files unreadable");
  for (const d of (docs.data ?? []) as Row[]) {
    const entry = out.get(String(d.invitation_id));
    if (entry && entry.heldFiles.length < HELD_FILES_SHOWN) {
      entry.heldFiles.push(heldFileName(d));
    }
  }
  if (profiles.error) request.log.warn({ code: profiles.error.code }, "joined accounts unreadable");
  const emailById = new Map(((profiles.data ?? []) as Row[]).map((p) => [String(p.id), holdLabel(p.email, 254)]));
  for (const h of held) {
    const entry = out.get(h.id)!;
    entry.joinedEmail = h.acceptedBy ? (emailById.get(h.acceptedBy) ?? null) : null;
  }
  return out;
}
