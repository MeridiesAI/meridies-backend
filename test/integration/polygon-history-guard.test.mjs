// Strength-profile growth history is written only by the axes trigger (bug sweep 2026-11-28, D5; 20261216000006).
// A counselor used to be able to POST a history row straight through PostgREST with any recorded_at and any
// recorded_by, inventing past growth on the chart families see. Now clients hold SELECT only. The legitimate path,
// a counselor's score change through the API, still records a reading stamped now and with the counselor's id.
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const counselor = await user("d5-poly-counselor");
const student = await studentOf(counselor, "d5-poly-student");
const rowsFor = async () => Number(await sql(`select count(*) from public.polygon_axis_history where student_id = '${student.id}'`));
const backdated = async () =>
  Number(await sql(`select count(*) from public.polygon_axis_history where student_id = '${student.id}' and recorded_at < now() - interval '1 day'`));

// ---- The legitimate path: the counselor opens the polygon and changes a score ---------------------------------
const axes = await call(counselor.token, "GET", `/polygon?studentId=${student.id}`);
check("the counselor reads the polygon (axes seeded)", axes.status === 200 && Array.isArray(axes.body) && axes.body.length > 0, `${axes.status}`);
const axis = axes.body[0];
const before = (await rowsFor());
const patch = await call(counselor.token, "PATCH", `/polygon/axes/${axis.id}`, { manualScore: 42 });
check("the counselor's score change works (200)", patch.status === 200 && patch.body.manualScore === 42, `${patch.status} ${JSON.stringify(patch.body)}`);
check("...and the trigger recorded exactly one new reading", (await rowsFor()) === before + 1, `${before} -> ${(await rowsFor())}`);
const latest = await sql(`select recorded_by || ' ' || (recorded_at > now() - interval '5 minutes') || ' ' || score
  from public.polygon_axis_history where student_id = '${student.id}' and axis_key = '${axis.key}' order by recorded_at desc limit 1`);
check("...stamped now, by the counselor, with the new score", latest === `${counselor.id} true 42.00`, latest);

const hist = await call(counselor.token, "GET", `/polygon/history?studentId=${student.id}`);
check("the counselor's history read works", hist.status === 200 && hist.body.readings.some((r) => r.axisKey === axis.key && r.score === 42), `${hist.status}`);
const own = await rest(student.token, "GET", `/rest/v1/polygon_axis_history?student_id=eq.${student.id}&select=id`);
check("the student still reads their own growth straight through PostgREST", own.status === 200 && own.body.length === (await rowsFor()), `${own.status} ${JSON.stringify(own.body).slice(0, 120)}`);

// ---- The API: no route takes a recorded_at or recorded_by ------------------------------------------------------
const forgedApi = await call(counselor.token, "PATCH", `/polygon/axes/${axis.id}`, { manualScore: 10, recordedAt: "2025-01-01T00:00:00Z" });
check("the API refuses a backdate field on a score change (400)", forgedApi.status === 400, `${forgedApi.status}`);

// ---- The attack, straight through PostgREST -------------------------------------------------------------------
const yearAgo = new Date(Date.now() - 365 * 864e5).toISOString();
const forged = (by) => ({
  student_id: student.id, axis_key: axis.key, label: "Forged", score: 2, max_score: 100,
  recorded_at: yearAgo, recorded_by: by,
});
const count0 = (await rowsFor());
for (const [who, actor, by] of [["the counselor", counselor, student.id], ["the counselor (as themselves)", counselor, counselor.id], ["the student", student, student.id]]) {
  const r = await rest(actor.token, "POST", "/rest/v1/polygon_axis_history", forged(by), { Prefer: "return=representation" });
  check(`PostgREST: ${who}'s backdated insert is refused`, r.status >= 400, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}
check("...and no row was added", (await rowsFor()) === count0 && (await backdated()) === 0, `${count0} -> ${(await rowsFor())}, backdated ${(await backdated())}`);

// UPDATE and DELETE: no tidying the past either.
const rowId = await sql(`select id from public.polygon_axis_history where student_id = '${student.id}' order by recorded_at desc limit 1`);
const snapshot = async () => sql(`select score || ' ' || recorded_at from public.polygon_axis_history where id = '${rowId}'`);
const was = (await snapshot());
for (const actor of [counselor, student]) {
  const up = await rest(actor.token, "PATCH", `/rest/v1/polygon_axis_history?id=eq.${rowId}`, { score: 99, recorded_at: yearAgo }, { Prefer: "return=representation" });
  check("PostgREST: an update of a reading is refused", up.status >= 400 || (Array.isArray(up.body) && up.body.length === 0), `${up.status}`);
  const del = await rest(actor.token, "DELETE", `/rest/v1/polygon_axis_history?id=eq.${rowId}`, undefined, { Prefer: "return=representation" });
  check("PostgREST: a delete of a reading is refused", del.status >= 400 || (Array.isArray(del.body) && del.body.length === 0), `${del.status}`);
}
check("...and the reading is untouched", (await snapshot()) === was, `${was} -> ${(await snapshot())}`);

// The database itself: no write grant or insert policy is left for clients.
const grants = await sql(`select string_agg(grantee || ':' || privilege_type, ',' order by grantee, privilege_type)
  from information_schema.role_table_grants
  where table_schema = 'public' and table_name = 'polygon_axis_history' and grantee in ('anon', 'authenticated')
    and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')`);
check("anon and authenticated hold no write privilege", grants === "", grants);
const policies = await sql(`select count(*) from pg_policies where schemaname = 'public' and tablename = 'polygon_axis_history' and cmd <> 'SELECT' and policyname <> 'approval_gate'`);
check("no client write policy remains", policies === "0", policies);

// A further score change still records (the trigger is unaffected by the revokes).
const again = await call(counselor.token, "PATCH", `/polygon/axes/${axis.id}`, { manualScore: 55 });
check("a second score change still records a reading", again.status === 200 && (await rowsFor()) === count0 + 1, `${again.status} ${(await rowsFor())}`);
