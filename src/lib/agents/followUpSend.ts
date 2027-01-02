/**
 * A Consultant's click on a Follow-up draft: everything is checked again, now, and only then does one message go out.
 * This is the only file in lib/agents/ that can send; the night's code must never import it.
 *
 * Once, whatever happens:
 *  - `agent_draft_approve` (SQL) takes the draft from waiting to approved and writes its one `student_messages` row in
 *    the same transaction, so a second click, tab or retry finds it approved and gets the same message back;
 *  - the message then goes the way every scheduled Communication message does (`dispatchDueMessages`): claimed with a
 *    conditional update, rechecked, sent with an idempotency key made from its id;
 *  - a crash before the claim leaves it scheduled, and the dispatch cron sends it; a crash after the claim is put back
 *    by `recoverAgentMessages`, which first looks for the email it may have sent.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { inQuietHours, loadSettings, nextSendWindow } from "../accountability.js";
import { HttpError, notFound } from "../errors.js";
import { enforceQuota } from "../limits.js";
import { safeFirstName } from "../parentCopy.js";
import { essayShaped } from "../proseGuard.js";
import { dispatchDueMessages } from "../studentMessages.js";
import { activeStudents, loadFacts, parentsPlan, studentRecipient } from "./followUpFacts.js";
import { dayText, findIssues, standardText, subjectFor, wrapBody, type Issue } from "./followUpRules.js";
import { zoneOf } from "./followUpNight.js";
import { agentIsOn, agentsAllowed, DRAFT_COLUMNS, recipientText, type DraftRecipient, type DraftRow } from "./store.js";

type Row = Record<string, unknown>;
type Log = { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void; error(obj: unknown, msg?: string): void };

const KIND = "follow_up";
/** A claimed message nobody finished is put back after this long; past the last one (Resend keeps a key 24 hours) it is given up. */
const STUCK_MS = 10 * 60_000;
const GIVE_UP_MS = 20 * 3_600_000;

export type Outcome = "sent" | "scheduled" | "already_sent" | "resolved" | "blocked";
export type ApproveResult = { outcome: Outcome; message: string; sendAt?: string; draft?: DraftRow };

export const draftChanged = () => new HttpError(409, "This draft changed since you opened it. Read it again before sending.", "draft_changed");
export const draftClosed = () => new HttpError(409, "This draft is no longer waiting.", "draft_closed");
export const essayRefusal = () => new HttpError(422, "This reads like essay text, and agents don't send that. Shorten it or write it in Communication.", "essay_text");

function failed(what: string, error: { code?: string }): Error {
  return new Error(`${what} (${error.code ?? "unknown"})`);
}

/** The caller's own draft, read with their own login, so the database decides whether it is theirs. */
export async function ownDraft(db: SupabaseClient, me: string, id: string): Promise<DraftRow> {
  const { data, error } = await db.from("agent_drafts").select(DRAFT_COLUMNS).eq("id", id).eq("counselor_id", me).eq("kind", KIND).maybeSingle();
  if (error) throw failed("draft unreadable", error);
  if (!data) throw notFound("That draft isn't here any more");
  return data as unknown as DraftRow;
}

/** Changes a draft that is still waiting and still as read. Null when it isn't. */
export async function changeWaiting(svc: SupabaseClient, d: DraftRow, change: Row): Promise<DraftRow | null> {
  const { data, error } = await svc.from("agent_drafts").update(change).eq("id", d.id).eq("status", "waiting").eq("updated_at", d.updated_at).select(DRAFT_COLUMNS).maybeSingle();
  if (error) throw failed("draft not saved", error);
  return (data as unknown as DraftRow | null) ?? null;
}

