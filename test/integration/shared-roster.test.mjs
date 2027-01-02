// The firm's shared roster (migration 20270102020000; /firms/mine/shared-roster, GET /management/firm-roster[/:id]):
// off, nothing changes; on, a colleague opens the fixed view of a student and nothing else, anywhere.
//
//   firm F: owner O, admin Ad, consultants C and D, assistant As, pending P. Firm G: X. S works alone.
//   C's roster: c1 (every private table filled), c2, cArch (archived), cAlum (an alum). D's: d1. P's: p1. X's: x1.
import { call, check, rest, sql, user } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const O = await user("sr-owner");
const Ad = await user("sr-admin");
const C = await user("sr-c");
const D = await user("sr-d");
const As = await user("sr-assistant");
const P = await user("sr-pending", "counselor", { approved: false });
const X = await user("sr-x");
const S = await user("sr-solo");
const firm = await firmWith(O, [Ad, C, D, As, P]);
await sql(`update public.firm_members set seat_role = 'admin' where firm_id = '${firm}' and profile_id = '${Ad.id}'`);
await sql(`update public.firm_members set seat_role = 'assistant' where firm_id = '${firm}' and profile_id = '${As.id}'`);
const otherFirm = await firmWith(X);

const c1 = await studentOf(C, "sr-c1");
const c2 = await studentOf(C, "sr-c2");
const cArch = await studentOf(C, "sr-carch");
const cAlum = await studentOf(C, "sr-calum");
const d1 = await studentOf(D, "sr-d1");
const p1 = await studentOf(P, "sr-p1");
const x1 = await studentOf(X, "sr-x1");
const parent = await user("sr-parent", "student");
await sql(`update public.profiles set role = 'parent' where id = '${parent.id}'`);
await sql(`update public.profiles set archived_at = now() where id = '${cArch.id}'`);
await sql(`insert into public.alumni_records (student_id, counselor_id, cycle) values ('${cAlum.id}', '${C.id}', '2025-2026')`);

