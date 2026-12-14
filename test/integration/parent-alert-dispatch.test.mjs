// Parent alerts the escalation sweep and quiet hours leave for later are sent by the dispatch cron
// (POST /communication/internal/dispatch, lib/parentAlertDispatch.ts; bug sweep 2026-11-28, J1). Against the running
// API and database, with Mailpit:
//  - an escalation the sweep queued (automatic sending on) is left alone for the grace period, then reaches the parent
//    exactly once;
//  - a manual alert held for quiet hours goes once its send time has come;
//  - an alert written more than 48 hours ago is cancelled with the reason and never sent, however it was left;
//  - with automatic sending off the sweep's alert waits for the counselor: no send time, never sent, never expired;
//  - a second run sends nothing more.
// Needs an API with the service role key, CRON_SECRET and DEV_MAIL_URL pointing at Mailpit (MAILPIT_URL here).
// Fixtures are tagged `b1pad`.
import { API, CLIENT, CRON_SECRET, call, check, sql, user as baseUser } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
const TAG = `b1pad-${Date.now()}`;
const user = (tag, role, opts) => baseUser(`${TAG}-${tag}`, role, opts);
const EXPIRED = "Not sent: it waited more than 48 hours, so it was cancelled rather than sent late";
const WAITS = "Waiting for you: automatic parent alerts are off, so this one isn't sent on its own";

/** The dispatch cron; another suite's run may hold the parent-alert lease or the route's limit, so try a few times. */
async function dispatch() {
  for (let i = 0; ; i++) {
    const r = await fetch(`${API}/communication/internal/dispatch`, { method: "POST", headers: { ...CLIENT, Authorization: `Bearer ${CRON_SECRET}` } });
    const body = await r.json().catch(() => ({}));
    const busy = r.status === 429 || (r.status === 200 && body.parentAlerts?.reason === "locked");
    if (!busy || i >= 20) return { status: r.status, body };
    await new Promise((res) => setTimeout(res, 3000));
  }
}

/** Messages Mailpit holds for this address (the send is done when the cron answers; the index may lag a moment). */
async function mailTo(address) {
  await new Promise((res) => setTimeout(res, 1000));
  const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  return (await r.json()).messages ?? [];
}

const alert = async (id) =>
  JSON.parse(await sql(`select row_to_json(a) from (select status, scheduled_for, sent_at, suppressed_reason from public.parent_alerts where id = '${id}') a`));
const deliveries = async (id) => Number(await sql(`select count(*) from public.message_deliveries where parent_alert_id = '${id}'`));
const guardian = (student, n) =>
  sql(`with g as (insert into public.guardians (student_id, full_name, email, alerts_enabled, is_primary)
       values ('${student.id}', 'Parent ${n}', '${TAG}-parent${n}@families.test', true, true) returning id) select id from g`);
const parentEmail = (n) => `${TAG}-parent${n}@families.test`;
const settings = (c, autoSend) =>
  sql(`insert into public.accountability_settings (counselor_id, timezone, quiet_hours_start, quiet_hours_end, auto_send_parent_alerts)
       values ('${c.id}', 'UTC', null, null, ${autoSend})`);
const redFlag = (student, title) =>
  sql(`with f as (insert into public.red_flags (student_id, title, message, severity, status, escalate_at)
       values ('${student.id}', '${title}', 'No progress in 9 days', 'high', 'open', now() - interval '1 hour') returning id) select id from f`);

// ---- Fixtures ---------------------------------------------------------------------------------------------------
// A: automatic sending on. S1 has a red flag past its escalation time, and two alerts from long ago; S2 has a manual
// alert held for quiet hours whose send time has come.
const A = await user("auto");
await settings(A, true);
const S1 = await studentOf(A, `${TAG}-s1`);
const S2 = await studentOf(A, `${TAG}-s2`);
const G1 = await guardian(S1, 1);
const G2 = await guardian(S2, 2);
const flag1 = await redFlag(S1, `B1 statement stalled ${TAG}`);

// B: automatic sending off. S3's red flag escalates into an alert that waits for B.
const B = await user("manual");
await settings(B, false);
const S3 = await studentOf(B, `${TAG}-s3`);
const G3 = await guardian(S3, 3);
const flag3 = await redFlag(S3, `B1 essay stalled ${TAG}`);

// ---- The sweep writes the alerts ------------------------------------------------------------------------------------
const sweepA = await call(A.token, "POST", "/accountability/sweep");
check("A's sweep escalates S1's flag", sweepA.status === 200 && sweepA.body.escalated === 1, JSON.stringify(sweepA.body));
const a1 = await sql(`select id from public.parent_alerts where red_flag_id = '${flag1}'`);
const a1Row = await alert(a1);
check("...queued to go now (automatic sending on, no quiet hours)", a1Row?.status === "queued" && a1Row.scheduled_for === null, JSON.stringify(a1Row));

const sweepB = await call(B.token, "POST", "/accountability/sweep");
check("B's sweep escalates S3's flag", sweepB.status === 200 && sweepB.body.escalated === 1, JSON.stringify(sweepB.body));
const a3 = await sql(`select id from public.parent_alerts where red_flag_id = '${flag3}'`);
const a3Row = await alert(a3);
check(
  "...and, automatic sending off, writes it with no send time: it waits for the counselor",
  a3Row?.status === "scheduled" && a3Row.scheduled_for === null && a3Row.suppressed_reason === WAITS,
  JSON.stringify(a3Row)
);