export async function approveDraft(
  ctx: { svc: SupabaseClient; db: SupabaseClient; me: string; log: Log; now?: Date },
  id: string,
  updatedAt: string
): Promise<ApproveResult> {
  const { svc, db, me, log } = ctx;
  const now = ctx.now ?? new Date();
  const d = await ownDraft(db, me, id);
  if (d.status === "approved") return alreadySent(svc, d.message_id);
  if (d.status === "resolved") return { outcome: "resolved", message: "This was already taken care of, so nothing was sent." };
  if (d.status !== "waiting") throw draftClosed();
  if (d.updated_at !== updatedAt) throw draftChanged();

  // Still switched on, and still theirs.
  if (!(await agentsAllowed(svc, me)) || !(await agentIsOn(svc, me, KIND))) return blocked("Follow-up is switched off, so nothing was sent.");
  const [student] = await activeStudents(svc, me, [d.student_id]);
  if (!student) return blocked("This student isn't on your active list any more, so nothing was sent.");
  const [facts] = await loadFacts(svc, [student]);
  if (!facts) return blocked("This student isn't on your active list any more, so nothing was sent.");
  const mine = await svc.from("profiles").select("full_name, timezone").eq("id", me).single();
  if (mine.error) throw failed("your profile is unreadable", mine.error);

  // Is each thing in it still true?
  const open = findIssues(facts, now, zoneOf(mine.data.timezone as string | null));
  let allowed = open;
  let to: DraftRecipient[];
  if (d.audience === "parents") {
    const overdue = open.filter((i) => i.kind === "overdue");
    if (!overdue.length) return resolve(svc, d, me);
    const plan = await parentsPlan(svc, me, d.student_id, overdue);
    if (plan.blocked) return blocked(`${plan.blocked}. Nothing was sent.`);
    allowed = plan.issues;
    to = plan.recipients;
  } else {
    const r = studentRecipient(facts);
    if (!r) return blocked("There is no email address on file for this student, so nothing was sent.");
    to = [r];
  }
  const nowIs = new Map(allowed.map((i) => [i.key, i]));
  const left = d.issues.flatMap((i) => nowIs.get(i.key) ?? []);
  if (!left.length) return resolve(svc, d, me);

  const first = safeFirstName(facts.fullName);
  const gone = d.issues.filter((i) => !nowIs.has(i.key));
  const moved = d.issues.filter((i) => {
    const n = nowIs.get(i.key);
    return n && i.kind !== "quiet" && (n.date !== i.date || n.label !== i.label || n.kind !== i.kind);
  });
  if (gone.length || moved.length) {
    // Never send words that stopped being true. An untouched draft is rewritten; an edited one is the Consultant's to fix.
    const edited = Boolean(d.edited_at);
    const stale = [...staleTerms(gone, moved, left), ...((await staleOf(svc, d.id)) ?? [])];
    const next = await changeWaiting(svc, d, {
      issues: left,
      recipients: to,
      ...(edited
        ? { stale_terms: [...new Set(stale)] }
        : { subject: subjectFor(d.audience, left, first).slice(0, 200), body: wrapBody(d.audience, standardText(d.audience, left, first), first, mine.data.full_name as string | null), written_by: "standard" }),
    });
    if (!next) throw draftChanged();
    const what = gone.length ? "Something in this message is already done or no longer due" : "A date or task in this message has changed";
    return blocked(edited ? `${what}. Nothing was sent. Take it out of your text, then send.` : `${what}, so the message was updated. Nothing was sent. Read it again, then send.`, next);
  }
  const text = `${d.subject}\n${d.body}`.toLowerCase();
  const trueNow = new Set(left.flatMap((i) => [i.label, ...(i.date ? [dayText(i.date)] : [])]));
  const stillSaid = ((await staleOf(svc, d.id)) ?? []).filter((t) => !trueNow.has(t) && text.includes(t.toLowerCase()));
  if (stillSaid.length) return blocked(`The text still says "${stillSaid[0]}", which is no longer true. Nothing was sent. Take it out, then send.`);
  if (d.edited_at && essayShaped(d.body)) throw essayRefusal();

  // The same people it was shown for.
  const who = (l: DraftRecipient[]) => l.map((r) => `${r.id} ${r.email.toLowerCase()}`).sort().join("\n");
  if (who(to) !== who(d.recipients)) {
    const next = await changeWaiting(svc, d, { recipients: to });
    if (!next) throw draftChanged();
    return blocked(`This now goes to ${to.map(recipientText).join(", ")}. Nothing was sent. Check the names, then send.`, next);
  }

  // The same daily limit and quiet hours as a message written in Communication.
  await enforceQuota(me, "parent_alerts", "day", 100, "You've reached today's limit for messages to families.");
  const settings = await loadSettings({ db: svc }, me, d.student_id);
  const quiet = inQuietHours(settings, now);
  const sendAt = quiet ? nextSendWindow(settings) : new Date(now.getTime() - 1000).toISOString();
  const res = await svc.rpc("agent_draft_approve", {
    p_draft: d.id, p_actor: me, p_updated_at: d.updated_at,
    p_recipients: to.map((r) => ({ ...r, phone: null })), p_scheduled_for: sendAt, p_hold: quiet ? "Inside quiet hours, it goes out when they end" : null,
  });
  if (res.error) throw failed("approval not recorded", res.error);
  const r = res.data as { result: string; message_id?: string };
  if (r.result === "already") return alreadySent(svc, r.message_id ?? null);
  if (r.result === "changed") throw draftChanged();
  if (r.result === "closed") throw draftClosed();
  if (r.result !== "approved" || !r.message_id) return blocked("This can't be sent any more. Nothing was sent.");
  if (quiet) return { outcome: "scheduled", message: "It's quiet hours, so this goes out when they end.", sendAt };
  return deliverNow(svc, log, d, r.message_id);
}