// Everything a colleague must never see carries ZZPRIVATE; what they may see carries its own word.
const Z = "ZZPRIVATE";
const fill = async (table, row) => {
  const cols = Object.keys(row);
  const v = (x) => (x === null ? "null" : typeof x === "number" || typeof x === "boolean" ? String(x) : `'${String(x).replaceAll("'", "''")}'`);
  await sql(`insert into public.${table} (${cols.join(",")}) values (${cols.map((k) => v(row[k])).join(",")}) ${["student_personal_details", "student_academics", "student_aid_profiles"].includes(table) ? "on conflict (student_id) do update set " + cols.map((k) => `${k} = excluded.${k}`).join(",") : ""}`);
};
await sql(`update public.profiles set grad_year = '2028', high_school = 'Ridgeview High', phone = '+15550001111', profile = '{"backgroundContext":"${Z}"}'::jsonb where id = '${c1.id}'`);
const s = { student_id: c1.id };
await fill("student_personal_details", { ...s, contact_email: `${Z}@test.local`, address: Z, gender: "undisclosed", birthday: "2010-04-05", citizenship: "permanent-resident", first_gen: true, intended_majors: "{Biology}", updated_by: C.id });
await fill("student_academics", { ...s, gpa_unweighted: 3.91, gpa_scale: "4.0", class_rank_value: "5 of 300", sat_superscore: 1480, rigor_context: Z, strength_areas: `{${Z}}` });
await fill("activities", { ...s, name: "Robotics club", position: "Captain", description: "Built a drivetrain", source: "manual" });
await fill("awards", { ...s, name: "State science fair", level: "state" });
await fill("test_scores", { ...s, exam: "AP Chemistry", kind: "ap", score: "5" });
await fill("courses", { ...s, name: "AP Chemistry", type: "ap" });
await fill("student_colleges", { ...s, name: "Cornell University", round: "ED", fit: "reach", status: "in-progress", deadline: "2027-11-01", notes: Z, added_by: C.id });
await fill("essays", { ...s, title: "Common App essay", prompt: Z, body: `${Z} essay text`, status: "drafting", word_count: 410, external_url: `https://docs.example.com/${Z}` });
await fill("deliverables", { ...s, kind: "custom", title: "Finish activity list", instructions: Z, source: "counselor", visible_to_student: true, created_by: C.id });
await fill("deliverables", { ...s, kind: "custom", title: `${Z} hidden task`, source: "counselor", visible_to_student: false, created_by: C.id });
await fill("deliverables", { ...s, kind: "document", title: `${Z} intake request`, source: "counselor", visible_to_student: true, intake_request_id: "r1" });
await fill("deliverables", { ...s, kind: "aid-form", title: `${Z} aid form`, source: "counselor", visible_to_student: true, created_by: C.id });
for (const t of ["Upload your IEP", "504 plan copy", "Send tax return", "FAFSA draft", "Request accommodations"]) {
  await fill("deliverables", { ...s, kind: "document", title: `${t} ${Z}`, source: "counselor", visible_to_student: true, created_by: C.id });
}
await fill("student_private_notes", { ...s, body: Z, updated_by: C.id });
await fill("student_learning_support", { ...s, notes: Z, updated_by: C.id });
await fill("student_list_private_answers", { ...s, income_band: "75-110k", support_services: "{mental_health}", updated_by: C.id });
await fill("student_list_preferences", { ...s, home_state: "NY", updated_by: C.id });
await fill("student_aid_profiles", { ...s, special_circumstances: Z });
await fill("student_status_overrides", { ...s, status: "at-risk", note: Z, set_by: C.id });
await fill("student_messages", { ...s, counselor_id: C.id, audience: "student", channel: "email", recipients: `[{"to":"${Z}@test.local"}]`, subject: Z, body: Z, status: "cancelled" });
await fill("inbound_messages", { ...s, channel: "email", counselor_id: C.id, from_addr: `${Z}@test.local`, body: Z, provider_message_id: `sr-${c1.id}` });
await fill("meeting_notes", { ...s, counselor_id: C.id, title: Z, body: Z, visibility: "shared" });
await fill("meetings", { ...s, counselor_id: C.id, title: Z, starts_at: "2027-02-01T15:00:00Z", ends_at: "2027-02-01T16:00:00Z" });
await fill("guardians", { ...s, full_name: Z, email: `${Z.toLowerCase()}@test.local`, relationship: "Mother" });
await fill("documents", { ...s, owner_id: C.id, uploaded_by: C.id, storage_path: `${C.id}/${Z}.pdf`, filename: `${Z}.pdf`, kind: "recommendation-letter", ferpa_waived: true });
await fill("award_letters", { ...s, school_name: Z });
await fill("red_flags", { ...s, title: Z, message: Z });
await fill("family_reports", { ...s, counselor_id: C.id, title: Z, body: Z });
await fill("student_calendar_events", { ...s, title: Z, on_date: "2027-02-02" });
await fill("deadlines", { ...s, title: Z, type: "document", due_date: "2027-02-03" });

const roster = (who) => call(who.token, "GET", "/management/firm-roster");
const open = (who, st) => call(who.token, "GET", `/management/firm-roster/${st.id}`);
const rpc = (who, fn, args = {}) => rest(who.token, "POST", `/rest/v1/rpc/${fn}`, args);
const flip = (who, on) => call(who.token, "PATCH", "/firms/mine/shared-roster", { on });
const audit = (action) => sql(`select count(*) from public.audit_log where entity_id = '${firm}' and action = '${action}'`).then(Number);

// Every table that carries a student_id, asked straight through PostgREST: how many rows about `st` this person reads.
const tables = (await sql(`select string_agg(c.relname, ',' order by c.relname) from pg_class c join pg_attribute a on a.attrelid = c.oid
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p') and a.attname = 'student_id' and not a.attisdropped
    and has_column_privilege('authenticated', c.oid, a.attnum, 'select')`)).split(",");
