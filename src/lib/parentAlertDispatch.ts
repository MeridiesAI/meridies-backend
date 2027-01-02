/**
 * Parent alerts that wait for a later send, sent by the dispatch cron (bug sweep 2026-11-28, J1).
 *
 * Two writers leave a parent alert for later, and before this nothing ever sent it:
 *  - the escalation sweep (`runEscalationSweep`): `queued` when the counselor lets escalations go automatically
 *    ("Send escalations to parents automatically") and it is outside quiet hours, `scheduled` for the next send
 *    window inside them. With automatic sending off it writes `scheduled` with NO send time (WAITS_FOR_COUNSELOR):
 *    that alert waits for the counselor and is never sent from here;
 *  - `POST /accountability/parent-alerts` held by quiet hours: `scheduled` for the next send window.
 *
 * `dispatchParentAlerts` rides `POST /communication/internal/dispatch` (no cron of its own), under its own lease so two
 * runs never overlap:
 *  - **nothing written more than ALERT_MAX_AGE_HOURS ago is ever sent**: it is cancelled with EXPIRED_REASON. That
 *    keeps the alerts this bug left waiting for weeks from all reaching families the day the fix ships, and it bounds
 *    every retry;
 *  - a `queued` row younger than QUEUED_GRACE_MS is left alone: the request that wrote it is delivering it;
 *  - just before it goes, what the manual send checks is checked again, failing closed: the counselor still approved
 *    (lib/access.ts), the student still on their roster and not archived, alerts still on for the student and the
 *    anti-spam throttle clear (`alertBlockedReason`), outside quiet hours (else it moves to the next window), and
 *    each recipient still allowed (`recipientsAtSend`). An escalation also needs automatic sending still on (else it
 *    waits for the counselor), its red flag not closed and the task not moved since (`flagHoldReason`). A refusal
 *    ends the row with the reason in `suppressed_reason` (`suppressed` for the throttle, as the manual send does,
 *    `cancelled` otherwise); a read that errors leaves the row for the next run;
 *  - each row is claimed with a conditional update (its status and send time as read) before anything is sent, so a
 *    second run, or a caseload transfer cancelling it, can't act on it at the same moment; a claim nobody finished
 *    (a crash mid-send) is due again after CLAIM_MS;
 *  - at most PARENT_ALERT_DAILY_CAP alerts a day per counselor (over it the row waits an hour) and MAX_PER_RUN a run;
 *  - delivery is `deliverParentAlert` with the counselor as the sender, and its stable idempotency key per email. A
 *    provider failure is tried again RETRY_MS later, MAX_DELIVERY_ROUNDS times in all, then the row is `failed` with
 *    the error. An alert never reaches anyone its row doesn't name: at send time recipients are only dropped.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  alertBlockedReason,
  deliverableMoved,
  inQuietHours,
  loadAlertPrefs,
  loadSettings,
  nextSendWindow,
  WAITS_FOR_COUNSELOR,
  type AccountabilitySettings,
  type AlertPrefs,
} from "./accountability.js";
import { approvedCounselorIds } from "./access.js";
import { fromPostgrest } from "./errors.js";
import { loadFamilyVisibility } from "./familyVisibility.js";
import { consumeRateLimit } from "./limits.js";
import { deliverParentAlert, type AlertDeliveryResult, type ParentAlertRow } from "./parentAlertDelivery.js";

type Log = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

/** The longest an alert may wait and still be sent. Anything older is cancelled, never sent. */
export const ALERT_MAX_AGE_HOURS = 48;
const ALERT_MAX_AGE_MS = ALERT_MAX_AGE_HOURS * 3_600_000;
/** A `queued` row this young belongs to the request that wrote it (`POST /accountability/parent-alerts` sends in-request). */
export const QUEUED_GRACE_MS = 10 * 60_000;
/** How long a claim holds a row; one nobody finished is due again after it. */
export const CLAIM_MS = 15 * 60_000;
/** The wait before a failed delivery is tried again, and before a row over the daily cap is. */
export const RETRY_MS = 60 * 60_000;
/** Delivery rounds in all, the first included, before a provider failure is final. */
export const MAX_DELIVERY_ROUNDS = 3;
/** Parent alerts the cron sends for one counselor in 24 hours (the manual route's own daily allowance). */
export const PARENT_ALERT_DAILY_CAP = 50;
/** Rows one run looks at; a run that hits it finishes on the next. */
export const MAX_PER_RUN = 100;
const LEASE_NAME = "parent-alert-dispatch";
const LEASE_TTL_SECONDS = 10 * 60;