const blocked = (message: string, draft?: DraftRow): ApproveResult => ({ outcome: "blocked", message, ...(draft ? { draft } : {}) });

async function resolve(svc: SupabaseClient, d: DraftRow, me: string): Promise<ApproveResult> {
  const done = await changeWaiting(svc, d, { status: "resolved", decided_by: me, decided_at: new Date().toISOString() });
  if (!done) throw draftChanged();
  return { outcome: "resolved", message: "Nothing in this message still needs saying, so it wasn't sent." };
}

/** What an edited text must no longer say: the name of what is done, or a date that moved. */
function staleTerms(gone: Issue[], moved: Issue[], left: Issue[]): string[] {
  const still = new Set(left.flatMap((i) => [i.label, ...(i.date ? [dayText(i.date)] : [])]));
  return [
    ...gone.filter((i) => !i.generic).map((i) => i.label.replace(/ application$/, "")),
    ...[...gone, ...moved].filter((i) => i.date && i.kind !== "quiet").map((i) => dayText(i.date!)),
  ].filter((t) => !still.has(t));
}

async function staleOf(svc: SupabaseClient, id: string): Promise<string[] | null> {
  const { data, error } = await svc.from("agent_drafts").select("stale_terms").eq("id", id).maybeSingle();
  if (error) throw failed("draft unreadable", error);
  return (data?.stale_terms as string[] | undefined) ?? null;
}

async function messageRow(svc: SupabaseClient, id: string) {
  const { data, error } = await svc.from("student_messages").select("status, scheduled_for, hold_reason").eq("id", id).maybeSingle();
  if (error) throw failed("message unreadable", error);
  return data as { status: string; scheduled_for: string | null; hold_reason: string | null } | null;
}

/** A second click: what became of the first one. */
async function alreadySent(svc: SupabaseClient, messageId: string | null): Promise<ApproveResult> {
  const m = messageId ? await messageRow(svc, messageId) : null;
  if (m?.status === "scheduled" && m.scheduled_for && Date.parse(m.scheduled_for) > Date.now()) {
    return { outcome: "scheduled", message: "You already approved this. It goes out at its set time.", sendAt: m.scheduled_for };
  }
  if (m?.status === "failed") return { outcome: "already_sent", message: "You already approved this, but the email couldn't be delivered. See it in Communication." };
  if (m?.status === "cancelled") return { outcome: "already_sent", message: "You already approved this, but it was cancelled before it went out. See it in Communication." };
  return { outcome: "already_sent", message: "You already sent this. It wasn't sent again." };
}