async function tableSweep(who, st) {
  const seen = [];
  await Promise.all(tables.map(async (t) => {
    const r = await rest(who.token, "GET", `/rest/v1/${t}?student_id=eq.${st.id}&select=student_id`);
    if (r.status !== 200 || r.body.length > 0) seen.push(`${t}:${r.status}:${r.body.length ?? ""}`);
  }));
  const p = await rest(who.token, "GET", `/rest/v1/profiles?id=eq.${st.id}&select=id`);
  if (p.status !== 200 || p.body.length > 0) seen.push("profiles");
  return seen;
}

// A Consultant's own pages: every one that gathers "my students".
const OWN_PAGES = ["/students", "/students?archived=true", "/tasks?includeComplete=true", "/work-items?includeDerived=true", "/deadlines",
  "/guardians/roster", "/files/documents", "/files/folders", "/blasts/audiences", "/notifications", "/meetings", "/accountability/overview", "/accountability/parent-alerts",
  "/accountability/red-flags", "/overview/student-summaries", "/calendar/feed?from=2027-01-15&to=2027-02-20", "/pins", "/outcomes", "/alumni",
  "/search?q=sr-c1", "/reports/flags", "/management/tasks/mine"];
async function ownPages(who) {
  const out = {};
  for (const path of OWN_PAGES) {
    const r = await call(who.token, "GET", path);
    out[path] = { status: r.status, text: JSON.stringify(r.body) };
  }
  return out;
}
const leaks = (pages) => Object.entries(pages).filter(([, r]) => r.text.includes(c1.id) || r.text.includes(Z) || r.text.includes("sr-c1-")).map(([p]) => p);

// ---------------------------------------------------------------------------
// Off (the default): nothing changes for anyone
// ---------------------------------------------------------------------------
let r = await call(C.token, "GET", "/firms/mine/shared-roster");
check("off by default, and a Consultant can't edit it", r.status === 200 && r.body.on === false && r.body.canEdit === false, JSON.stringify(r.body));
r = await call(O.token, "GET", "/firms/mine/shared-roster");
check("the owner may edit it", r.status === 200 && r.body.on === false && r.body.canEdit === true);
r = await call(S.token, "GET", "/firms/mine/shared-roster");
check("someone working alone has no switch", r.status === 200 && r.body.on === false && r.body.canEdit === false);
check("off: a Consultant is refused the roster, as before", (await roster(D)).status === 403);
r = await roster(O);
check("off: the owner's list is names only, none openable", r.status === 200 && r.body.shared === false && r.body.students.length >= 4 && r.body.students.every((x) => x.canOpen === undefined), JSON.stringify(r.body).slice(0, 200));
for (const who of [O, Ad, D, As]) check("off: nobody opens a colleague's student", (await open(who, c1)).status === 404);
r = await rpc(D, "shared_roster");
check("off: the function says only that", JSON.stringify(r.body) === '{"on" : false}' || JSON.stringify(r.body) === '{"on":false}', JSON.stringify(r.body));
check("off: the student function answers null", (await rpc(D, "shared_student", { p_student: c1.id })).body === null);
const dBefore = await ownPages(D);
check("the own-pages list is real routes", OWN_PAGES.every((p) => dBefore[p].status === 200), OWN_PAGES.filter((p) => dBefore[p].status !== 200).map((p) => `${p} ${dBefore[p].status}`).join(" "));
const cBefore = await tableSweep(C, c1);
check("the fixture is real: their own Consultant reads the private tables", ["student_private_notes", "student_learning_support", "student_messages", "meeting_notes", "guardians", "documents", "student_status_overrides", "award_letters", "inbound_messages"].every((t) => cBefore.some((x) => x.startsWith(`${t}:200`))), cBefore.join(" "));
check("off: a colleague reads no table", (await tableSweep(D, c1)).length === 0);

