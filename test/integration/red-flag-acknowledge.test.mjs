// Red flags: only a counselor changes a flag's status through the API (bug sweep 2026-11-28, A8). A student's
// "acknowledged" used to switch off the parent alert their counselor set up, because the sweep escalates only open
// flags; "acknowledged" stays the counselor's "seen it, don't escalate". Real API, real database (RLS and the
// red_flags guard trigger included). test/unit/red-flag-acknowledge.test.ts has the same rules on a fake database.
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const counselor = await user("ack-guard-counselor");
const student = await studentOf(counselor, "ack-guard-student");
const otherStudent = await studentOf(counselor, "ack-guard-other");
// A parent who gets alerts, so a due open flag escalates on the counselor's next sweep.
await sql(`insert into public.guardians (student_id, full_name, email, alerts_enabled, is_primary)
  values ('${student.id}', 'Ack Guard Parent', 'ack-guard-parent-${Date.now()}@test.local', true, true)`);

const dueFlag = (title) =>
  sql(`with f as (insert into public.red_flags (student_id, title, message, trigger, issued_by, issued_by_id, escalate_at)
    values ('${student.id}', '${title}', 'No progress in 9 days', 'manual', 'counselor', '${counselor.id}', now() - interval '1 hour')
    returning id) select id from f`);
const stateOf = (id) => sql(`select status || ' ' || (acknowledged_at is not null) from public.red_flags where id = '${id}'`);
const alertsFor = async (id) => Number(await sql(`select count(*) from public.parent_alerts where red_flag_id = '${id}'`));

const studentTried = await dueFlag("ACK-GUARD student tried");
const counselorAcked = await dueFlag("ACK-GUARD counselor acknowledged");

// ---- A student: refused, and the flag is untouched -------------------------------------------------------------
for (const status of ["acknowledged", "resolved", "cancelled"]) {
  const r = await call(student.token, "PATCH", `/accountability/red-flags/${studentTried}`, { status });
  check(`a student's "${status}" is refused (403)`, r.status === 403, `${r.status} ${JSON.stringify(r.body)}`);
}
check("...and their flag is still open and unstamped", (await stateOf(studentTried)) === "open false", await stateOf(studentTried));
const other = await call(otherStudent.token, "PATCH", `/accountability/red-flags/${studentTried}`, { status: "acknowledged" });
check("another student is refused the same way (403)", other.status === 403, String(other.status));

// ---- ...and not straight through PostgREST either (20261205000001: no student UPDATE policy, the guard refuses) ----
for (const status of ["acknowledged", "resolved", "cancelled"]) {
  const r = await rest(student.token, "PATCH", `/rest/v1/red_flags?id=eq.${studentTried}`, { status }, { Prefer: "return=representation" });
  const unchanged = (await stateOf(studentTried)) === "open false";
  check(
    `PostgREST: the student's own "${status}" changes nothing`,
    unchanged && (r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0)),
    `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`
  );
}

// ---- The counselor: exactly as before -------------------------------------------------------------------------
const ack = await call(counselor.token, "PATCH", `/accountability/red-flags/${counselorAcked}`, { status: "acknowledged" });
check(
  "the counselor's acknowledge still works (200, acknowledged, stamped)",
  ack.status === 200 && ack.body.status === "acknowledged" && Boolean(ack.body.acknowledged_at),
  `${ack.status} ${JSON.stringify(ack.body)}`
);

// ---- The sweep: the flag the student tried still escalates; the one the counselor acknowledged doesn't ---------
const sweep = await call(counselor.token, "POST", "/accountability/sweep");
check("the counselor's sweep ran", sweep.status === 200, `${sweep.status} ${JSON.stringify(sweep.body)}`);
check("the flag the student tried to acknowledge was escalated", (await stateOf(studentTried)).startsWith("escalated"), await stateOf(studentTried));
check("...with one parent alert for it", (await alertsFor(studentTried)) === 1);
check("the flag the counselor acknowledged was not", (await stateOf(counselorAcked)) === "acknowledged true", await stateOf(counselorAcked));
check("...and has no parent alert", (await alertsFor(counselorAcked)) === 0);