async function deliverNow(svc: SupabaseClient, log: Log, d: DraftRow, messageId: string): Promise<ApproveResult> {
  try {
    await dispatchDueMessages(svc, log, 1, messageId);
  } catch (err) {
    // It is written down: the dispatch cron sends it in a few minutes.
    log.error({ err, draftId: d.id }, "follow-up draft: send not finished, left to the dispatch");
  }
  const m = await messageRow(svc, messageId);
  if (!m || m.status === "sent" || m.status === "queued") return { outcome: "sent", message: "Sent." };
  if (m.status === "scheduled") return { outcome: "scheduled", message: m.hold_reason?.startsWith("Held") ? "Today's sending limit was reached, so this goes out a little later." : "Approved. It goes out in a few minutes.", sendAt: m.scheduled_for ?? undefined };
  if (m.status === "cancelled") {
    // The last check before sending said no: hand the draft back.
    const back = await reopen(svc, d.id, messageId);
    return blocked(`${m.hold_reason ?? "It can't be sent right now"}. Nothing was sent.`, back ?? undefined);
  }
  // The email service refused it or didn't answer. The same message tries once more, with the same key.
  const sendAt = new Date(Date.now() + STUCK_MS).toISOString();
  const { data } = await svc.from("student_messages").update({ status: "scheduled", scheduled_for: sendAt, hold_reason: "The email couldn't be sent. Trying once more." }).eq("id", messageId).eq("status", "failed").select("id").maybeSingle();
  if (data) return { outcome: "scheduled", message: "The email couldn't be sent just now. It tries once more in about 10 minutes.", sendAt };
  return { outcome: "sent", message: "Sent." };
}

async function reopen(svc: SupabaseClient, id: string, messageId: string): Promise<DraftRow | null> {
  const { data } = await svc.from("agent_drafts").update({ status: "waiting", message_id: null, decided_by: null, decided_at: null }).eq("id", id).eq("message_id", messageId).select(DRAFT_COLUMNS).maybeSingle();
  return (data as unknown as DraftRow | null) ?? null;
}

/**
 * Messages from approved drafts that were claimed and never finished (the server stopped mid-send). Each goes back to
 * `scheduled` once, unless the record shows its email left; the idempotency key stops a second email even then.
 */
export async function recoverAgentMessages(svc: SupabaseClient, log: Log, now = Date.now()): Promise<number> {
  const { data, error } = await svc
    .from("agent_drafts")
    .select("id, message_id, student_id, message:student_messages!agent_drafts_message_id_fkey!inner(id, status, updated_at, subject)")
    .eq("status", "approved")
    .eq("message.status", "queued")
    .lt("message.updated_at", new Date(now - STUCK_MS).toISOString())
    .limit(50);
  if (error) {
    if (["42P01", "PGRST200", "PGRST205", "42703"].includes(error.code ?? "")) return 0; // before the migration
    throw failed("agent messages unreadable", error);
  }
  let back = 0;
  for (const d of (data ?? []) as unknown as { message_id: string; student_id: string; message: { updated_at: string; subject: string } }[]) {
    const since = d.message.updated_at;
    const sent = await svc.from("message_deliveries").select("id").eq("student_id", d.student_id).eq("template", "student-message").eq("subject", d.message.subject).in("status", ["sent", "delivered"]).gte("created_at", since).limit(1);
    if (sent.error) continue; // not known: leave it for the next run
    const change = sent.data?.length
      ? { status: "sent", sent_at: new Date(now).toISOString() }
      : now - Date.parse(since) > GIVE_UP_MS
        ? { status: "failed" }
        : { status: "scheduled", scheduled_for: new Date(now - 1000).toISOString() };
    const { data: done } = await svc.from("student_messages").update(change).eq("id", d.message_id).eq("status", "queued").eq("updated_at", since).select("id").maybeSingle();
    if (done) back += 1;
  }
  if (back) log.info({ back }, "agent messages recovered");
  return back;
}