// ---------------------------------------------------------------------------
// Who may switch it
// ---------------------------------------------------------------------------
for (const [label, who, status] of [["a Consultant", C, 403], ["an assistant", As, 403], ["a pending Consultant", P, 403], ["a student", c1, 403], ["a parent", parent, 403], ["someone working alone", S, 404]]) {
  r = await flip(who, true);
  check(`${label} can't switch it on`, r.status === status, `${r.status} ${JSON.stringify(r.body)}`);
}
for (const who of [C, As, X, c1]) {
  await rest(who.token, "POST", "/rest/v1/practice_settings", { firm_id: firm, shared_roster: true });
  await rest(who.token, "PATCH", `/rest/v1/practice_settings?firm_id=eq.${firm}`, { shared_roster: true });
}
check("nor straight through the database", (await sql(`select count(*) from public.practice_settings where firm_id = '${firm}' and shared_roster`)) === "0");
r = await rest(S.token, "POST", "/rest/v1/practice_settings", { counselor_id: S.id, shared_roster: true });
check("a solo practice can't store it on", r.status >= 400, `${r.status}`);
check("a bad body is refused", (await call(O.token, "PATCH", "/firms/mine/shared-roster", { on: "yes" })).status === 400);

r = await flip(O, true);
check("the owner switches it on", r.status === 200 && r.body.on === true, JSON.stringify(r.body));
check("kept in the audit log, with who", (await sql(`select actor_id from public.audit_log where entity_id = '${firm}' and action = 'firm.shared_roster_on'`)) === O.id);
await flip(O, true);
check("saying on twice is one entry", (await audit("firm.shared_roster_on")) === 1);

// ---------------------------------------------------------------------------
// On: the list
// ---------------------------------------------------------------------------
const active = [c1, c2, d1].map((x) => x.id).sort();
for (const who of [D, C, Ad]) {
  r = await roster(who);
  const ids = (r.body.students ?? []).filter((x) => x.canOpen).map((x) => x.id).sort();
  check("on: a Consultant or admin can open exactly the firm's active students", r.status === 200 && r.body.shared === true && ids.join() === active.join(), JSON.stringify(ids));
}
r = await roster(D);
check("with each student's Consultant named", r.body.consultants.find((c) => c.id === r.body.students.find((x) => x.id === c1.id).counselorId)?.name?.startsWith("sr-c"), JSON.stringify(r.body.consultants));
check("names and classes only", r.body.students.every((x) => Object.keys(x).sort().join() === "canOpen,counselorId,gradYear,id,name"));
check("a pending colleague isn't listed", !r.body.consultants.some((c) => c.id === P.id));
r = await roster(O);
check("the owner's list keeps everyone it had", r.body.students.length >= 4 && r.body.students.some((x) => x.id === cAlum.id && x.canOpen === undefined));

// ---------------------------------------------------------------------------
// On: one student, both ways
// ---------------------------------------------------------------------------
for (const [label, who] of [["a colleague", D], ["the owner", O], ["an admin", Ad]]) {
  r = await open(who, c1);
  const t = JSON.stringify(r.body);
  check(`on: ${label} opens the student`, r.status === 200 && r.body.id === c1.id && r.body.isMine === false && r.body.consultant.id === C.id, t.slice(0, 200));
  for (const word of ["Ridgeview High", "Biology", "3.91", "5 of 300", "1480", "Robotics club", "Built a drivetrain", "State science fair", "AP Chemistry", "Cornell University", "2027-11-01", "Common App essay", '"wordCount":3', "Finish activity list"]) {
    check(`${label} sees ${word}`, t.includes(word));
  }
  check(`${label} sees nothing private`, !t.toUpperCase().includes(Z), t.match(/.{40}ZZPRIVATE.{20}/i)?.[0]);
  for (const word of ["2010-04-05", "5550001111", "undisclosed", "permanent-resident", "mental_health", "75-110k", "reach", "at-risk", c1.email]) check(`${label} isn't given ${word}`, !t.includes(word));
  check("one task is shown", r.body.tasks.length === 1, JSON.stringify(r.body.tasks));
  const direct = await rpc(who, "shared_student", { p_student: c1.id });
  check("the function itself carries nothing private", direct.status === 200 && direct.body.id === c1.id && !JSON.stringify(direct.body).toUpperCase().includes(Z) && !("fit" in direct.body.colleges[0]));
}
r = await open(C, c1);
check("their own student says so, for the full page", r.status === 200 && r.body.isMine === true);
for (const [label, who, st] of [["an assistant", As, c1], ["a pending Consultant", P, c1], ["another firm", X, c1], ["someone working alone", S, c1], ["the student", c1, c1], ["another student", c2, c1], ["a parent", parent, c1],
  ["a colleague, an archived student", D, cArch], ["a colleague, an alum", D, cAlum], ["a colleague, a pending Consultant's student", D, p1], ["a colleague, another firm's student", D, x1]]) {
  r = await open(who, st);
  check(`${label}: refused`, r.status === 403 || r.status === 404, `${r.status}`);
  const direct = await rpc(who, "shared_student", { p_student: st.id });
  check(`${label}: and by the function`, direct.body === null || direct.status >= 400, JSON.stringify(direct.body).slice(0, 80));
}
for (const who of [As, P, X, S, c1, parent]) {
  const direct = await rpc(who, "shared_roster");
  check("no list for anyone outside", direct.status >= 400 || direct.body.on === false, JSON.stringify(direct.body).slice(0, 80));
}
check("a signed-out visitor can't call either", (await rest(process.env.SUPABASE_ANON_KEY, "POST", "/rest/v1/rpc/shared_roster", {})).status >= 400
  && (await rest(process.env.SUPABASE_ANON_KEY, "POST", "/rest/v1/rpc/shared_student", { p_student: c1.id })).status >= 400);