export const parentAlertCapKey = (counselorId: string): string => `parent-alerts:dispatch:${counselorId}`;

export const EXPIRED_REASON = `Not sent: it waited more than ${ALERT_MAX_AGE_HOURS} hours, so it was cancelled rather than sent late`;
export const NO_COUNSELOR_REASON = "Not sent: the consultant who wrote it no longer has an account";
export const NOT_APPROVED_REASON = "Not sent: the consultant's account isn't approved to send messages";
export const NOT_ON_ROSTER_REASON = "Not sent: the student is no longer on this consultant's roster";
export const NO_TEXT_PROVIDER_REASON = "Not sent: texts can't go out yet because no text provider is set up";

const COLUMNS =
  "id, student_id, guardian_id, counselor_id, red_flag_id, trigger, copy_student, subject, body, action_items, channel, status, scheduled_for, created_at";

export type AlertCandidate = ParentAlertRow & {
  counselor_id: string | null;
  red_flag_id: string | null;
  trigger: string;
  status: "queued" | "scheduled";
  scheduled_for: string | null;
  created_at: string;
};

export type ParentAlertTally = {
  ran: boolean;
  sent: number;
  failed: number;
  /** A provider failure, tried again later. */
  retrying: number;
  /** Left for later: quiet hours, the daily cap, a read that errored. */
  held: number;
  cancelled: number;
  suppressed: number;
  /** Escalations parked because automatic sending is off: they wait for the counselor. */
  waiting: number;
  /** Older than ALERT_MAX_AGE_HOURS: cancelled, never sent. */
  expired: number;
  reason?: string;
};

const str = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

/** Written before this moment: too old to send. */
export function expiryCutoff(now: Date): string {
  return new Date(now.getTime() - ALERT_MAX_AGE_MS).toISOString();
}

/**
 * What expiry cancels, with `created_at` before the cutoff, as a PostgREST `or`: anything still waiting to be sent,
 * except an escalation waiting for the counselor (`scheduled` with no send time), which is never sent from here.
 */
export const EXPIRABLE = "status.eq.queued,and(status.eq.scheduled,scheduled_for.not.is.null)";

/**
 * Due now, as a PostgREST `or`: a `scheduled` row whose send time has come, or a `queued` row past the grace period
 * whose claim or retry time, when it has one, has come. A `scheduled` row with no send time is never due.
 */
export function dueFilter(now: Date): string {
  const at = now.toISOString();
  const grace = new Date(now.getTime() - QUEUED_GRACE_MS).toISOString();
  return `and(status.eq.scheduled,scheduled_for.lte.${at}),and(status.eq.queued,created_at.lte.${grace},or(scheduled_for.is.null,scheduled_for.lte.${at}))`;
}

/** What the escalation sweep writes; automatic sending decides whether it may go on its own. */
export const isEscalation = (row: { trigger: string }): boolean => row.trigger === "escalation";

export type FlagFacts = {
  /** null: the red flag is gone. */
  flag: { status: string; baseline_words: unknown } | null;
  deliverable: { status?: unknown; current_words?: unknown; visible_to_student?: unknown } | null;
};

/**
 * Why an escalation must not go out any more, or null. Only a counselor closes a flag (resolved, cancelled). A student
 * may acknowledge one, and that must not call off their parents' alert, so an acknowledged flag still sends.
 */
