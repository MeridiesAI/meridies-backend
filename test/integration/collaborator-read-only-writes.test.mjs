// Read-only collaborators write nothing on the counselor-only tables (bug sweep 2026-11-28, D3; migration
// 20261216000002). A counselor a student is shared with at access 'read' could, straight through PostgREST, forge a
// shared meeting note "from" the primary counselor, file a 'sent' family report, switch the family's messages off,
// raise red flags, set the private status, overwrite the private note, insert parent alerts, and so on. Now: the API
// refuses them (403, as before), PostgREST refuses or changes nothing, they still READ everything they read before,
// and the primary counselor and a 'write' collaborator keep writing. Not here: student_learning_support (D2).
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const primary = await user("d3-primary");
const student = await studentOf(primary, "d3-student");
const reader = await user("d3-read-collab");
const writer = await user("d3-write-collab");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values
  ('${student.id}', '${reader.id}', 'read'), ('${student.id}', '${writer.id}', 'write')`);

const S = student.id;
const count = async (q) => Number(await sql(q));
const refused = (r) => r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0);
const post = (who, table, row, prefer = "return=representation") =>
  rest(who.token, "POST", `/rest/v1/${table}`, row, { Prefer: prefer });

// Rows the primary counselor owns, for UPDATE / DELETE attempts.
const noteId = await sql(`with x as (insert into public.meeting_notes (student_id, counselor_id, title, visibility)
  values ('${S}', '${primary.id}', 'D3 real note', 'private') returning id) select id from x`);
const flagId = await sql(`with x as (insert into public.red_flags (student_id, title, message, trigger, issued_by, issued_by_id)
  values ('${S}', 'D3 real flag', 'real', 'manual', 'counselor', '${primary.id}') returning id) select id from x`);
await sql(`insert into public.student_alert_prefs (student_id, copy_parents) values ('${S}', true)
  on conflict (student_id) do update set copy_parents = true`);
await sql(`insert into public.student_private_notes (student_id, body) values ('${S}', 'primary note')
  on conflict (student_id) do update set body = 'primary note'`);
await sql(`insert into public.student_status_overrides (student_id, status) values ('${S}', 'on-track')
  on conflict (student_id) do update set status = 'on-track'`);
const alertId = await sql(`with x as (insert into public.parent_alerts (student_id, counselor_id, trigger, subject, body, copy_student, status)
  values ('${S}', '${primary.id}', 'manual', 'D3 real alert', 'b', true, 'cancelled') returning id) select id from x`);

// ---- The API: a read-only collaborator is refused (unchanged; this was already right) ---------------------------
// Today the API answers EVERY collaborator 404 "not on your roster" (profiles RLS hides the student's row from a
// collaborator, lib/guards.ts studentAccess), and a read-only one 403 once that changes: either is a refusal.
const apiRefused = (r) => r.status === 403 || r.status === 404;
{
  const r1 = await call(reader.token, "POST", "/notes", { studentId: S, title: "D3 api forged", visibility: "shared" });
  check("API: read collaborator's shared note is refused (403/404)", apiRefused(r1), `${r1.status}`);
  const r2 = await call(reader.token, "PUT", `/communication/${S}/prefs`, { channel: "email" });
  check("API: read collaborator's composer prefs are refused (403/404)", apiRefused(r2), `${r2.status}`);
  const r3 = await call(reader.token, "PUT", `/student-page/${S}/note`, { body: "overwritten" });
  check("API: read collaborator's private note is refused (403/404)", apiRefused(r3), `${r3.status}`);
  const r4 = await call(reader.token, "PUT", `/students/${S}/status`, { status: "at-risk" });
  check("API: read collaborator's status override is refused (403/404)", apiRefused(r4), `${r4.status}`);
}

// ---- PostgREST as the read-only collaborator: every insert refused ----------------------------------------------
const inserts = [
  ["meeting_notes", { student_id: S, counselor_id: primary.id, title: "D3 forged", visibility: "shared" }],
  ["meeting_notes (own counselor_id)", { student_id: S, counselor_id: reader.id, title: "D3 forged own", visibility: "shared" }, "meeting_notes"],
  ["family_reports", { student_id: S, counselor_id: primary.id, title: "D3 forged report", status: "sent" }],
  ["narrative_flags", { student_id: S, title: "D3 forged flag", shared_with_student: true }],
  ["red_flags", { student_id: S, title: "D3 forged red", message: "m", trigger: "manual" }],
  ["parent_alerts", { student_id: S, counselor_id: reader.id, trigger: "manual", subject: "D3", body: "b", copy_student: true, status: "sent" }],
  ["opportunity_matches", { student_id: S, name: "D3 forged opp", status: "sent" }],
  ["student_status_overrides", { student_id: S, status: "at-risk" }, null, "resolution=merge-duplicates,return=representation"],
  ["student_private_notes", { student_id: S, body: "overwritten" }, null, "resolution=merge-duplicates,return=representation"],
  ["student_alert_prefs", { student_id: S, copy_parents: false }, null, "resolution=merge-duplicates,return=representation"],
  ["alumni_records", { student_id: S, counselor_id: reader.id, cycle: "2026" }],
  ["calendar_events (shared)", { owner_id: reader.id, student_id: S, title: "D3 forged event", on_date: "2027-01-05", shared_with_student: true }, "calendar_events"],
];
for (const [label, row, table, prefer] of inserts) {
  const r = await post(reader, table ?? label, row, prefer);
  check(`PostgREST: read collaborator's ${label} insert/upsert is refused`, r.status >= 400, `${r.status} ${JSON.stringify(r.body).slice(0, 140)}`);
}
check("...no forged meeting note exists", (await count(`select count(*) from public.meeting_notes where student_id='${S}' and title like 'D3 forged%'`)) === 0);
check("...the student sees no forged note", !(await rest(student.token, "GET", `/rest/v1/meeting_notes?student_id=eq.${S}&select=title`)).body.some?.((n) => n.title.startsWith("D3 forged")));
check("...no forged family report", (await count(`select count(*) from public.family_reports where student_id='${S}' and title='D3 forged report'`)) === 0);
check("...copy_parents still on", (await sql(`select copy_parents from public.student_alert_prefs where student_id='${S}'`)) === "t");
check("...private note unchanged", (await sql(`select body from public.student_private_notes where student_id='${S}'`)) === "primary note");
check("...status override unchanged", (await sql(`select status from public.student_status_overrides where student_id='${S}'`)) === "on-track");
check("...no forged parent alert", (await count(`select count(*) from public.parent_alerts where student_id='${S}' and subject='D3'`)) === 0);