check("a bad id is a 400", (await call(D.token, "GET", "/management/firm-roster/nope")).status === 400);

// ---------------------------------------------------------------------------
// On: no table, no other route, no write, and their own pages don't change
// ---------------------------------------------------------------------------
check(`on: a colleague still reads none of ${tables.length} tables`, tables.length > 60 && (await tableSweep(D, c1)).length === 0, (await tableSweep(D, c1)).join(" "));
check("nor does the owner", (await tableSweep(O, c1)).length === 0);
for (const path of [`/students/${c1.id}`, `/students/${c1.id}/info`, `/students/${c1.id}/learning-support`, `/students/${c1.id}/list-form`, `/students/${c1.id}/list-form/private`, `/tasks?studentId=${c1.id}`, `/files/documents?studentId=${c1.id}`, `/application/colleges?studentId=${c1.id}`, `/communication/${c1.id}/messages`, `/students/${c1.id}/ai-context`]) {
  r = await call(D.token, "GET", path);
  const t = JSON.stringify(r.body);
  check(`on: GET ${path.replace(c1.id, ":id")} gives a colleague nothing`, r.status >= 400 || (!t.includes(c1.id) && !t.includes(Z)), `${r.status}`);
}
const dAfter = await ownPages(D);
check("the fixture is real: their own Consultant's pages do name them", leaks(await ownPages(C)).length >= 5);
check("on: none of a colleague's own pages gains the student", leaks(dAfter).length === 0, leaks(dAfter).join(" "));
check("... and each answers as it did", OWN_PAGES.every((p) => dAfter[p].status === dBefore[p].status), OWN_PAGES.filter((p) => dAfter[p].status !== dBefore[p].status).join(" "));
check("no notice, alert or email went to a colleague", (await sql(`select count(*) from public.notifications where recipient_id = '${D.id}'`)) === "0");