export function flagHoldReason(facts: FlagFacts): string | null {
  if (!facts.flag) return "Not sent: the red flag it was about was removed";
  if (facts.flag.status === "resolved" || facts.flag.status === "cancelled") {
    return "Not sent: the red flag was closed before it went out";
  }
  if (facts.deliverable?.visible_to_student === false) return "Not sent: the task isn't shared with the student any more";
  if (deliverableMoved(facts.deliverable, facts.flag.baseline_words)) {
    return "Not sent: the student made progress on the task after the alert was written";
  }
  return null;
}

export type RecipientFacts = {
  prefs: AlertPrefs;
  /** The row's guardian as on file for this student now; null when gone. */
  guardian: { alerts_enabled: boolean | null } | null;
  /** For an escalation: whether the parents still receive tasks and overdue work (lib/familyVisibility.ts). */
  tasksShownToParents: boolean;
};

/**
 * Who on the row may still receive it, decided now and failing closed. Recipients are only ever dropped, never added:
 * the row names the guardian and whether the student is copied, as decided when it was written. The guardian needs the
 * parents still switched on (`copy_parents`), their own alerts still on and, for an escalation, tasks still shown to
 * the parents; the student needs `copy_student` still on. The address is the one on file when it is sent: the row
 * keeps none, and a student can't change the email or phone of a guardian whose alerts are on (20261122000001).
 */
export function recipientsAtSend(
  row: Pick<AlertCandidate, "guardian_id" | "copy_student" | "trigger">,
  facts: RecipientFacts
): { guardianId: string | null; copyStudent: boolean; reason: string | null } {
  let guardianId = row.guardian_id;
  let dropped: string | null = null;
  if (guardianId) {
    if (!facts.prefs.copy_parents) dropped = "Not sent: alerts to the parents were switched off before it went out";
    else if (facts.guardian?.alerts_enabled !== true) dropped = "Not sent: the parent on it no longer receives alerts";
    else if (isEscalation(row) && !facts.tasksShownToParents) {
      dropped = "Not sent: tasks and overdue work were switched off for the parents before it went out";
    }
    if (dropped) guardianId = null;
  }
  const copyStudent = row.copy_student === true && facts.prefs.copy_student === true;
  if (!guardianId && !copyStudent) {
    const reason =
      dropped ?? (row.copy_student ? "Not sent: the student is no longer copied on alerts" : "Not sent: nobody on it receives alerts");
    return { guardianId: null, copyStudent: false, reason };
  }
  return { guardianId, copyStudent, reason: null };
}

export type AfterDelivery =
  | { status: "sent" }
  | { status: "failed"; reason: string }
  | { status: "retry"; at: string; reason: string };

/**
 * What a delivery round leaves on the row. `priorAttempts` is the alert's `message_deliveries` rows from before this
 * round: each round writes one per recipient and channel it tried, so they count the rounds already made.
 */
export function afterDelivery(outcome: AlertDeliveryResult, priorAttempts: number, now: Date): AfterDelivery {
  if (outcome.status === "sent") return { status: "sent" };
  const tried = outcome.attempts.filter((a) => a.status !== "unavailable");
  const error = outcome.attempts.find((a) => a.error)?.error ?? "the message did not go out";
  // Nobody on it can be reached on its channel: trying again changes nothing.
  if (tried.length === 0) return { status: "failed", reason: `Not sent: ${error}` };
  // Only texts waiting on a text provider that isn't set up; nothing sends those later either.
  const failure = tried.find((a) => a.status === "failed");
  if (!failure) return { status: "failed", reason: NO_TEXT_PROVIDER_REASON };
  const why = failure.error ?? error;
  const round = Math.floor(Math.max(0, priorAttempts) / tried.length) + 1;
  if (round >= MAX_DELIVERY_ROUNDS) return { status: "failed", reason: `Not sent: delivery failed ${round} times (${why})` };
  const at = new Date(now.getTime() + RETRY_MS).toISOString();
  return { status: "retry", at, reason: `Delivery failed (${why}); it will be tried again after ${at}` };
}