// ---- ...and every UPDATE / DELETE changes nothing ---------------------------------------------------------------
const patches = [
  ["meeting_notes", noteId, { visibility: "shared", title: "D3 rewritten" }],
  ["red_flags", flagId, { status: "cancelled" }],
  ["parent_alerts", alertId, { status: "queued" }],
];
for (const [table, id, patch] of patches) {
  const r = await rest(reader.token, "PATCH", `/rest/v1/${table}?id=eq.${id}`, patch, { Prefer: "return=representation" });
  check(`PostgREST: read collaborator's ${table} update changes nothing`, refused(r), `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
}
for (const [table, filter] of [["student_alert_prefs", `student_id=eq.${S}`], ["student_private_notes", `student_id=eq.${S}`], ["student_status_overrides", `student_id=eq.${S}`]]) {
  const r = await rest(reader.token, "PATCH", `/rest/v1/${table}?${filter}`, table === "student_alert_prefs" ? { copy_parents: false } : table === "student_private_notes" ? { body: "x" } : { status: "at-risk" }, { Prefer: "return=representation" });
  check(`PostgREST: read collaborator's ${table} update changes nothing`, refused(r), `${r.status}`);
}
for (const [table, id] of [["meeting_notes", noteId], ["red_flags", flagId], ["parent_alerts", alertId]]) {
  const r = await rest(reader.token, "DELETE", `/rest/v1/${table}?id=eq.${id}`, undefined, { Prefer: "return=representation" });
  check(`PostgREST: read collaborator's ${table} delete removes nothing`, refused(r), `${r.status}`);
}
check("...the real note is still private and untouched", (await sql(`select visibility || '|' || title from public.meeting_notes where id='${noteId}'`)) === "private|D3 real note");
check("...the real flag is still open", (await sql(`select status from public.red_flags where id='${flagId}'`)) === "open");
check("...the real alert is still there and cancelled", (await sql(`select status from public.parent_alerts where id='${alertId}'`)) === "cancelled");
check("...copy_parents still on after the PATCH", (await sql(`select copy_parents from public.student_alert_prefs where student_id='${S}'`)) === "t");

// ---- The read-only collaborator still READS what they read before ------------------------------------------------
for (const table of ["meeting_notes", "red_flags", "parent_alerts", "student_alert_prefs", "student_private_notes", "student_status_overrides"]) {
  const r = await rest(reader.token, "GET", `/rest/v1/${table}?student_id=eq.${S}&select=student_id`);
  check(`read collaborator still reads ${table}`, r.status === 200 && Array.isArray(r.body) && r.body.length >= 1, `${r.status} ${JSON.stringify(r.body).slice(0, 100)}`);
}
{
  const r = await post(reader, "calendar_events", { owner_id: reader.id, student_id: S, title: "D3 private reminder", on_date: "2027-01-06", shared_with_student: false });
  check("read collaborator may still keep a PRIVATE calendar event about the student", r.status === 201, `${r.status} ${JSON.stringify(r.body).slice(0, 140)}`);
  const id = r.body?.[0]?.id;
  if (id) {
    const u = await rest(reader.token, "PATCH", `/rest/v1/calendar_events?id=eq.${id}`, { shared_with_student: true }, { Prefer: "return=representation" });
    check("...but can't flip it to shared with the student", u.status >= 400, `${u.status}`);
  }
}

// ---- The legitimate writers: the primary counselor and a 'write' collaborator ------------------------------------
{
  const n = await call(primary.token, "POST", "/notes", { studentId: S, title: "D3 primary note", visibility: "shared" });
  check("API: the primary counselor still writes a shared note (201)", n.status === 201, `${n.status} ${JSON.stringify(n.body).slice(0, 140)}`);
  const p = await call(primary.token, "PUT", `/communication/${S}/prefs`, { channel: "email" });
  check("API: the primary counselor still saves composer prefs", p.status === 200, `${p.status} ${JSON.stringify(p.body).slice(0, 140)}`);
  const pn = await call(primary.token, "PUT", `/student-page/${S}/note`, { body: "primary note 2" });
  check("API: the primary counselor still saves the private note", pn.status === 200 && pn.body.body === "primary note 2", `${pn.status}`);
  const st = await call(primary.token, "PUT", `/students/${S}/status`, { status: "at-risk" });
  check("API: the primary counselor still sets the status", st.status === 200, `${st.status} ${JSON.stringify(st.body).slice(0, 140)}`);
  const ack = await call(primary.token, "PATCH", `/accountability/red-flags/${flagId}`, { status: "acknowledged" });
  check("API: the primary counselor still acknowledges a red flag", ack.status === 200, `${ack.status} ${JSON.stringify(ack.body).slice(0, 140)}`);
}
{
  const r = await post(writer, "red_flags", { student_id: S, title: "D3 writer flag", message: "m", trigger: "manual" });
  check("PostgREST: a write collaborator still raises a red flag", r.status === 201, `${r.status} ${JSON.stringify(r.body).slice(0, 140)}`);
  const wn = await post(writer, "meeting_notes", { student_id: S, counselor_id: writer.id, title: "D3 writer note", visibility: "private" });
  check("PostgREST: a write collaborator still writes a note as themselves", wn.status === 201, `${wn.status} ${JSON.stringify(wn.body).slice(0, 140)}`);
  const wp = await post(writer, "student_private_notes", { student_id: S, body: "writer note" }, "resolution=merge-duplicates,return=representation");
  check("PostgREST: a write collaborator still saves the private note", wp.status === 201 || wp.status === 200, `${wp.status} ${JSON.stringify(wp.body).slice(0, 140)}`);
  const wa = await post(writer, "student_alert_prefs", { student_id: S, copy_parents: true }, "resolution=merge-duplicates,return=representation");
  check("PostgREST: a write collaborator still saves alert prefs", wa.status === 201 || wa.status === 200, `${wa.status} ${JSON.stringify(wa.body).slice(0, 140)}`);
  const f = await post(primary, "family_reports", { student_id: S, counselor_id: primary.id, title: "D3 primary report", status: "draft" });
  check("PostgREST: the primary counselor still files a family report as themselves", f.status === 201, `${f.status}`);
  const forged = await post(writer, "meeting_notes", { student_id: S, counselor_id: primary.id, title: "D3 writer as primary", visibility: "shared" });
  check("PostgREST: a write collaborator can't sign a note as the primary counselor", forged.status >= 400, `${forged.status}`);
  const ev = await post(writer, "calendar_events", { owner_id: writer.id, student_id: S, title: "D3 shared event", on_date: "2027-01-07", shared_with_student: true });
  check("PostgREST: a write collaborator still shares a calendar event with the student", ev.status === 201, `${ev.status} ${JSON.stringify(ev.body).slice(0, 140)}`);
  const studentForged = await post(student, "meeting_notes", { student_id: S, counselor_id: student.id, title: "D3 by student", visibility: "shared" });
  check("PostgREST: the student still can't write a meeting note", studentForged.status >= 400, `${studentForged.status}`);
}