const before = await sql(`select md5(string_agg(t, '|')) from (select row_to_json(p)::text t from public.profiles p where id = '${c1.id}' union all select count(*)::text from public.deliverables where student_id = '${c1.id}' union all select count(*)::text from public.student_colleges where student_id = '${c1.id}') q`);
await rest(D.token, "PATCH", `/rest/v1/profiles?id=eq.${c1.id}`, { full_name: "Changed" });
for (const [table, row] of [["deliverables", { kind: "custom", title: "Theirs", source: "counselor", created_by: D.id }], ["student_colleges", { name: "Yale" }], ["activities", { name: "x" }], ["essays", { title: "x" }], ["student_private_notes", { body: "x" }], ["student_collaborators", { counselor_id: D.id, access: "write" }], ["guardians", { full_name: "x" }]]) {
  r = await rest(D.token, "POST", `/rest/v1/${table}`, { student_id: c1.id, ...row });
  check(`on: a colleague can't add to ${table}`, r.status >= 400, `${r.status}`);
  await rest(D.token, "DELETE", `/rest/v1/${table}?student_id=eq.${c1.id}`);
}
for (const [m, path, body] of [["POST", "/tasks", { studentId: c1.id, title: "Theirs", kind: "custom" }], ["PATCH", `/students/${c1.id}`, { fullName: "Changed" }], ["POST", `/students/${c1.id}/archive`, {}], ["PUT", `/pins/${c1.id}`, {}]]) {
  r = await call(D.token, m, path, body);
  check(`on: ${m} ${path.replace(c1.id, ":id")} is refused`, r.status >= 400 && r.status < 500, `${r.status}`);
}
check("the student's record is untouched", (await sql(`select md5(string_agg(t, '|')) from (select row_to_json(p)::text t from public.profiles p where id = '${c1.id}' union all select count(*)::text from public.deliverables where student_id = '${c1.id}' union all select count(*)::text from public.student_colleges where student_id = '${c1.id}') q`)) === before);
check("and their private note is still there", (await sql(`select body from public.student_private_notes where student_id = '${c1.id}'`)) === Z);

// ---------------------------------------------------------------------------
// Access follows the facts, with nothing to clean up
// ---------------------------------------------------------------------------
await sql(`update public.profiles set archived_at = now() where id = '${c2.id}'`);
check("archiving a student ends it", (await open(D, c2)).status === 404);
await sql(`update public.profiles set archived_at = null where id = '${c2.id}'`);
check("bringing them back restores it", (await open(D, c2)).status === 200);

await sql(`update public.profiles set counselor_approved_at = null where id = '${D.id}'`);
check("losing approval ends what they see", (await open(D, c1)).status >= 400 && (await rpc(D, "shared_student", { p_student: c1.id })).body === null);
check("... and their own students leave the shared list", (await open(O, d1)).status === 404);
await sql(`update public.profiles set counselor_approved_at = now() where id = '${D.id}'`);

r = await call(O.token, "POST", `/management/consultants/${C.id}/transfer`, { mode: "per_student", assignments: [{ studentId: c2.id, toId: D.id }], notifyStudents: false });
check("the owner transfers C's caseload", r.status < 300, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
check("after a transfer the new Consultant has them as their own", (await open(D, c2)).body.isMine === true && (await call(D.token, "GET", `/students/${c2.id}`)).status === 200);
r = await open(C, c2);
check("... and the old one is now the colleague, view only", r.status === 200 && r.body.isMine === false && r.body.consultant.id === D.id && (await call(C.token, "GET", `/students/${c2.id}`)).status >= 400, `${r.status}`);

// An admin made an assistant loses it; a Consultant who leaves the firm loses it, and takes theirs with them.
await call(O.token, "PATCH", `/firms/mine/members/${Ad.id}`, { seatRole: "assistant" });
check("an Assistant seat ends it", (await open(Ad, c1)).status === 404);
r = await call(O.token, "DELETE", `/firms/mine/members/${D.id}?releaseStudents=true`);
check("the owner removes D, who keeps their students", r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
check("a removed member sees nothing of the firm", (await open(D, c1)).status === 404 && (await roster(D)).status === 403 && (await rpc(D, "shared_roster")).body.on === false);
check("the firm sees nothing of their students", (await open(O, d1)).status === 404 && (await open(C, c2)).status === 404 && !(await roster(C)).body.students.some((x) => x.id === d1.id));

// Another firm with the switch on shares only its own.
await flip(X, true);
check("another firm's switch opens nothing here", (await open(X, c1)).status === 404 && (await roster(X)).body.students.every((x) => x.id === x1.id), otherFirm);

// Off ends it at once.
check("still on for the owner", (await open(O, c1)).status === 200);
r = await flip(O, false);
check("the owner switches it off", r.status === 200 && r.body.on === false);
check("off again: nobody opens it, on the very next ask", (await open(O, c1)).status === 404 && (await rpc(O, "shared_student", { p_student: c1.id })).body === null);
check("... and that is kept too", (await audit("firm.shared_roster_off")) === 1);
