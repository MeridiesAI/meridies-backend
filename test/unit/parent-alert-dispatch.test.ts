// The parent-alert dispatcher (bug sweep 2026-11-28, J1): the alerts the escalation sweep and quiet hours leave for
// later are sent from the dispatch cron. Pinned here: nothing older than 48 hours is ever sent (old rows are expired
// first and the due read never reaches past them), an escalation goes on its own only while automatic sending is on,
// every send re-checks what the manual send checks, the claim is conditional, recipients only ever drop, and a
// provider failure is retried a bounded number of times. The database's filters are PostgREST strings, so the fake
// below records them; test/integration/parent-alert-dispatch.test.mjs runs the same filters on a real PostgREST.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AlertDeliveryResult } from "../../src/lib/parentAlertDelivery.js";

// hasResend is read when env.ts loads, so the key goes in before the modules are imported (each test file is its own
// process). Only the idempotency-key test reaches sendEmail, and it stubs fetch.
process.env.RESEND_API_KEY = "re_test_key";
process.env.RESEND_API_BASE = "http://resend.test";
delete process.env.DEV_MAIL_URL;
const { nextSendWindow, WAITS_FOR_COUNSELOR } = await import("../../src/lib/accountability.js");
const { alertEmailKey, deliverParentAlert } = await import("../../src/lib/parentAlertDelivery.js");
const d = await import("../../src/lib/parentAlertDispatch.js");

type Row = Record<string, unknown>;
type Call = { table: string; op: "select" | "update"; columns?: string; values?: Row; filters: unknown[][]; returning?: string };

const NOW = new Date("2026-11-28T17:00:00.000Z"); // 17:00 UTC: outside the 21-8 quiet hours below
const NIGHT = new Date("2026-11-28T23:30:00.000Z"); // inside them
const log = { info() {}, warn() {}, error() {} };

const BASE_SETTINGS = {
  counselor_id: "counselor-1",
  student_id: null,
  enabled: true,
  auto_send_parent_alerts: true,
  min_days_between_alerts: 7,
  quiet_hours_start: 21,
  quiet_hours_end: 8,
  timezone: "UTC",
};

const alertRow = (over: Row = {}): Row => ({
  id: "alert-1",
  student_id: "student-1",
  guardian_id: "guardian-1",
  counselor_id: "counselor-1",
  red_flag_id: "flag-1",
  trigger: "escalation",
  copy_student: false,
  subject: "Action needed: Personal statement",
  body: "No progress in 9 days",
  action_items: ["Write 300 words"],
  channel: "email",
  status: "queued",
  scheduled_for: null,
  created_at: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
  ...over,
});

type World = {
  due: Row[];
  expired?: number;
  approved?: string[];
  settings?: Row;
  profiles?: Record<string, Row | null>;
  flag?: Row | null;
  deliverable?: Row | null;
  guardian?: Row | null;
  prefs?: Row | null;
  throttled?: boolean;
  claimLost?: boolean;
  priorDeliveries?: number;
  /** A table whose reads fail. */
  readError?: string;
};

