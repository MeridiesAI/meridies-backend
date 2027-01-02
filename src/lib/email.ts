/**
 * Outbound email (Resend) and SMS (Twilio) — the API's outbound edge.
 *
 * Sends are best-effort: a failure logs and returns `{ sent: false }` rather
 * than throwing, so a Resend outage never blocks a counselor from creating the
 * invitation, the task, or the blast. Every attempt is written to
 * `message_deliveries` (provider='resend') for an audit trail, exactly as that
 * table anticipates, using the service role because the table is deliberately
 * not client-writable.
 *
 * SMS goes through Twilio's REST API (`sendSms`, plain fetch, no SDK). Without
 * Twilio configured it writes a `queued` delivery row rather than pretending to
 * have sent anything — a task that claims it texted a student and didn't is
 * worse than one that says it's queued. A text is only ever `sent` after a 2xx
 * from Twilio carrying a message SID.
 *
 * Without `RESEND_API_KEY` the send is skipped (and logged). In local dev,
 * `DEV_MAIL_URL` sends everything to a Mailpit catcher instead (never in
 * production), so an invite can be opened and accepted without mailing anyone. Until a domain is verified in Resend, `INVITE_FROM_EMAIL` must stay on
 * the shared `onboarding@resend.dev`, which only delivers to the account owner.
 */

import { insertDelivery } from "./deliveryInsert.js";
import { devMailUrl, env, hasResend, hasTwilio, resendBase, twilioBase } from "../env.js";
import { withOptOutNotice } from "./parentCopy.js";
import { isResultsNotApplied } from "./resultsAvailability.js";
import { serviceClient } from "./supabase.js";

