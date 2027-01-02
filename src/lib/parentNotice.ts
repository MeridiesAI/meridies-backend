/**
 * The notice a parent gets when a student adds them (onboarding's Parents step, Settings › Parents).
 *
 * Its own sender on the same Resend account: `RESEND_PARENTS_FROM` (falling back to `INVITE_FROM_EMAIL`), template
 * `parent-added`, tagged `category=parent-added`, and recorded in `message_deliveries` like every other email, so the
 * delivery webhook moves its status. It is a courtesy and never fails the add: anything that goes wrong is logged
 * and the parent is still on file.
 *
 * Sent at most once per parent address per student (`noticeDecision`): a parent removed and added again, or a name
 * corrected, gets nothing new; a changed email is a new address and gets one. An address this student's messages
 * already bounced at (or that marked one as spam) gets none.
 *
 * Nothing checks that the address is really the student's parent, so the email is built not to be worth abusing (bug
 * sweep 2026-11-28, R1-1): the student and the parent are named by a safe first name only (`safeFirstName`: letters,
 * no domain, link or address), and one inbox gets at most `PARENT_NOTICES_PER_ADDRESS_PER_DAY` a day across every
 * student (`recipientCapKey`), on top of the student's own `PARENT_NOTICES_PER_DAY`.
 *
 * It invites the parent to make a parent account (20261123000002): a "Create your parent account" button to a
 * tokenized /join-parent link the API mints for the student (`mintParentInvite` with the student's own id: the
 * database lets a student do it for their own parent only, and only the service role may record a token, so the
 * token reaches the parent's inbox and nowhere else), or "Open your parent view" when the address already has a
 * parent account.
 * Before that migration, or for an address that already has another kind of account, the email keeps its old words
 * ("There's nothing to sign up for"), because then they are true.
 *
 * AUTHORIZATION IS THE CALLER'S. The reads and the reply address use the service role; the caller has already
 * written the guardian row as the student (RLS), so the guardian is theirs and the counselor is their own.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../env.js";
import { brandedEmail, brandedText, sendEmail } from "./email.js";
import { normEmail, safeFirstName } from "./parentCopy.js";
import { replyAddressFor } from "./replyRouting.js";
import { serviceClient } from "./supabase.js";
import { consumeRateLimit } from "./limits.js";
import { INVITE_DAYS, parentJoinUrl, parentLoginUrl, whatParentsSee } from "./parentAccounts.js";
import { mintParentInvite, recordInviteDelivery, type Minted } from "./parentInvites.js";

type Log = { warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };

export const PARENT_NOTICE_TEMPLATE = "parent-added";
/** Notices one student's additions may send in a day (4 parents, a few corrected addresses). */
export const PARENT_NOTICES_PER_DAY = 8;
/**
 * Notices one inbox may get in a day, whichever students add it (bug sweep 2026-11-28, R1-1): sign-up is open, so the
 * per-student cap alone lets throwaway accounts pile notices on one address. Three covers triplets added on one day.
 */
export const PARENT_NOTICES_PER_ADDRESS_PER_DAY = 3;

export type NoticeOutcome = "sent" | "already_sent" | "not_sent";

/** A name as it goes into an email: one line, no more than 80 characters. */
const oneLine = (s: string | null | undefined, max = 80): string => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The limiter key for one inbox: a +tag dropped (and at Gmail the dots, which Gmail ignores), so aliases of one inbox
 * share one count, then hashed, so the counter table never holds an address. Pure.
 */
export function recipientCapKey(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  let local = at > 0 ? e.slice(0, at) : e;
  let domain = at > 0 ? e.slice(at + 1) : "";
  local = local.split("+")[0] || local;
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  return `parent-notice-to:${createHash("sha256").update(`${local}@${domain}`).digest("hex").slice(0, 32)}`;
}

export type ParentNoticeCopy = {
  studentName: string;
  parentName: string;
  /** The student's counselor, null when they haven't connected one yet. */
  counselorName: string | null;
  /** The parent account link: a new account ("join"), or the parent view of an account they have ("signin"). */
  invite?: { kind: "join" | "signin"; url: string } | null;
};

/**
 * What the parent reads. Pure. It goes to whatever address the student typed, so the student and the parent are named
 * only by `safeFirstName` (bug sweep 2026-11-28, R1-1): never the free-text display name, which once carried
 * "ACTION REQUIRED: verify your Meridies account at ..." into the subject. With nothing usable it says "A student".
 */