type Decision =
  | { kind: "send"; alert: ParentAlertRow }
  | { kind: "cancel"; reason: string }
  | { kind: "suppress"; reason: string }
  | { kind: "wait" }
  | { kind: "later"; at: string };

async function loadFlagFacts(svc: SupabaseClient, flagId: string): Promise<FlagFacts> {
  const { data: flag, error } = await svc
    .from("red_flags")
    .select("status, baseline_words, deliverable_id")
    .eq("id", flagId)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!flag) return { flag: null, deliverable: null };
  let deliverable: FlagFacts["deliverable"] = null;
  if (flag.deliverable_id) {
    const d = await svc
      .from("deliverables")
      .select("status, current_words, visible_to_student")
      .eq("id", String(flag.deliverable_id))
      .maybeSingle();
    if (d.error) throw fromPostgrest(d.error);
    deliverable = (d.data as FlagFacts["deliverable"]) ?? null;
  }
  return { flag: { status: String(flag.status), baseline_words: flag.baseline_words }, deliverable };
}

/** Decide one due row. Throws on any read error, which the caller treats as "leave it for the next run". */
async function decide(
  svc: SupabaseClient,
  row: AlertCandidate,
  settings: AccountabilitySettings,
  now: Date
): Promise<Decision> {
  // An escalation goes on its own only while the counselor lets it; switched off since, it waits for them.
  if (isEscalation(row) && settings.auto_send_parent_alerts !== true) return { kind: "wait" };
  if (inQuietHours(settings, now)) return { kind: "later", at: nextSendWindow(settings, now) };

  const { data: student, error } = await svc
    .from("profiles")
    .select("counselor_id, archived_at")
    .eq("id", row.student_id)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!student || student.counselor_id !== row.counselor_id || student.archived_at) {
    return { kind: "cancel", reason: NOT_ON_ROSTER_REASON };
  }

  if (isEscalation(row) && row.red_flag_id) {
    const held = flagHoldReason(await loadFlagFacts(svc, row.red_flag_id));
    if (held) return { kind: "cancel", reason: held };
  }

  // The on/off switch and the anti-spam throttle, asked exactly as the manual send asks them (quiet hours above).
  const blocked = await alertBlockedReason({ db: svc }, row.student_id, settings, { ignoreQuietHours: true });
  if (blocked) return { kind: "suppress", reason: blocked };

  const prefs = await loadAlertPrefs({ db: svc }, row.student_id);
  let guardian: RecipientFacts["guardian"] = null;
  let tasksShownToParents = true;
  if (row.guardian_id) {
    const g = await svc
      .from("guardians")
      .select("alerts_enabled")
      .eq("id", row.guardian_id)
      .eq("student_id", row.student_id)
      .maybeSingle();
    if (g.error) throw fromPostgrest(g.error);
    guardian = (g.data as RecipientFacts["guardian"]) ?? null;
    if (isEscalation(row)) tasksShownToParents = (await loadFamilyVisibility(svc, row.student_id)).visibility.tasks;
  }
  const r = recipientsAtSend(row, { prefs, guardian, tasksShownToParents });
  if (r.reason) return { kind: "cancel", reason: r.reason };
  return {
    kind: "send",
    alert: {
      id: row.id,
      student_id: row.student_id,
      guardian_id: r.guardianId,
      copy_student: r.copyStudent,
      subject: row.subject,
      body: row.body,
      action_items: row.action_items,
      channel: row.channel,
    },
  };
}

/**
 * Write to the row only while it is exactly as this run read it (status and send time), so nothing another writer
 * changed meanwhile (a caseload transfer cancelling it, the counselor's request) is overwritten. True when it landed.
 */
async function settle(svc: SupabaseClient, row: AlertCandidate, values: Record<string, unknown>): Promise<boolean> {
  let q = svc.from("parent_alerts").update(values).eq("id", row.id).eq("status", row.status);
  q = row.scheduled_for === null ? q.is("scheduled_for", null) : q.eq("scheduled_for", row.scheduled_for);
  const { data, error } = await q.select("id");
  if (error) throw fromPostgrest(error);
  return (data?.length ?? 0) > 0;
}