type Logger = {
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

const RESEND_ENDPOINT = `${resendBase}/emails`;
/**
 * How long one send may take. Without it a stalled connection held the request
 * (or a whole cron run, with every message queued behind it) until a restart.
 */
const EMAIL_TIMEOUT_MS = 15_000;

const isTimeout = (err: unknown): boolean => {
  const name = typeof err === "object" && err !== null && "name" in err ? String((err as { name: unknown }).name) : "";
  return name === "TimeoutError" || name === "AbortError";
};

export type OutboundResult = {
  /** Provider message id, when the provider accepted it. */
  id: string | null;
  sent: boolean;
  /** The `message_deliveries` row, so a caller can reference the attempt. */
  deliveryId: string | null;
  error: string | null;
};

type DeliveryColumns = {
  student_id?: string | null;
  deliverable_id?: string | null;
  blast_id?: string | null;
  parent_alert_id?: string | null;
  family_report_id?: string | null;
  recipient_kind?: "guardian" | "student" | "counselor";
  recipient_id?: string | null;
  /** The invitation an invite email belongs to, so its counselor can read the status. */
  invitation_id?: string | null;
  /** The meeting a calendar invite belongs to (lib/meetingInvites.ts). */
  meeting_id?: string | null;
};

export type EmailAttachment = {
  filename: string;
  /** Base64. */
  content: string;
  contentType: string;
};

type SendEmailArgs = DeliveryColumns & {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Short identifier for the message shape: 'invite', 'task-assigned', 'blast'. */
  template: string;
  /**
   * What message_deliveries keeps as the body, when it must differ from what
   * was sent: an email whose text carries a one-time link records this instead.
   */
  recordText?: string;
  /**
   * Resend's Idempotency-Key: a retry with the same key within 24 hours is
   * answered from the first send instead of mailing again.
   */
  idempotencyKey?: string;
  /** Files sent with the email (a calendar invite's .ics). Never recorded in message_deliveries. */
  attachments?: EmailAttachment[];
  /** Where a reply goes when it isn't the From address (a valid address, server-chosen). */
  replyTo?: string;
  /** Copied on the same message (an invoice's Cc, at most 5, each already validated). Never used for a blast. */
  cc?: string[];
  /**
   * The sender's name, shown as "Name via Meridies <address>". The address is
   * still ours (the verified one); only the display name changes, so a parent
   * sees who wrote to them.
   */
  fromName?: string | null;
  /**
   * On a 429 from Resend, wait out Retry-After (1 to 10 seconds) and try
   * once more before recording the send as failed. For sends whose loss
   * leaves something wrong, like a calendar update that never arrives.
   */
  retryOn429?: boolean;
  /** Extra message headers (e.g. List-Unsubscribe on a recurring email). */
  headers?: Record<string, string>;
  /**
   * The configured sender ("Name <address>") when it isn't INVITE_FROM_EMAIL: a message with its own identity, such
   * as the parent notice (RESEND_PARENTS_FROM). Server config only, never a client value.
   */
  from?: string;
  /** Resend tags, so the provider's own logs can be filtered by kind (ASCII letters, digits, _ and - only). */
  tags?: { name: string; value: string }[];
  logger?: Logger;
};

/** Resend refuses a tag outside [A-Za-z0-9_-] (256 characters at most); a bad one is dropped, never the email. */
export function cleanTags(tags: { name: string; value: string }[] | undefined): { name: string; value: string }[] | undefined {
  const ok = (v: string) => /^[A-Za-z0-9_-]{1,256}$/.test(v);
  const kept = (tags ?? []).filter((t) => ok(t.name) && ok(t.value));
  return kept.length ? kept : undefined;
}

/**
 * Write the audit row. Never fatal: a logging failure must not fail the send it
 * describes, and a send failure must still leave a row saying so.
 */
async function recordDelivery(
  row: Record<string, unknown>,
  logger?: Logger
): Promise<string | null> {
  const svc = serviceClient();
  if (!svc) {
    logger?.warn({}, "SUPABASE_SERVICE_ROLE_KEY unset — outbound message not logged.");
    return null;
  }
  const { data, error } = await insertDelivery(
    async (r) => await svc.from("message_deliveries").insert(r).select("id").maybeSingle(),
    row
  );
  if (error) logger?.warn({ err: error.message }, "message_deliveries log insert failed");
  return (data?.id as string | undefined) ?? null;
}

/**
 * The From header with the sender's name on it. Only the display name is
 * taken from the caller, cleaned of anything that could end the name early or
 * start another header; the address always stays the configured one.
 */
export function fromHeader(configured: string, name?: string | null): string {
  const m = /^(.*?)\s*<([^>]+)>$/.exec(configured);
  const address = m ? (m[2] as string) : configured;
  const clean = (name ?? "").replace(/[<>"\r\n,;:@]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return clean ? `${clean} via Meridies <${address}>` : configured;
}

/** Mailpit's send API (local development only, see `DEV_MAIL_URL`). */
async function sendToDevMail(
  base: string,
  m: { to: string; cc?: string[]; subject: string; html: string; text: string; attachments?: EmailAttachment[]; replyTo?: string; headers?: Record<string, string>; fromName?: string | null; from?: string }
): Promise<{ providerId: string | null; sent: boolean; errorText: string | null }> {
  const configured = m.from ?? env.INVITE_FROM_EMAIL;
  const from = /^(.*?)\s*<([^>]+)>$/.exec(fromHeader(configured, m.fromName));
  try {
    const res = await fetch(new URL("/api/v1/send", base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        From: from ? { Name: from[1], Email: from[2] } : { Email: configured },
        To: [{ Email: m.to }],
        ...(m.cc?.length ? { Cc: m.cc.slice(0, 5).map((Email) => ({ Email })) } : {}),
        Subject: m.subject,
        HTML: m.html,
        Text: m.text,
        ...(m.replyTo ? { ReplyTo: [{ Email: m.replyTo }] } : {}),
        ...(m.headers ? { Headers: m.headers } : {}),
        ...(m.attachments?.length
          ? { Attachments: m.attachments.map((a) => ({ Content: a.content, Filename: a.filename, ContentType: a.contentType })) }
          : {}),
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
    const payload = (await res.json().catch(() => ({}))) as { ID?: string };
    if (res.ok && payload.ID) return { providerId: `dev-mail:${payload.ID}`, sent: true, errorText: null };
    return { providerId: null, sent: false, errorText: `Dev mail returned ${res.status}` };
  } catch (err) {
    return { providerId: null, sent: false, errorText: err instanceof Error ? err.message : String(err) };
  }
}

/** Seconds to wait before retrying a 429: the provider's Retry-After, kept between 1 and 10. */
export function retryAfterMs(header: string | null): number {
  const n = header == null ? Number.NaN : Number(header);
  const seconds = Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 1;
  return Math.round(seconds * 1000);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The one place an email actually leaves this process. */
export async function sendEmail(args: SendEmailArgs): Promise<OutboundResult> {
  const { to, subject, html, text, template, logger } = args;
  const attachments = args.attachments?.length ? args.attachments : undefined;

  let providerId: string | null = null;
  let sent = false;
  let errorText: string | null = null;

  if (devMailUrl) {
    ({ providerId, sent, errorText } = await sendToDevMail(devMailUrl, {
      to,
      subject,
      html,
      text,
      attachments,
      replyTo: args.replyTo,
      cc: args.cc,
      headers: args.headers,
      fromName: args.fromName,
      from: args.from,
    }));
    if (!sent) logger?.error({ template, err: errorText }, "dev mail send failed");
  } else if (!hasResend) {
    errorText = "RESEND_API_KEY unset";
    logger?.warn({ template }, "RESEND_API_KEY unset — email skipped (logged only).");
  } else {
    try {
      const body = JSON.stringify({
        from: fromHeader(args.from ?? env.INVITE_FROM_EMAIL, args.fromName),
        to: [to],
        ...(args.cc?.length ? { cc: args.cc.slice(0, 5) } : {}),
        subject,
        html,
        text,
        ...(args.replyTo ? { reply_to: args.replyTo } : {}),
        ...(args.headers ? { headers: args.headers } : {}),
        ...(cleanTags(args.tags) ? { tags: cleanTags(args.tags) } : {}),
        ...(attachments
          ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, content_type: a.contentType })) }
          : {}),
      });
      const post = () =>
        fetch(RESEND_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
            ...(args.idempotencyKey ? { "Idempotency-Key": args.idempotencyKey.slice(0, 256) } : {}),
          },
          body,
          // A new deadline for each attempt (the 429 retry is a second call).
          signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
        });
      let res = await post();
      if (res.status === 429 && args.retryOn429) {
        await res.body?.cancel().catch(() => undefined);
        await pause(retryAfterMs(res.headers.get("retry-after")));
        res = await post();
      }
      const payload = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (res.ok && payload.id) {
        providerId = payload.id;
        sent = true;
      } else {
        errorText = payload.message ?? `Resend returned ${res.status}`;
        logger?.error({ status: res.status, template, err: errorText }, "email send failed");
      }
    } catch (err) {
      // A timeout is a failed send like any network error: recorded below, never thrown.
      errorText = isTimeout(err) ? "Email provider timed out" : err instanceof Error ? err.message : String(err);
      logger?.error({ template, err: errorText }, "email send threw");
    }
  }

  const deliveryId = await recordDelivery(
    {
      student_id: args.student_id ?? null,
      deliverable_id: args.deliverable_id ?? null,
      blast_id: args.blast_id ?? null,
      parent_alert_id: args.parent_alert_id ?? null,
      family_report_id: args.family_report_id ?? null,
      ...(args.invitation_id ? { invitation_id: args.invitation_id } : {}),
      ...(args.meeting_id ? { meeting_id: args.meeting_id } : {}),
      recipient_kind: args.recipient_kind ?? "student",
      recipient_id: args.recipient_id ?? null,
      to_email: to,
      channel: "email",
      provider: "resend",
      provider_message_id: providerId,
      template,
      subject,
      body: (args.recordText ?? text).slice(0, 8000),
      status: sent ? "sent" : "failed",
      error: errorText,
      sent_at: sent ? new Date().toISOString() : null,
    },
    logger
  );

  return { id: providerId, sent, deliveryId, error: errorText };
}