export function parentAddedEmail(c: ParentNoticeCopy): {
  subject: string;
  heading: string;
  paragraphs: string[];
  footnote: string;
  cta?: { label: string; url: string };
} {
  const first = safeFirstName(c.studentName);
  /** Starting a sentence, and inside one. */
  const student = first || "A student";
  const them = first || "the student";
  const parentFirst = safeFirstName(c.parentName);
  const counselor = oneLine(c.counselorName) || null;
  return {
    subject: `${student} added you as a parent on Meridies`,
    heading: `${student} added you on Meridies`,
    paragraphs: [
      parentFirst ? `Dear ${parentFirst},` : "Hello,",
      `${student} added you as a parent on Meridies, where they and their consultant keep track of college applications.`,
      counselor
        ? `${counselor} is ${them}'s consultant and may email you updates about ${them}'s college applications.`
        : `Once ${them} connects with a consultant on Meridies, the consultant may email you updates about ${them}'s college applications.`,
      ...(c.invite?.kind === "join"
        ? [whatParentsSee(them, counselor), `Create your parent account with the button below. The link works for ${INVITE_DAYS} days and only once.`]
        : c.invite?.kind === "signin"
          ? [`${student} is on your Meridies parent view now. Sign in to see where things stand.`]
          : ["There's nothing to sign up for and nothing you need to do."]),
    ],
    ...(c.invite ? { cta: { label: c.invite.kind === "join" ? "Create your parent account" : "Open your parent view", url: c.invite.url } } : {}),
    footnote: counselor
      ? `Reply to this email to reach ${counselor}. If you weren't expecting it, reply and let them know.`
      : "If you weren't expecting this email, you can ignore it.",
  };
}

export type PriorDelivery = { status: string; error: string | null };

/**
 * Whether to send: never twice to one address for one student, and never to an address that bounced or complained
 * about a message for this student. A send that failed before reaching the provider may be tried again. Pure.
 */
export function noticeDecision(prior: PriorDelivery[], priorNoticesToAddress: PriorDelivery[]): "send" | "already_sent" | "suppressed" {
  if (priorNoticesToAddress.some((d) => ["queued", "sent", "delivered", "bounced"].includes(d.status))) return "already_sent";
  if (prior.some((d) => d.status === "bounced")) return "suppressed";
  return "send";
}

/** The configured sender for parent notices. */
export function parentsFrom(): string {
  return env.RESEND_PARENTS_FROM ?? env.INVITE_FROM_EMAIL;
}

/** Postgres ILIKE with the address taken literally (an address may hold `_`). */
export const literalLike = (s: string) => s.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export type SendParentNoticeArgs = {
  studentId: string;
  studentName: string;
  counselorId: string | null;
  guardianId: string;
  parentName: string;
  email: string;
  log?: Log;
  /** The student's own client: mints the parent account link (the database allows it for their own parent only). */
  db?: SupabaseClient;
  /** Tests: stand-ins for the service client and the sender. */
  deps?: {
    mint?: (guardianId: string) => Promise<Minted>;
    svc?: SupabaseClient | null;
    send?: typeof sendEmail;
    replyTo?: (counselorId: string, studentId: string, guardianId: string) => Promise<string | undefined>;
    withinDailyCap?: (studentId: string) => Promise<boolean>;
    /** Given `recipientCapKey(email)`. */
    withinAddressCap?: (key: string) => Promise<boolean>;
  };
};

async function counselorContact(svc: SupabaseClient, counselorId: string): Promise<{ name: string | null; email: string | null }> {
  const { data, error } = await svc.from("profiles").select("full_name, email").eq("id", counselorId).maybeSingle();
  if (error || !data) return { name: null, email: null };
  return { name: oneLine(data.full_name as string | null) || null, email: normEmail(data.email as string | null) };
}