// ---- A queued alert younger than the grace period belongs to the request that wrote it --------------------------------
const early = await dispatch();
check("the dispatch cron runs the parent-alert dispatcher", early.status === 200 && early.body.parentAlerts?.ran === true, JSON.stringify(early.body.parentAlerts));
check("...and leaves a queued alert under 10 minutes old alone", (await alert(a1))?.status === "queued" && (await mailTo(parentEmail(1))).length === 0);

// ---- Due now, and the old ones ------------------------------------------------------------------------------------
await sql(`update public.parent_alerts set created_at = now() - interval '15 minutes' where id = '${a1}'`);
// The weeks of alerts this bug left behind: never sent when the fix ships.
const oldQueued = await sql(`with a as (insert into public.parent_alerts (student_id, guardian_id, counselor_id, trigger, subject, body, status, created_at)
  values ('${S1.id}', '${G1}', '${A.id}', 'escalation', 'B1 old queued ${TAG}', 'Old', 'queued', now() - interval '3 days') returning id) select id from a`);
const oldScheduled = await sql(`with a as (insert into public.parent_alerts (student_id, guardian_id, counselor_id, trigger, subject, body, status, scheduled_for, created_at)
  values ('${S2.id}', '${G2}', '${A.id}', 'manual', 'B1 old scheduled ${TAG}', 'Old', 'scheduled', now() - interval '4 days', now() - interval '5 days') returning id) select id from a`);
const oldWaiting = await sql(`with a as (insert into public.parent_alerts (student_id, guardian_id, counselor_id, trigger, subject, body, status, suppressed_reason, created_at)
  values ('${S3.id}', '${G3}', '${B.id}', 'escalation', 'B1 old waiting ${TAG}', 'Old', 'scheduled', '${WAITS.replace(/'/g, "''")}', now() - interval '3 days') returning id) select id from a`);
const held = await sql(`with a as (insert into public.parent_alerts (student_id, guardian_id, counselor_id, trigger, subject, body, status, scheduled_for, created_at)
  values ('${S2.id}', '${G2}', '${A.id}', 'manual', 'B1 held ${TAG}', 'Held for quiet hours', 'scheduled', now() - interval '5 minutes', now() - interval '9 hours') returning id) select id from a`);

// Other suites call the same cron in parallel, so any run may be the one that handles these rows: the checks below
// read the rows and the inbox, never this run's counts.
const run = await dispatch();
check("the cron answers and its parent-alert dispatcher ran", run.status === 200 && run.body.parentAlerts?.ran === true, JSON.stringify(run.body.parentAlerts));

const sent1 = await alert(a1);
check("S1's escalation is sent", sent1?.status === "sent" && sent1.sent_at !== null && sent1.scheduled_for === null, JSON.stringify(sent1));
const mail1 = await mailTo(parentEmail(1));
check("...exactly one email reached S1's parent, and it is the escalation", mail1.length === 1 && mail1[0].Subject === `Action needed: B1 statement stalled ${TAG}`, JSON.stringify(mail1.map((m) => m.Subject)));
check("...from the counselor", String(mail1[0]?.From?.Name ?? "").includes(`${TAG}-auto`), JSON.stringify(mail1[0]?.From));
check("...one delivery row", (await deliveries(a1)) === 1);

const sentHeld = await alert(held);
check("the held manual alert goes once its send time came", sentHeld?.status === "sent", JSON.stringify(sentHeld));
const mail2 = await mailTo(parentEmail(2));
check("...exactly one email reached S2's parent, the held alert", mail2.length === 1 && mail2[0].Subject === `B1 held ${TAG}`, JSON.stringify(mail2.map((m) => m.Subject)));

for (const [label, id] of [["queued", oldQueued], ["scheduled", oldScheduled]]) {
  const row = await alert(id);
  check(`an old ${label} alert is cancelled with the reason, never sent`, row?.status === "cancelled" && row.suppressed_reason === EXPIRED && row.sent_at === null, JSON.stringify(row));
  check(`...nothing was delivered for the old ${label} alert`, (await deliveries(id)) === 0);
}

const waiting = await alert(a3);
check("B's alert still waits for the counselor", waiting?.status === "scheduled" && waiting.scheduled_for === null && waiting.suppressed_reason === WAITS, JSON.stringify(waiting));
check("...and nothing reached S3's parent", (await mailTo(parentEmail(3))).length === 0 && (await deliveries(a3)) === 0);
const ow = await alert(oldWaiting);
check(
  "an old alert waiting for the counselor is left as it is (never sent from here, so never expired)",
  ow?.status === "scheduled" && ow.scheduled_for === null && ow.suppressed_reason === WAITS && (await deliveries(oldWaiting)) === 0,
  JSON.stringify(ow)
);

// ---- A second run sends nothing more ------------------------------------------------------------------------------
const again = await dispatch();
check("a second run answers", again.status === 200, String(again.status));
check(
  "...and sends nothing more",
  (await mailTo(parentEmail(1))).length === 1 && (await mailTo(parentEmail(2))).length === 1 && (await deliveries(a1)) === 1 && (await deliveries(held)) === 1
);
