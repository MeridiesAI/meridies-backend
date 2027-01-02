/**
 * The family's old address is told when a card edit cancelled what was sent there (bug sweep 2026-11-28, A7 follow-up;
 * migration 20261218000004).
 *
 * The database writes a `family_address_notices` row in the same statement as the card edit, and only when the change
 * expired a live /agree link or took Review off a family pay token (`private.pipeline_contacts_family_address_changed`),
 * so a direct PostgREST edit is covered too. This file sends those rows:
 *
 * - right after PATCH /pipeline/contacts/:id changed an address (`contactId` given: that card's rows only), and
 * - on every run of the message dispatch cron, for the rest (a direct edit, a failed send).
 *
 * Service role only (no client reads or writes the table). Each row is claimed with a conditional update before it is
 * sent, so two runs never send one twice; Resend's Idempotency-Key covers a crash between the send and the bookkeeping.
 * A row older than MAX_AGE_DAYS or tried MAX_ATTEMPTS times is never sent. The email names the person who made the
 * change and the student, never the new address, and tells the family to reach the counselor through details they
 * already have, not by replying. It never throws.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { brandedEmail, brandedText, sendEmail } from "./email.js";

type Row = Record<string, unknown>;
type Log = { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void };

export const MAX_ATTEMPTS = 5;
export const MAX_AGE_DAYS = 7;
/** A claim nobody finished (a crash mid-send) is due again after this. */
export const CLAIM_MS = 10 * 60_000;
export const MAX_PER_RUN = 50;

/** One line, at most `max` characters, or null. */
function line(text: unknown, max = 80): string | null {
  if (typeof text !== "string") return null;
  const one = text.replace(/\s+/g, " ").trim().slice(0, max);
  return one || null;
}

/** The email's words (pure). */
export function familyAddressNoticeWords(f: { changedBy: string | null; studentName: string | null }): {
  subject: string;
  heading: string;
  paragraphs: string[];
} {
  const who = line(f.changedBy) ?? "Your consultant";
  const student = line(f.studentName);
  const family = student ? `${student}'s family` : "your family";
  return {
    subject: "Your contact email on Meridies was changed",
    heading: "Your contact email was changed",
    paragraphs: [
      `${who} changed the email address Meridies uses to reach ${family} from this address to a different one.`,
      "Agreement links sent to this address no longer work. New agreement links will go to the new address.",
      `If you expected this, there's nothing to do. If you didn't, please contact ${who} directly, using contact details you already have, rather than replying to this email.`,
    ],
  };
}

export type NoticeTally = { sent: number; failed: number; skipped: number };

export async function sendFamilyAddressNotices(
  svc: SupabaseClient,
  log: Log,
  opts: { contactId?: string; now?: Date } = {}
): Promise<NoticeTally> {
  const tally: NoticeTally = { sent: 0, failed: 0, skipped: 0 };
  try {
    const now = opts.now ?? new Date();
    const oldest = new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString();
    let q = svc
      .from("family_address_notices")
      .select("id, contact_id, old_email, changed_by, claimed_at, attempts")
      .is("sent_at", null)
      .lt("attempts", MAX_ATTEMPTS)
      .gte("created_at", oldest)
      .order("created_at", { ascending: true })
      .limit(MAX_PER_RUN);
    if (opts.contactId) q = q.eq("contact_id", opts.contactId);
    const { data, error } = await q;
    if (error) {
      // 42P01 / PGRST205: the migration isn't applied yet. Nothing to send.
      log.warn({ err: error.message }, "family address notices: read failed");
      return tally;
    }
    for (const n of (data ?? []) as Row[]) {
      const claimedAt = n.claimed_at ? new Date(String(n.claimed_at)).getTime() : null;
      if (claimedAt !== null && now.getTime() - claimedAt < CLAIM_MS) {
        tally.skipped++;
        continue;
      }
      // Claim it: only if nobody else has since (same claimed_at and attempts as read).
      let claim = svc
        .from("family_address_notices")
        .update({ claimed_at: now.toISOString(), attempts: Number(n.attempts ?? 0) + 1 })
        .eq("id", String(n.id))
        .eq("attempts", Number(n.attempts ?? 0))
        .is("sent_at", null);
      claim = n.claimed_at ? claim.eq("claimed_at", String(n.claimed_at)) : claim.is("claimed_at", null);
      const { data: claimed, error: claimErr } = await claim.select("id");
      if (claimErr || !claimed?.length) {
        tally.skipped++;
        continue;
      }

      const [contact, changer] = await Promise.all([
        svc.from("pipeline_contacts").select("student_name, owner_id, counselor_id").eq("id", String(n.contact_id)).maybeSingle(),
        n.changed_by
          ? svc.from("profiles").select("full_name").eq("id", String(n.changed_by)).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);
      const c = (contact.data ?? null) as Row | null;
      let changedBy = line((changer.data as Row | null)?.full_name);
      if (!changedBy && c) {
        // A change no signed-in user made (the service role): name the card's owner.
        const ownerId = String(c.owner_id ?? c.counselor_id ?? "");
        if (ownerId) {
          const { data: owner } = await svc.from("profiles").select("full_name").eq("id", ownerId).maybeSingle();
          changedBy = line((owner as Row | null)?.full_name);
        }
      }
      const words = familyAddressNoticeWords({ changedBy, studentName: c ? (c.student_name as string | null) : null });
      const result = await sendEmail({
        to: String(n.old_email),
        subject: words.subject,
        html: brandedEmail({ heading: words.heading, paragraphs: words.paragraphs }),
        text: brandedText({ heading: words.heading, paragraphs: words.paragraphs }),
        template: "family-address-changed",
        idempotencyKey: `family-address-notice:${String(n.id)}`,
        logger: log as never,
      }).catch((err: unknown) => ({ sent: false, error: err instanceof Error ? err.message : String(err) }));

      const sent = result.sent === true;
      const { error: doneErr } = await svc
        .from("family_address_notices")
        .update(
          sent
            ? { sent_at: new Date().toISOString(), last_error: null }
            : { claimed_at: null, last_error: String(result.error ?? "not sent").slice(0, 500) }
        )
        .eq("id", String(n.id));
      if (doneErr) log.warn({ err: doneErr.message, notice: n.id }, "family address notices: bookkeeping failed");
      if (sent) tally.sent++;
      else {
        tally.failed++;
        log.warn({ notice: n.id }, "family address notice not sent");
      }
    }
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "family address notices failed");
  }
  return tally;
}