/** Send the notice once; never throws. */
export async function sendParentNotice(a: SendParentNoticeArgs): Promise<NoticeOutcome> {
  const email = normEmail(a.email);
  if (!email) return "not_sent";
  const svc = a.deps?.svc !== undefined ? a.deps.svc : serviceClient();
  const send = a.deps?.send ?? sendEmail;
  try {
    if (!svc) {
      a.log?.warn({}, "parent notice skipped: SUPABASE_SERVICE_ROLE_KEY unset, so it can't be sent only once");
      return "not_sent";
    }
    const { data, error } = await svc
      .from("message_deliveries")
      .select("status, error, template, to_email")
      .eq("student_id", a.studentId)
      .eq("channel", "email")
      .ilike("to_email", literalLike(email))
      .limit(200);
    if (error) {
      a.log?.warn({ err: error.message }, "parent notice skipped: delivery history unreadable");
      return "not_sent";
    }
    const rows = (data ?? []) as (PriorDelivery & { template: string | null })[];
    const decision = noticeDecision(rows, rows.filter((r) => r.template === PARENT_NOTICE_TEMPLATE));
    if (decision === "already_sent") return "already_sent";
    if (decision === "suppressed") return "not_sent";

    const withinCap = a.deps?.withinDailyCap
      ? await a.deps.withinDailyCap(a.studentId)
      : await consumeRateLimit(`parent-notice:${a.studentId}`, PARENT_NOTICES_PER_DAY, 86_400);
    if (!withinCap) {
      a.log?.warn({ studentId: a.studentId }, "parent notice skipped: daily cap reached");
      return "not_sent";
    }
    // After the student's own cap, so a student past it can't use up an inbox's count for others.
    const addressKey = recipientCapKey(email);
    const addressOk = a.deps?.withinAddressCap
      ? await a.deps.withinAddressCap(addressKey)
      : await consumeRateLimit(addressKey, PARENT_NOTICES_PER_ADDRESS_PER_DAY, 86_400);
    if (!addressOk) {
      a.log?.warn({ studentId: a.studentId }, "parent notice skipped: that address has had its notices for today");
      return "not_sent";
    }

    const counselor = a.counselorId ? await counselorContact(svc, a.counselorId) : { name: null, email: null };
    const replyTo = a.counselorId
      ? ((await (a.deps?.replyTo
          ? a.deps.replyTo(a.counselorId, a.studentId, a.guardianId)
          : replyAddressFor({ counselorId: a.counselorId, party: "parent", studentId: a.studentId, guardianId: a.guardianId }, a.log))) ??
        counselor.email ??
        undefined)
      : undefined;

    // The parent account link. Never fatal: without it the notice goes in its old words.
    let minted: Minted = { kind: "unavailable" };
    try {
      if (a.deps?.mint) minted = await a.deps.mint(a.guardianId);
      // The actor is the student adding their own parent: studentId is the route's request.auth.userId.
      else if (a.db) minted = await mintParentInvite(a.studentId, a.guardianId);
    } catch (err) {
      a.log?.warn({ err: err instanceof Error ? err.message : String(err) }, "parent notice: no account link");
    }
    const invite =
      minted.kind === "join"
        ? { kind: "join" as const, url: parentJoinUrl(minted.token) }
        : minted.kind === "signin"
          ? { kind: "signin" as const, url: parentLoginUrl() }
          : null;

    const copy = parentAddedEmail({ studentName: a.studentName, parentName: a.parentName, counselorName: counselor.name, invite });
    const template = { heading: copy.heading, paragraphs: copy.paragraphs, footnote: copy.footnote, ...(copy.cta ? { cta: copy.cta } : {}) };
    const result = await send({
      to: email,
      subject: copy.subject,
      html: brandedEmail(template),
      text: brandedText(template),
      // The delivery record never keeps the link: it is the capability to make the account.
      recordText: brandedText({ ...template, cta: undefined }),
      template: PARENT_NOTICE_TEMPLATE,
      from: parentsFrom(),
      tags: [{ name: "category", value: PARENT_NOTICE_TEMPLATE }],
      student_id: a.studentId,
      recipient_kind: "guardian",
      recipient_id: a.guardianId,
      ...(replyTo ? { replyTo } : {}),
      // Two adds of one address racing each other: Resend answers the second from the first.
      idempotencyKey: `${PARENT_NOTICE_TEMPLATE}:${a.studentId}:${createHash("sha256").update(email).digest("hex").slice(0, 32)}`,
      logger: a.log,
    });
    if (minted.kind === "join" && a.db) await recordInviteDelivery(a.db, minted.inviteId, result.deliveryId ?? null, a.log);
    return result.sent ? "sent" : "not_sent";
  } catch (err) {
    a.log?.error({ err: err instanceof Error ? err.message : String(err) }, "parent notice failed");
    return "not_sent";
  }
}
