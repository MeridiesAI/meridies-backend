/**
 * Deliver a parent alert that has already cleared the gates.
 *
 * This does not decide *whether* an alert may go — quiet hours, the anti-spam
 * throttle and `student_alert_prefs` are all decided before the row is written
 * `queued` (see `alertBlockedReason` / `resolveAlertRecipients`). It only
 * carries a `queued` row to the recipients the row already names, over the
 * channel the counselor chose, and then records what actually happened.
 *
 * The alert's own status is the truth, never an optimistic one:
 * - `sent` when at least one message was accepted by a provider (that is what
 *   the throttle has to count, or a partial send would let a second alert out);
 * - `queued` when nothing was accepted but at least one text is waiting on an
 *   SMS provider that isn't configured yet;
 * - `failed` when every attempt failed or nobody on the row had a usable
 *   address for the channel.
 *
 * Works with the caller's RLS-bound client or the service client, so a
 * scheduled sender can reuse it (`lib/parentAlertDispatch.ts`, which records
 * the outcome itself: `recordStatus: false`). The recipient ids come from the
 * alert row, not from a client, so there is no id here to verify.
 *
 * Each email carries a stable Resend idempotency key
 * (`parent-alert:<alert>:<recipient kind>:<recipient>`): one alert reaches one
 * person once, so a retry, or a dispatcher picking up a row whose request died
 * mid-send, is answered from the first send instead of mailing again.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  brandedEmail,
  brandedText,
  sendEmail,
  sendSms,
  type SmsStatus,
} from "./email.js";
import { alertFootnote } from "./parentCopy.js";
import { replyAddressFor } from "./replyRouting.js";

type Logger = {
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

export type ParentAlertRow = {
  id: string;
  student_id: string;
  guardian_id: string | null;
  copy_student: boolean;
  subject: string;
  body: string;
  action_items: string[] | null;
  channel: "email" | "sms" | "both";
};

export type AlertDeliveryAttempt = {
  recipient: "guardian" | "student";
  channel: "email" | "sms";
  /** `unavailable`: no address of that kind on file, so nothing was attempted. */
  status: SmsStatus | "unavailable";
  error: string | null;
};

export type AlertDeliveryResult = {
  status: "sent" | "queued" | "failed";
  attempts: AlertDeliveryAttempt[];
};

type Recipient = {
  kind: "guardian" | "student";
  id: string;
  email: string | null;
  phone: string | null;
};

function smsBody(alert: ParentAlertRow): string {
  return `Meridies: ${alert.body.trim()}`;
}

/** Resend's idempotency key for one alert to one person (see the header). */
export function alertEmailKey(alertId: string, kind: "guardian" | "student", recipientId: string): string {
  return `parent-alert:${alertId}:${kind}:${recipientId}`;
}

export async function deliverParentAlert(
  ctx: { db: SupabaseClient },
  alert: ParentAlertRow,
  logger?: Logger,
  /** Who is sending: their name signs the email and their address takes the replies. */
  sender?: { id?: string; name: string | null; email: string | null },
  /** `recordStatus: false`: leave the row as it is; the caller writes the outcome (the dispatcher's retries). */
  opts: { recordStatus?: boolean } = {}
): Promise<AlertDeliveryResult> {
  const recipients: Recipient[] = [];

  if (alert.guardian_id) {
    const { data, error } = await ctx.db
      .from("guardians")
      .select("id, email, phone")
      .eq("id", alert.guardian_id)
      .eq("student_id", alert.student_id)
      .maybeSingle();
    if (error) logger?.error({ err: error.message }, "parent alert: guardian lookup failed");
    if (data) {
      recipients.push({
        kind: "guardian",
        id: data.id as string,
        email: (data.email as string | null) ?? null,
        phone: (data.phone as string | null) ?? null,
      });
    }
  }

  let studentName: string | null = null;
  {
    const { data, error } = await ctx.db
      .from("profiles")
      .select("id, full_name, email, phone")
      .eq("id", alert.student_id)
      .maybeSingle();
    if (error) logger?.error({ err: error.message }, "parent alert: student lookup failed");
    studentName = (data?.full_name as string | null) ?? null;
    if (alert.copy_student && data) {
      recipients.push({
        kind: "student",
        id: data.id as string,
        email: (data.email as string | null) ?? null,
        phone: (data.phone as string | null) ?? null,
      });
    }
  }

  const wantEmail = alert.channel === "email" || alert.channel === "both";
  const wantSms = alert.channel === "sms" || alert.channel === "both";

  const templateFor = (kind: "guardian" | "student") => ({
    heading: alert.subject,
    paragraphs: alert.body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean),
    bullets: alert.action_items?.length ? alert.action_items : undefined,
    footnote: alertFootnote(kind, studentName, sender?.name ?? null),
  });

  const attempts: AlertDeliveryAttempt[] = [];

  for (const r of recipients) {
    const columns = {
      student_id: alert.student_id,
      parent_alert_id: alert.id,
      recipient_kind: r.kind,
      recipient_id: r.id,
      template: "parent-alert",
      logger,
    } as const;

    if (wantEmail) {
      if (!r.email) {
        attempts.push({ recipient: r.kind, channel: "email", status: "unavailable", error: "no email address on file" });
      } else {
        const template = templateFor(r.kind);
        // A reply lands on the family's thread in the app (the alert's sender,
        // this student, this guardian); otherwise in the sender's own inbox.
        const replyTo =
          (sender?.id
            ? await replyAddressFor(
                r.kind === "guardian"
                  ? { counselorId: sender.id, party: "parent", studentId: alert.student_id, guardianId: r.id }
                  : { counselorId: sender.id, party: "student", studentId: alert.student_id },
                logger
              )
            : undefined) ??
          sender?.email ??
          undefined;
        const res = await sendEmail({
          ...columns,
          to: r.email,
          subject: alert.subject,
          html: brandedEmail(template),
          text: brandedText(template),
          ...(replyTo ? { replyTo } : {}),
          fromName: sender?.name ?? null,
          idempotencyKey: alertEmailKey(alert.id, r.kind, r.id),
        });
        attempts.push({
          recipient: r.kind,
          channel: "email",
          status: res.sent ? "sent" : "failed",
          error: res.sent ? null : res.error ?? "the email did not go out",
        });
      }
    }

    if (wantSms) {
      if (!r.phone) {
        attempts.push({ recipient: r.kind, channel: "sms", status: "unavailable", error: "no phone number on file" });
      } else {
        const res = await sendSms({ ...columns, to: r.phone, body: smsBody(alert), counselorId: sender?.id ?? null });
        attempts.push({ recipient: r.kind, channel: "sms", status: res.status, error: res.error });
      }
    }
  }

  if (recipients.length === 0) {
    attempts.push({
      recipient: alert.guardian_id ? "guardian" : "student",
      channel: wantSms && !wantEmail ? "sms" : "email",
      status: "unavailable",
      error: "the recipient on this alert could not be found",
    });
  }

  const status: AlertDeliveryResult["status"] = attempts.some((a) => a.status === "sent")
    ? "sent"
    : attempts.some((a) => a.status === "queued")
      ? "queued"
      : "failed";

  if (status !== "queued" && opts.recordStatus !== false) {
    const update: Record<string, unknown> = { status };
    if (status === "sent") update.sent_at = new Date().toISOString();
    const { error } = await ctx.db
      .from("parent_alerts")
      .update(update)
      .eq("id", alert.id)
      .eq("status", "queued");
    if (error) logger?.error({ err: error.message }, "parent alert: status update failed");
  }

  return { status, attempts };
}