// ---- SMS (Twilio REST) -----------------------------------------------------

const TWILIO_TIMEOUT_MS = 10_000;
const SMS_MAX_CHARS = 1600;

export type SmsStatus = "queued" | "sent" | "failed";

export type SmsResult = OutboundResult & {
  /**
   * The truth about this text, and the only thing a caller may report:
   * `sent` means Twilio answered 2xx with a message SID; `queued` means no
   * provider is configured and the row waits; `failed` carries `error`.
   */
  status: SmsStatus;
};

/**
 * Normalise a phone number to E.164, or null when it isn't one.
 *
 * Formatting characters (spaces, dashes, dots, parentheses) are stripped. A
 * bare 10-digit number, or 11 digits with a leading 1, is read as a North
 * American number only when its area code and exchange are valid NANP (first
 * digit 2-9) — the product is sold to US counselors and that is how a parent's
 * number is typed. Anything else must already carry its `+country` prefix;
 * we never guess a country.
 */
export function toE164(raw: string): string | null {
  const stripped = raw.trim().replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(stripped)) return stripped;
  const nanp = /^1?([2-9]\d{2}[2-9]\d{6})$/.exec(stripped);
  if (nanp) return `+1${nanp[1]}`;
  return null;
}

type TwilioReply = { sid?: string; code?: number; message?: string };