/** Record a delivery round on the row this run claimed (`scheduled_for` = its claim). Never throws: the send happened. */
async function record(
  svc: SupabaseClient,
  id: string,
  claim: string,
  next: AfterDelivery,
  now: Date,
  log: Log
): Promise<void> {
  const rows = svc.from("parent_alerts");
  const write =
    next.status === "sent"
      ? // Keyed on the claim alone: a transfer that cancelled it mid-send must not hide a send that happened from
        // the row, or from the throttle that counts it.
        rows
          .update({ status: "sent", sent_at: now.toISOString(), scheduled_for: null, suppressed_reason: null })
          .eq("id", id)
          .eq("scheduled_for", claim)
      : next.status === "failed"
        ? rows
            .update({ status: "failed", scheduled_for: null, suppressed_reason: next.reason })
            .eq("id", id)
            .eq("status", "queued")
            .eq("scheduled_for", claim)
        : rows
            .update({ status: "queued", scheduled_for: next.at, suppressed_reason: next.reason })
            .eq("id", id)
            .eq("status", "queued")
            .eq("scheduled_for", claim);
  const { error } = await write;
  if (error) log.error({ code: error.code, alert: id }, "parent alert: outcome write failed");
}

/**
 * Send the parent alerts that are due (see the header). Service-role client: every rule is applied here, per row.
 * `now`, `deliver` and `consume` are for the tests.
 */