function fakeSvc(w: World, lease = true) {
  const calls: Call[] = [];
  const rpcs: string[] = [];
  const eqOf = (call: Call, col: string) => call.filters.find((f) => f[0] === "eq" && f[1] === col)?.[2];
  const profiles: Record<string, Row | null> = {
    "student-1": { counselor_id: "counselor-1", archived_at: null },
    "counselor-1": { full_name: "Dana Reyes", email: "dana@practice.test" },
    ...(w.profiles ?? {}),
  };
  const answer = (call: Call): Row => {
    if (w.readError === call.table && call.op === "select") {
      return { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
    }
    switch (call.table) {
      case "parent_alerts":
        if (call.op === "update") {
          if (call.filters.some((f) => f[0] === "lt")) {
            return { data: Array.from({ length: w.expired ?? 0 }, (_, i) => ({ id: `old-${i}` })), error: null };
          }
          if (w.claimLost && call.values?.status === "queued" && call.returning) return { data: [], error: null };
          return { data: call.returning ? [{ id: eqOf(call, "id") }] : null, error: null };
        }
        if (String(call.columns).startsWith("id, student_id")) return { data: w.due, error: null };
        // The throttle's read.
        return { data: w.throttled ? [{ id: "earlier", sent_at: NOW.toISOString() }] : [], error: null };
      case "student_messages":
        return { data: [], error: null };
      case "accountability_settings":
        return { data: [{ ...BASE_SETTINGS, ...(w.settings ?? {}) }], error: null };
      case "profiles":
        if (call.columns === "id") return { data: (w.approved ?? ["counselor-1"]).map((id) => ({ id })), error: null };
        return { data: profiles[String(eqOf(call, "id"))] ?? null, error: null };
      case "red_flags":
        return { data: w.flag === undefined ? { status: "escalated", baseline_words: 100, deliverable_id: "task-1" } : w.flag, error: null };
      case "deliverables":
        return {
          data: w.deliverable === undefined ? { status: "in-progress", current_words: 100, visible_to_student: true } : w.deliverable,
          error: null,
        };
      case "guardians":
        return { data: w.guardian === undefined ? { alerts_enabled: true } : w.guardian, error: null };
      case "student_alert_prefs":
        return { data: w.prefs ?? null, error: null };
      case "message_deliveries":
        return { data: null, count: w.priorDeliveries ?? 0, error: null };
    }
    return { data: null, error: null };
  };
  const chain = (call: Call) => {
    calls.push(call);
    const b: Record<string, unknown> = {};
    for (const m of ["eq", "is", "lt", "lte", "gte", "in", "not", "or", "order", "limit"]) {
      b[m] = (...args: unknown[]) => {
        call.filters.push([m, ...args]);
        return b;
      };
    }
    b.select = (cols: string) => {
      call.returning = cols;
      return b;
    };
    b.maybeSingle = () => Promise.resolve(answer(call));
    b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(answer(call)).then(resolve, reject);
    return b;
  };
  const svc = {
    rpc: async (name: string) => {
      rpcs.push(name);
      return { data: name === "acquire_job_lease" ? lease : null, error: null };
    },
    from: (table: string) => ({
      select: (columns: string) => chain({ table, op: "select", columns, filters: [] }),
      update: (values: Row) => chain({ table, op: "update", values, filters: [] }),
    }),
  };
  return { svc: svc as never, calls, rpcs };
}

const SENT: AlertDeliveryResult = { status: "sent", attempts: [{ recipient: "guardian", channel: "email", status: "sent", error: null }] };
const PROVIDER_DOWN: AlertDeliveryResult = {
  status: "failed",
  attempts: [{ recipient: "guardian", channel: "email", status: "failed", error: "Resend returned 500" }],
};

async function run(w: World, o: { result?: AlertDeliveryResult; lease?: boolean; now?: Date; underCap?: boolean } = {}) {
  const f = fakeSvc(w, o.lease ?? true);
  const delivered: { alert: Row; sender: unknown; opts: unknown }[] = [];
  const spent: unknown[][] = [];
  const tally = await d.dispatchParentAlerts(f.svc, log, {
    now: () => o.now ?? NOW,
    deliver: (async (_ctx: unknown, alert: Row, _log: unknown, sender: unknown, opts: unknown) => {
      delivered.push({ alert, sender, opts });
      return o.result ?? SENT;
    }) as never,
    consume: (async (...args: unknown[]) => {
      spent.push(args);
      return o.underCap ?? true;
    }) as never,
  });
  const updates = f.calls.filter((c) => c.table === "parent_alerts" && c.op === "update");
  return { tally, calls: f.calls, rpcs: f.rpcs, delivered, spent, updates };
}

// ---- The filters ------------------------------------------------------------------------------------------------

test("due: a scheduled row whose time has come, or a queued row past the grace whose claim or retry time has come", () => {
  assert.equal(
    d.dueFilter(NOW),
    "and(status.eq.scheduled,scheduled_for.lte.2026-11-28T17:00:00.000Z)," +
      "and(status.eq.queued,created_at.lte.2026-11-28T16:50:00.000Z,or(scheduled_for.is.null,scheduled_for.lte.2026-11-28T17:00:00.000Z))"
  );
  assert.equal(d.QUEUED_GRACE_MS, 10 * 60_000);
});

test("expiry: 48 hours, and it spares only an escalation waiting for the counselor (scheduled with no send time)", () => {
  assert.equal(d.ALERT_MAX_AGE_HOURS, 48);
  assert.equal(d.expiryCutoff(NOW), "2026-11-26T17:00:00.000Z");
  assert.equal(d.EXPIRABLE, "status.eq.queued,and(status.eq.scheduled,scheduled_for.not.is.null)");
  assert.match(d.EXPIRED_REASON, /^Not sent: it waited more than 48 hours/);
});

test("each email of an alert carries a stable key per recipient", () => {
  assert.equal(alertEmailKey("alert-1", "guardian", "guardian-1"), "parent-alert:alert-1:guardian:guardian-1");
  assert.equal(alertEmailKey("alert-1", "student", "student-1"), "parent-alert:alert-1:student:student-1");
});

// ---- The pure rules ----------------------------------------------------------------------------------------------

test("an escalation is held when the counselor closed its flag or the work moved, never when the student acknowledged it", () => {
  const flag = (status: string) => ({ status, baseline_words: 100 });
  const still = { status: "in-progress", current_words: 100, visible_to_student: true };
  assert.match(String(d.flagHoldReason({ flag: null, deliverable: null })), /red flag it was about was removed/);
  assert.match(String(d.flagHoldReason({ flag: flag("resolved"), deliverable: still })), /closed before it went out/);
  assert.match(String(d.flagHoldReason({ flag: flag("cancelled"), deliverable: still })), /closed before it went out/);
  for (const s of ["acknowledged", "escalated", "open"]) assert.equal(d.flagHoldReason({ flag: flag(s), deliverable: still }), null, s);
  assert.equal(d.flagHoldReason({ flag: flag("escalated"), deliverable: null }), null);
  assert.match(String(d.flagHoldReason({ flag: flag("escalated"), deliverable: { ...still, visible_to_student: false } })), /isn't shared/);
  assert.match(String(d.flagHoldReason({ flag: flag("escalated"), deliverable: { ...still, current_words: 101 } })), /made progress/);
  assert.match(String(d.flagHoldReason({ flag: flag("escalated"), deliverable: { ...still, status: "complete" } })), /made progress/);
});

test("recipients are only ever dropped at send time, never added", () => {
  const on = { copy_parents: true, copy_student: true };
  const g = { alerts_enabled: true };
  const row = (over: Row = {}) => ({ guardian_id: "guardian-1", copy_student: false, trigger: "escalation", ...over }) as never;
  assert.deepEqual(d.recipientsAtSend(row(), { prefs: on, guardian: g, tasksShownToParents: true }), {
    guardianId: "guardian-1",
    copyStudent: false, // the row didn't copy the student, so turning copy_student on since adds nobody
    reason: null,
  });
  assert.deepEqual(d.recipientsAtSend(row({ copy_student: true }), { prefs: { ...on, copy_parents: false }, guardian: g, tasksShownToParents: true }), {
    guardianId: null,
    copyStudent: true,
    reason: null,
  });
  const alone = (facts: Partial<Parameters<typeof d.recipientsAtSend>[1]>) =>
    d.recipientsAtSend(row(), { prefs: on, guardian: g, tasksShownToParents: true, ...facts }).reason;
  assert.match(String(alone({ prefs: { ...on, copy_parents: false } })), /alerts to the parents were switched off/);
  assert.match(String(alone({ guardian: null })), /no longer receives alerts/);
  assert.match(String(alone({ guardian: { alerts_enabled: false } })), /no longer receives alerts/);
  assert.match(String(alone({ tasksShownToParents: false })), /tasks and overdue work were switched off/);
  // The tasks switch is about the sweep's automatic alert; a counselor's own alert isn't held by it.
  assert.equal(d.recipientsAtSend(row({ trigger: "manual" }), { prefs: on, guardian: g, tasksShownToParents: false }).guardianId, "guardian-1");
  assert.match(
    String(d.recipientsAtSend(row({ guardian_id: null, copy_student: true }), { prefs: { ...on, copy_student: false }, guardian: null, tasksShownToParents: true }).reason),
    /no longer copied/
  );
});

test("after a delivery round: sent, final, or tried again an hour later up to three rounds", () => {
  assert.deepEqual(d.afterDelivery(SENT, 0, NOW), { status: "sent" });
  assert.deepEqual(d.afterDelivery({ status: "failed", attempts: [{ recipient: "guardian", channel: "email", status: "unavailable", error: "no email address on file" }] }, 0, NOW), {
    status: "failed",
    reason: "Not sent: no email address on file",
  });
  // Texts waiting on a text provider that isn't set up: nothing would send them later either.
  assert.deepEqual(d.afterDelivery({ status: "queued", attempts: [{ recipient: "guardian", channel: "sms", status: "queued", error: null }] }, 0, NOW), {
    status: "failed",
    reason: d.NO_TEXT_PROVIDER_REASON,
  });
  assert.equal(d.MAX_DELIVERY_ROUNDS, 3);
  const retry = d.afterDelivery(PROVIDER_DOWN, 0, NOW);
  assert.equal(retry.status, "retry");
  assert.equal(retry.status === "retry" && retry.at, new Date(NOW.getTime() + d.RETRY_MS).toISOString());
  assert.equal(d.afterDelivery(PROVIDER_DOWN, 1, NOW).status, "retry");
  assert.deepEqual(d.afterDelivery(PROVIDER_DOWN, 2, NOW), { status: "failed", reason: "Not sent: delivery failed 3 times (Resend returned 500)" });
  // Rounds are counted per recipient and channel tried: two emails a round.
  const two: AlertDeliveryResult = { status: "failed", attempts: [PROVIDER_DOWN.attempts[0], { ...PROVIDER_DOWN.attempts[0], recipient: "student" }] };
  assert.equal(d.afterDelivery(two, 2, NOW).status, "retry");
  assert.equal(d.afterDelivery(two, 4, NOW).status, "failed");
});

// ---- The run -----------------------------------------------------------------------------------------------------

test("a run another replica holds: nothing is read, expired or sent", async () => {
  const r = await run({ due: [alertRow()] }, { lease: false });
  assert.deepEqual(r.tally, { ran: false, sent: 0, failed: 0, retrying: 0, held: 0, cancelled: 0, suppressed: 0, waiting: 0, expired: 0, reason: "locked" });
  assert.equal(r.calls.length, 0);
  assert.deepEqual(r.rpcs, ["acquire_job_lease"]);
});

test("old alerts are cancelled with the reason before anything is read, and the due read stops at 48 hours", async () => {
  const r = await run({ due: [], expired: 3 });
  const cutoff = d.expiryCutoff(NOW);
  const [expire, read] = r.calls;
  assert.equal(expire.table, "parent_alerts");
  assert.equal(expire.op, "update");
  assert.deepEqual(expire.values, { status: "cancelled", suppressed_reason: d.EXPIRED_REASON });
  assert.deepEqual(expire.filters, [
    ["lt", "created_at", cutoff],
    ["or", d.EXPIRABLE],
  ]);
  assert.equal(read.op, "select");
  assert.deepEqual(read.filters.slice(0, 2), [
    ["or", d.dueFilter(NOW)],
    ["gte", "created_at", cutoff],
  ]);
  assert.deepEqual(read.filters.slice(2), [
    ["order", "created_at", { ascending: true }],
    ["limit", d.MAX_PER_RUN],
  ]);
  assert.equal(r.tally.expired, 3);
  assert.equal(r.delivered.length, 0);
  assert.deepEqual(r.rpcs, ["acquire_job_lease", "release_job_lease"]);
});

test("a due escalation with automatic sending on goes out once, from the counselor, on a conditional claim", async () => {
  const r = await run({ due: [alertRow()] });
  const claimAt = new Date(NOW.getTime() + d.CLAIM_MS).toISOString();
  const [, claim, outcome] = r.updates;
  assert.deepEqual(claim.values, { status: "queued", scheduled_for: claimAt });
  assert.deepEqual(claim.filters, [
    ["eq", "id", "alert-1"],
    ["eq", "status", "queued"],
    ["is", "scheduled_for", null],
  ]);
  assert.equal(r.delivered.length, 1);
  assert.deepEqual(r.delivered[0].alert, {
    id: "alert-1",
    student_id: "student-1",
    guardian_id: "guardian-1",
    copy_student: false,
    subject: "Action needed: Personal statement",
    body: "No progress in 9 days",
    action_items: ["Write 300 words"],
    channel: "email",
  });
  assert.deepEqual(r.delivered[0].sender, { id: "counselor-1", name: "Dana Reyes", email: "dana@practice.test" });
  assert.deepEqual(r.delivered[0].opts, { recordStatus: false });
  assert.deepEqual(r.spent, [[d.parentAlertCapKey("counselor-1"), d.PARENT_ALERT_DAILY_CAP, 86_400]]);
  assert.deepEqual(outcome.values, { status: "sent", sent_at: NOW.toISOString(), scheduled_for: null, suppressed_reason: null });
  assert.deepEqual(outcome.filters, [
    ["eq", "id", "alert-1"],
    ["eq", "scheduled_for", claimAt],
  ]);
  assert.equal(r.updates.length, 3);
  assert.equal(r.tally.sent, 1);
});

test("a scheduled alert is claimed on the send time it was read with", async () => {
  const at = "2026-11-28T14:00:00+00:00";
  const r = await run({ due: [alertRow({ trigger: "manual", red_flag_id: null, status: "scheduled", scheduled_for: at })] });
  assert.deepEqual(r.updates[1].filters, [
    ["eq", "id", "alert-1"],
    ["eq", "status", "scheduled"],
    ["eq", "scheduled_for", at],
  ]);
  assert.equal(r.delivered.length, 1);
});

test("a claim another writer got to first: nothing is sent", async () => {
  const r = await run({ due: [alertRow()], claimLost: true });
  assert.equal(r.delivered.length, 0);
  assert.equal(r.spent.length, 0);
  assert.equal(r.tally.sent, 0);
});

test("automatic sending off: an escalation waits for the counselor, never sent; a held manual alert still goes", async () => {
  const manual = alertRow({ id: "alert-2", trigger: "manual", red_flag_id: null, status: "scheduled", scheduled_for: "2026-11-28T09:00:00+00:00" });
  const r = await run({ due: [alertRow(), manual], settings: { auto_send_parent_alerts: false } });
  const parked = r.updates.find((u) => u.filters.some((f) => f[0] === "eq" && f[2] === "alert-1"));
  assert.deepEqual(parked?.values, { status: "scheduled", scheduled_for: null, suppressed_reason: WAITS_FOR_COUNSELOR });
  assert.deepEqual(r.delivered.map((x) => x.alert.id), ["alert-2"]);
  assert.equal(r.tally.waiting, 1);
  assert.equal(r.tally.sent, 1);
});

test("inside quiet hours: moved to the next window, not sent", async () => {
  const r = await run({ due: [alertRow()] }, { now: NIGHT });
  assert.deepEqual(r.updates[1].values, {
    status: "scheduled",
    scheduled_for: nextSendWindow({ quiet_hours_end: 8, timezone: "UTC" }, NIGHT),
  });
  assert.equal(r.updates[1].values?.scheduled_for, "2026-11-29T09:00:00.000Z");
  assert.equal(r.delivered.length, 0);
  assert.equal(r.tally.held, 1);
});

test("the anti-spam throttle, and alerts switched off for the student: suppressed with the manual send's reason", async () => {
  const throttled = await run({ due: [alertRow()], throttled: true });
  assert.equal(throttled.updates[1].values?.status, "suppressed");
  assert.match(String(throttled.updates[1].values?.suppressed_reason), /already went out in the last 7 days/);
  const off = await run({ due: [alertRow()], settings: { enabled: false } });
  assert.deepEqual(off.updates[1].values, { status: "suppressed", suppressed_reason: "Accountability alerts are turned off for this student" });
  assert.equal(throttled.delivered.length + off.delivered.length, 0);
});

test("refusals end the row with the reason: not approved, off the roster, archived, flag closed, work moved", async () => {
  const cases: [string, World, string | RegExp][] = [
    ["not approved", { due: [alertRow()], approved: [] }, d.NOT_APPROVED_REASON],
    ["no counselor", { due: [alertRow({ counselor_id: null })] }, d.NO_COUNSELOR_REASON],
    ["moved roster", { due: [alertRow()], profiles: { "student-1": { counselor_id: "counselor-2", archived_at: null } } }, d.NOT_ON_ROSTER_REASON],
    ["archived", { due: [alertRow()], profiles: { "student-1": { counselor_id: "counselor-1", archived_at: "2026-11-27T00:00:00Z" } } }, d.NOT_ON_ROSTER_REASON],
    ["flag closed", { due: [alertRow()], flag: { status: "resolved", baseline_words: 100, deliverable_id: "task-1" } }, /closed before it went out/],
    ["work moved", { due: [alertRow()], deliverable: { status: "in-progress", current_words: 450, visible_to_student: true } }, /made progress/],
    ["parent off", { due: [alertRow()], guardian: { alerts_enabled: false } }, /no longer receives alerts/],
    ["tasks hidden", { due: [alertRow()], prefs: { copy_parents: true, copy_student: false, parents_get_tasks: false } }, /tasks and overdue work/],
  ];
  for (const [label, world, reason] of cases) {
    const r = await run(world);
    assert.equal(r.updates[1].values?.status, "cancelled", label);
    if (typeof reason === "string") assert.equal(r.updates[1].values?.suppressed_reason, reason, label);
    else assert.match(String(r.updates[1].values?.suppressed_reason), reason, label);
    // Conditional on the row as read, so a transfer's cancel or the counselor's change isn't overwritten.
    assert.deepEqual(r.updates[1].filters.slice(0, 2), [["eq", "id", "alert-1"], ["eq", "status", "queued"]], label);
    assert.equal(r.delivered.length, 0, label);
    assert.equal(r.tally.cancelled, 1, label);
  }
});

test("a flag the student acknowledged still reaches the parents", async () => {
  const r = await run({ due: [alertRow()], flag: { status: "acknowledged", baseline_words: 100, deliverable_id: "task-1" } });
  assert.equal(r.delivered.length, 1);
});

test("parents switched off since: the guardian is dropped and the copied student still gets it", async () => {
  const r = await run({ due: [alertRow({ trigger: "manual", red_flag_id: null, copy_student: true })], prefs: { copy_parents: false, copy_student: true } });
  assert.equal(r.delivered.length, 1);
  assert.equal(r.delivered[0].alert.guardian_id, null);
  assert.equal(r.delivered[0].alert.copy_student, true);
});

test("a read that errors holds the row: nothing written to it, nothing sent", async () => {
  for (const table of ["accountability_settings", "profiles", "red_flags", "guardians", "student_alert_prefs", "student_messages"]) {
    const r = await run({ due: [alertRow()], readError: table });
    // profiles: the approval read fails first and holds the whole run.
    assert.equal(r.updates.length, 1, table); // only the expiry
    assert.equal(r.delivered.length, 0, table);
    assert.equal(r.tally.held, 1, table);
  }
});

test("over the day's cap: the claim is given back with an hour's wait, nothing sent", async () => {
  const r = await run({ due: [alertRow()] }, { underCap: false });
  const claimAt = new Date(NOW.getTime() + d.CLAIM_MS).toISOString();
  const back = r.updates[2];
  assert.deepEqual(back.values, { status: "queued", scheduled_for: new Date(NOW.getTime() + d.RETRY_MS).toISOString() });
  assert.deepEqual(back.filters, [
    ["eq", "id", "alert-1"],
    ["eq", "status", "queued"],
    ["eq", "scheduled_for", claimAt],
  ]);
  assert.equal(r.delivered.length, 0);
  assert.equal(r.tally.held, 1);
});

test("a provider failure is tried again an hour later on the same claim; the third failed round is final", async () => {
  const claimAt = new Date(NOW.getTime() + d.CLAIM_MS).toISOString();
  const first = await run({ due: [alertRow()] }, { result: PROVIDER_DOWN });
  const again = first.updates[2];
  assert.equal(again.values?.status, "queued");
  assert.equal(again.values?.scheduled_for, new Date(NOW.getTime() + d.RETRY_MS).toISOString());
  assert.match(String(again.values?.suppressed_reason), /^Delivery failed \(Resend returned 500\)/);
  assert.deepEqual(again.filters, [
    ["eq", "id", "alert-1"],
    ["eq", "status", "queued"],
    ["eq", "scheduled_for", claimAt],
  ]);
  assert.equal(first.tally.retrying, 1);

  const last = await run({ due: [alertRow({ scheduled_for: "2026-11-28T16:30:00+00:00" })], priorDeliveries: 2 }, { result: PROVIDER_DOWN });
  assert.deepEqual(last.updates[2].values, {
    status: "failed",
    scheduled_for: null,
    suppressed_reason: "Not sent: delivery failed 3 times (Resend returned 500)",
  });
  assert.equal(last.tally.failed, 1);
});

// ---- The email ---------------------------------------------------------------------------------------------------

test("deliverParentAlert sends each email with the alert's stable idempotency key, and leaves the row to the dispatcher", async () => {
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    sent.push({ url: String(url), headers: init.headers });
    return new Response(JSON.stringify({ id: "re_123" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as never;
  try {
    const f = fakeSvc({ due: [], guardian: { id: "guardian-1", email: "parent@family.test", phone: null } });
    // The student's profile read: their name only (not copied).
    const db = {
      from: (table: string) =>
        table === "guardians"
          ? (f.svc as { from: (t: string) => unknown }).from("guardians")
          : { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: "student-1", full_name: "Maya Chen", email: "maya@student.test", phone: null }, error: null }) }) }) },
    };
    const result = await deliverParentAlert(
      { db: db as never },
      { id: "alert-1", student_id: "student-1", guardian_id: "guardian-1", copy_student: false, subject: "Action needed", body: "Hi", action_items: [], channel: "email" },
      log,
      { id: "counselor-1", name: "Dana Reyes", email: "dana@practice.test" },
      { recordStatus: false }
    );
    assert.equal(result.status, "sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "http://resend.test/emails");
    assert.equal(sent[0].headers["Idempotency-Key"], "parent-alert:alert-1:guardian:guardian-1");
    // recordStatus: false leaves the row alone (no update through the client).
    assert.equal(f.calls.filter((c) => c.op === "update").length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