/**
 * One POST to Twilio. Returns the message SID only on a 2xx that carries one;
 * every other outcome is an error string that is safe to store and show (no
 * credentials, no raw exception text from the network stack).
 */
async function postToTwilio(
  to: string,
  body: string,
  /** The consultant's own number; the account's shared sender when absent. */
  from?: string | null
): Promise<{ sid: string; error: null } | { sid: null; error: string }> {
  const sid = env.TWILIO_ACCOUNT_SID as string;
  const token = env.TWILIO_AUTH_TOKEN as string;
  const form = new URLSearchParams({ To: to, Body: body });
  if (from) form.set("From", from);
  else if (env.TWILIO_MESSAGING_SERVICE_SID) form.set("MessagingServiceSid", env.TWILIO_MESSAGING_SERVICE_SID);
  else form.set("From", env.TWILIO_FROM_NUMBER as string);
  // Delivered / undelivered come back to routes/webhooks.ts.
  if (env.PUBLIC_API_URL) form.set("StatusCallback", `${env.PUBLIC_API_URL.replace(/\/+$/, "")}/webhooks/twilio/status`);

  let res: Response;
  try {
    res = await fetch(
      `${twilioBase}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
      }
    );
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { sid: null, error: timedOut ? "SMS provider timed out" : "SMS provider unreachable" };
  }

  const payload = (await res.json().catch(() => ({}))) as TwilioReply;
  if (res.ok && typeof payload.sid === "string" && payload.sid) {
    return { sid: payload.sid, error: null };
  }
  if (res.status === 401 || res.status === 403) {
    return { sid: null, error: "SMS provider rejected the configured credentials" };
  }
  const detail = typeof payload.message === "string" ? payload.message : `HTTP ${res.status}`;
  const code = typeof payload.code === "number" ? ` ${payload.code}` : "";
  return { sid: null, error: `SMS provider error${code}: ${detail}`.slice(0, 300) };
}

type SenderState = { from: string | null; refusal: string | null; firstText: boolean };

/**
 * What a consultant's text to this number needs to know first: their own number
 * (if they have one), whether the recipient told them to stop, and whether this
 * is the first text this number has had. Fails closed on the opt-out read; a
 * database without the messaging tables just sends as before.
 */
async function senderState(counselorId: string, to: string, logger?: Logger): Promise<SenderState> {
  const none: SenderState = { from: null, refusal: null, firstText: false };
  const svc = serviceClient();
  if (!svc) return none;

  const out = await svc.from("sms_opt_outs").select("phone_e164").eq("counselor_id", counselorId).eq("phone_e164", to).maybeSingle();
  if (out.error) {
    if (isResultsNotApplied(out.error)) return none;
    logger?.warn({ code: out.error.code }, "sms: could not check the opt-out list; not sending");
    return { ...none, refusal: "Couldn't check whether this number opted out, so nothing was sent" };
  }
  if (out.data) return { ...none, refusal: "This number replied STOP to you, so Meridies won't text it again unless they reply START" };

  const num = await svc.from("consultant_phone_numbers").select("phone_e164").eq("counselor_id", counselorId).eq("status", "active").maybeSingle();
  const from = num.error ? null : ((num.data as { phone_e164?: string } | null)?.phone_e164 ?? null);

  const prior = await svc.from("message_deliveries").select("id").eq("channel", "sms").eq("to_phone", to).in("status", ["queued", "sent", "delivered"]).limit(1);
  return { from, refusal: null, firstText: !prior.error && (prior.data?.length ?? 0) === 0 };
}

/**
 * Send an SMS through Twilio, and record the attempt in `message_deliveries`.
 *
 * - No provider configured: the row is written `queued` and left for a later
 *   worker. `status: 'queued'`, `sent: false` — never reported as a send.
 * - Invalid number: the row is written `failed`; nothing is sent.
 * - Otherwise the row is written `queued` first (the intent survives a crash
 *   mid-request), then updated to `sent` with Twilio's SID on a 2xx, or to
 *   `failed` with a safe error.
 *
 * Best-effort like `sendEmail`: never throws for a delivery failure.
 */
export async function sendSms(
  args: DeliveryColumns & {
    to: string;
    body: string;
    template: string;
    /**
     * Whose text this is. With it, the text goes from that consultant's own
     * number when they have one, is refused to a number that answered STOP to
     * them, and the first text to a number carries the opt-out line. Without it
     * (a system text with no consultant) it goes from the shared sender.
     */
    counselorId?: string | null;
    logger?: Logger;
  }
): Promise<SmsResult> {
  const { logger, template } = args;
  const to = toE164(args.to);
  const state = to && args.counselorId ? await senderState(args.counselorId, to, logger) : null;
  const body = withOptOutNotice(args.body.slice(0, SMS_MAX_CHARS), state?.firstText === true);

  const base = {
    student_id: args.student_id ?? null,
    deliverable_id: args.deliverable_id ?? null,
    blast_id: args.blast_id ?? null,
    parent_alert_id: args.parent_alert_id ?? null,
    family_report_id: args.family_report_id ?? null,
    recipient_kind: args.recipient_kind ?? "student",
    recipient_id: args.recipient_id ?? null,
    to_phone: to ?? args.to.slice(0, 40),
    channel: "sms",
    template,
    body,
  };

  if (!to) {
    const error = "Phone number on file is not a valid number (use +country format, e.g. +15551234567)";
    const deliveryId = await recordDelivery(
      { ...base, provider: hasTwilio ? "twilio" : null, status: "failed", error },
      logger
    );
    return { id: null, sent: false, deliveryId, error, status: "failed" };
  }

  if (state?.refusal) {
    const deliveryId = await recordDelivery({ ...base, provider: hasTwilio ? "twilio" : null, status: "failed", error: state.refusal }, logger);
    return { id: null, sent: false, deliveryId, error: state.refusal, status: "failed" };
  }

  // A consultant's own number needs only the account (SID and token); the
  // shared sender needs a number or a Messaging Service on top.
  const canSend = Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) && (Boolean(state?.from) || hasTwilio);
  if (!canSend) {
    const deliveryId = await recordDelivery({ ...base, provider: null, status: "queued" }, logger);
    return { id: null, sent: false, deliveryId, error: null, status: "queued" };
  }

  const deliveryId = await recordDelivery({ ...base, provider: "twilio", status: "queued" }, logger);
  const result = await postToTwilio(to, body, state?.from);

  const update = result.sid
    ? { status: "sent", provider_message_id: result.sid, sent_at: new Date().toISOString(), error: null }
    : { status: "failed", error: result.error };
  if (!result.sid) logger?.error({ template, err: result.error }, "sms send failed");

  if (deliveryId) {
    const svc = serviceClient();
    const { error } = svc
      ? await svc.from("message_deliveries").update(update).eq("id", deliveryId)
      : { error: null };
    if (error) logger?.warn({ err: error.message }, "message_deliveries sms status update failed");
  }

  return result.sid
    ? { id: result.sid, sent: true, deliveryId, error: null, status: "sent" }
    : { id: null, sent: false, deliveryId, error: result.error, status: "failed" };
}

// ---- Templates -------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

type BrandedEmail = {
  heading: string;
  /** Paragraphs. Already plain text; escaped here. */
  paragraphs: string[];
  bullets?: string[];
  cta?: { label: string; url: string };
  footnote?: string;
  /** A link under the footnote (an unsubscribe link). */
  footnoteLink?: { label: string; url: string };
};

/**
 * Brand tokens mirror the app's design system (green-forward). Inlined because
 * email clients strip <style>. Kept intentionally simple and robust.
 */
export function brandedEmail(t: BrandedEmail): string {
  const paragraphs = t.paragraphs
    .filter(Boolean)
    .map(
      (p) =>
        // dir="auto": each paragraph reads in its own direction, so an Arabic, Urdu or Persian translation sits right-to-left
        // above its English. pre-line keeps a message's single line breaks ("• item" lists, sign-offs).
        `<p dir="auto" style="margin:16px 0 0;font-size:15px;line-height:1.6;color:#334b3f;white-space:pre-line;">${escapeHtml(
          p
        )}</p>`
    )
    .join("");

  const bullets = t.bullets?.length
    ? `<ul style="margin:16px 0 0;padding-left:20px;font-size:15px;line-height:1.6;color:#334b3f;">${t.bullets
        .map((b) => `<li dir="auto" style="margin:6px 0;">${escapeHtml(b)}</li>`)
        .join("")}</ul>`
    : "";

  const cta = t.cta
    ? `<tr><td style="padding:28px 32px 8px;">
            <a href="${escapeAttr(
              t.cta.url
            )}" style="display:inline-block;background:#176b45;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:13px 22px;border-radius:9999px;">${escapeHtml(
        t.cta.label
      )}</a>
          </td></tr>`
    : "";

  const footnoteLink = t.footnoteLink
    ? `<p style="margin:8px 0 0;font-size:13px;line-height:1.6;"><a href="${escapeAttr(
        t.footnoteLink.url
      )}" style="color:#64736a;">${escapeHtml(t.footnoteLink.label)}</a></p>`
    : "";
  const footnote = t.footnote || footnoteLink
    ? `<tr><td style="padding:16px 32px 32px;">
            <p style="margin:0;font-size:13px;line-height:1.6;color:#64736a;">${escapeHtml(
              t.footnote ?? ""
            )}</p>${footnoteLink}
          </td></tr>`
    : `<tr><td style="padding:16px 32px 32px;"></td></tr>`;

  return `<!doctype html>
<html>
  <body style="margin:0;background:#fbfdf9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#10291f;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbfdf9;padding:32px 16px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #dce8df;border-radius:16px;overflow:hidden;">
          <tr><td style="padding:32px 32px 8px;">
            <div style="font-size:14px;font-weight:600;letter-spacing:0.02em;color:#176b45;text-transform:uppercase;">Meridies</div>
          </td></tr>
          <tr><td style="padding:8px 32px 0;">
            <h1 dir="auto" style="margin:0;font-size:22px;line-height:1.25;color:#10291f;">${escapeHtml(
              t.heading
            )}</h1>
            ${paragraphs}
            ${bullets}
          </td></tr>
          ${cta}
          ${footnote}
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

/** Plain-text twin of `brandedEmail`, for clients that refuse HTML. */
export function brandedText(t: BrandedEmail): string {
  return [
    t.heading,
    "",
    ...t.paragraphs,
    ...(t.bullets?.length ? ["", ...t.bullets.map((b) => `- ${b}`)] : []),
    ...(t.cta ? ["", t.cta.label + ":", t.cta.url] : []),
    ...(t.footnote ? ["", t.footnote] : []),
    ...(t.footnoteLink ? ["", `${t.footnoteLink.label}: ${t.footnoteLink.url}`] : []),
  ].join("\n");
}

// ---- Invitations -----------------------------------------------------------

type SendInviteArgs = {
  to: string;
  counselorName: string | null;
  acceptUrl: string;
  /** Null while the invited student has no account yet. */
  studentId?: string | null;
  /** The invitation row, logged on the delivery so its counselor can read the status. */
  invitationId?: string | null;
  logger?: Logger;
  /** v10 sync (overview): the counselor's personal note, e.g. what to send. */
  note?: string | null;
  /** v10 sync (overview): a referred family is invited, not a student. */
  audience?: "student" | "family";
  /** Passed to Resend (see SendEmailArgs.idempotencyKey). */
  idempotencyKey?: string;
};

export async function sendInviteEmail(
  args: SendInviteArgs
): Promise<{ id: string | null; sent: boolean }> {
  const { to, counselorName, acceptUrl, studentId = null, invitationId = null, logger, note = null, audience = "student" } = args;
  const who = counselorName ?? "Your consultant";

  const template: BrandedEmail = {
    heading: "You've been invited",
    paragraphs: [
      audience === "family"
        ? `${who} has invited your family to Meridies. Share this link with your student: it is where they and their consultant track college applications, deadlines, and their profile together in one place.`
        : `${who} has invited you to join Meridies — where you and your consultant track your college applications, deadlines, and profile together in one place.`,
      ...(note?.trim() ? [note.trim()] : []),
    ],
    cta: { label: "Accept invitation", url: acceptUrl },
    footnote:
      "This link expires in 14 days. If you weren't expecting this, you can safely ignore this email.",
  };

  const result = await sendEmail({
    to,
    subject: counselorName
      ? `${counselorName} invited you to Meridies`
      : "You're invited to Meridies",
    html: brandedEmail(template),
    text: brandedText(template),
    template: "invite",
    student_id: studentId,
    invitation_id: invitationId,
    recipient_kind: "student",
    idempotencyKey: args.idempotencyKey,
    logger,
  });

  return { id: result.id, sent: result.sent };
}

// ---- Task assignment -------------------------------------------------------

export type TaskNotification = {
  studentName: string | null;
  counselorName: string | null;
  title: string;
  instructions: string | null;
  stages: { name: string; dueDate: string | null }[];
  documentNames: string[];
  dueDate: string | null;
  url: string;
};

export function taskAssignmentEmail(t: TaskNotification): BrandedEmail {
  const who = t.counselorName ?? "Your consultant";
  const stageLines = t.stages.map((s) =>
    s.dueDate ? `${s.name} — due ${s.dueDate}` : `${s.name} — no date set`
  );

  return {
    heading: `New task: ${t.title}`,
    paragraphs: [
      `${who} assigned you a task on Meridies.`,
      ...(t.instructions ? [t.instructions] : []),
      ...(t.documentNames.length
        ? [`Documents to work from: ${t.documentNames.join(", ")}`]
        : []),
    ],
    bullets: stageLines.length
      ? stageLines
      : t.dueDate
        ? [`Due ${t.dueDate}`]
        : undefined,
    cta: { label: "Open the task", url: t.url },
    footnote: "You're receiving this because your consultant assigned you work in Meridies.",
  };
}

/** SMS twin: one short message, no markup, well inside a single segment budget. */
export function taskAssignmentSms(t: TaskNotification): string {
  const first = t.stages[0];
  const when = first?.dueDate ?? t.dueDate;
  return [
    `Meridies: ${t.counselorName ?? "Your consultant"} assigned you "${t.title}"`,
    when ? ` (first due ${when})` : "",
    `. ${t.url}`,
  ].join("");
}