export async function dispatchParentAlerts(
  svc: SupabaseClient,
  log: Log,
  opts: {
    now?: () => Date;
    deliver?: typeof deliverParentAlert;
    consume?: typeof consumeRateLimit;
    max?: number;
  } = {}
): Promise<ParentAlertTally> {
  const clock = opts.now ?? (() => new Date());
  const deliver = opts.deliver ?? deliverParentAlert;
  const consume = opts.consume ?? consumeRateLimit;
  const tally: ParentAlertTally = {
    ran: false,
    sent: 0,
    failed: 0,
    retrying: 0,
    held: 0,
    cancelled: 0,
    suppressed: 0,
    waiting: 0,
    expired: 0,
  };

  const holder = `${hostname()}:${process.pid}:${randomUUID()}`;
  const { data: acquired, error: leaseErr } = await svc.rpc("acquire_job_lease", {
    p_name: LEASE_NAME,
    p_holder: holder,
    p_ttl_seconds: LEASE_TTL_SECONDS,
  });
  if (leaseErr) return { ...tally, reason: "lease-error" };
  if (acquired !== true) return { ...tally, reason: "locked" };
  tally.ran = true;

  try {
    const now = clock();
    const cutoff = expiryCutoff(now);

    // Too old to send: cancelled with the reason, never sent. On the first run after this shipped, that is every
    // alert the sweep and quiet hours had left waiting longer than ALERT_MAX_AGE_HOURS.
    const expired = await svc
      .from("parent_alerts")
      .update({ status: "cancelled", suppressed_reason: EXPIRED_REASON })
      .lt("created_at", cutoff)
      .or(EXPIRABLE)
      .select("id");
    if (expired.error) log.warn({ code: expired.error.code }, "parent alerts: expiring old alerts failed");
    else tally.expired = expired.data?.length ?? 0;

    const { data, error } = await svc
      .from("parent_alerts")
      .select(COLUMNS)
      .or(dueFilter(now))
      .gte("created_at", cutoff)
      .order("created_at", { ascending: true })
      .limit(opts.max ?? MAX_PER_RUN);
    if (error) throw fromPostgrest(error);
    const due = (data ?? []) as unknown as AlertCandidate[];
    if (due.length === 0) return tally;

    // Approval is decided when it leaves, once for the run; unreadable, nothing goes this run.
    let approved: Set<string>;
    try {
      approved = await approvedCounselorIds(
        svc,
        due.map((r) => r.counselor_id).filter((id): id is string => Boolean(id))
      );
    } catch (err) {
      log.warn({ err }, "parent alerts: approval read failed, every alert held");
      tally.held += due.length;
      return tally;
    }

    const settingsFor = new Map<string, AccountabilitySettings>();
    const senders = new Map<string, { id: string; name: string | null; email: string | null }>();

    for (const row of due) {
      try {
        const counselorId = row.counselor_id;
        if (!counselorId || !approved.has(counselorId)) {
          const reason = counselorId ? NOT_APPROVED_REASON : NO_COUNSELOR_REASON;
          if (await settle(svc, row, { status: "cancelled", suppressed_reason: reason })) tally.cancelled += 1;
          continue;
        }

        const key = `${counselorId}:${row.student_id}`;
        let settings = settingsFor.get(key);
        if (!settings) {
          settings = await loadSettings({ db: svc }, counselorId, row.student_id);
          settingsFor.set(key, settings);
        }

        const decision = await decide(svc, row, settings, clock());
        if (decision.kind === "wait") {
          const parked = { status: "scheduled", scheduled_for: null, suppressed_reason: WAITS_FOR_COUNSELOR };
          if (await settle(svc, row, parked)) tally.waiting += 1;
          continue;
        }
        if (decision.kind === "later") {
          if (await settle(svc, row, { status: "scheduled", scheduled_for: decision.at })) tally.held += 1;
          continue;
        }
        if (decision.kind === "cancel" || decision.kind === "suppress") {
          const status = decision.kind === "cancel" ? "cancelled" : "suppressed";
          if (await settle(svc, row, { status, suppressed_reason: decision.reason })) tally[status] += 1;
          continue;
        }

        // Claim it: only the run whose conditional update lands sends it.
        const claim = new Date(clock().getTime() + CLAIM_MS).toISOString();
        if (!(await settle(svc, row, { status: "queued", scheduled_for: claim }))) continue;

        // The day's allowance, spent only on a row this run holds. Over it, the claim is given back with an hour's
        // wait; nothing is dropped.
        if (!(await consume(parentAlertCapKey(counselorId), PARENT_ALERT_DAILY_CAP, 86_400))) {
          const { error: backErr } = await svc
            .from("parent_alerts")
            .update({ status: row.status, scheduled_for: new Date(clock().getTime() + RETRY_MS).toISOString() })
            .eq("id", row.id)
            .eq("status", "queued")
            .eq("scheduled_for", claim);
          if (backErr) log.warn({ code: backErr.code, alert: row.id }, "parent alerts: giving a claim back failed");
          tally.held += 1;
          continue;
        }

        const prior = await svc
          .from("message_deliveries")
          .select("id", { count: "exact", head: true })
          .eq("parent_alert_id", row.id);
        const priorAttempts = prior.error ? 0 : (prior.count ?? 0);

        let sender = senders.get(counselorId);
        if (!sender) {
          const { data: c } = await svc.from("profiles").select("full_name, email").eq("id", counselorId).maybeSingle();
          sender = { id: counselorId, name: str(c?.full_name), email: str(c?.email) };
          senders.set(counselorId, sender);
        }

        const outcome = await deliver({ db: svc }, decision.alert, log, sender, { recordStatus: false });
        const next = afterDelivery(outcome, priorAttempts, clock());
        await record(svc, row.id, claim, next, clock(), log);
        if (next.status === "sent") tally.sent += 1;
        else if (next.status === "failed") tally.failed += 1;
        else tally.retrying += 1;
      } catch (err) {
        // Held, not sent: one alert's failed read must not stop the rest, and never becomes a permissive default.
        log.error({ err, alert: row.id }, "parent alerts: held after an error");
        tally.held += 1;
      }
    }
    return tally;
  } finally {
    const { error } = await svc.rpc("release_job_lease", { p_name: LEASE_NAME, p_holder: holder });
    if (error) log.warn({ code: error.code }, "parent alerts: lease release failed");
    log.info({ ...tally }, "parent alert dispatch finished");
  }
}
