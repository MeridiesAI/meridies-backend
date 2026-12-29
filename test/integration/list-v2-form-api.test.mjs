// List builder v2, phase 3: the form, private answers, counselor notes, major search and labels switch routes
// (routes/listForm.ts), through the API as each person: the student, another student, their primary counselor, a
// collaborator from another firm, another firm's counselor, a pending counselor, and anonymous. Needs the API.
import { API, CLIENT, call, check, sql, user } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const P = await user("lf-primary");
const P2 = await user("lf-colleague");
const firmP = await firmWith(P, [P2]);
const X = await user("lf-other-firm"); // another practice, no relationship to the student
const XC = await user("lf-collab"); // another practice, a WRITE collaborator on S
await firmWith(X, [XC]);
const pending = await user("lf-pending", "counselor", { approved: false });
const S = await studentOf(P, "lf-student");
const S2 = await studentOf(P, "lf-other-student");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${S.id}', '${XC.id}', 'write')`);
const anon = async (method, path, body) => {
  const r = await fetch(API + path, { method, headers: { ...CLIENT, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.status;
};

const FORM = `/students/${S.id}/list-form`;
const PRIV = `/students/${S.id}/list-form/private`;
const answers = { version: 1, importance: { size: "very", net_cost: "dealbreaker" }, sizes: ["2k_5k"], budgetMax: 20000, lovePrograms: "marine mammal research", idealCollege: "artsy, near the ocean" };

// ---- The ordinary answers ----
const sPut = await call(S.token, "PUT", FORM, { answers, homeState: "CA" });
check("the student saves their form", sPut.status === 200 && sPut.body.usable === true && sPut.body.homeState === "CA", `${sPut.status} ${JSON.stringify(sPut.body)}`);
const pGet = await call(P.token, "GET", FORM);
check("their counselor reads it", pGet.status === 200 && pGet.body.answers?.budgetMax === 20000, `${pGet.status}`);
const pPut = await call(P.token, "PUT", FORM, { answers: { ...answers, importance: { size: "somewhat" } } });
check("their counselor edits it with them (home state kept when omitted)", pPut.status === 200 && pPut.body.homeState === "CA" && pPut.body.answers.importance.size === "somewhat", `${pPut.status} ${JSON.stringify(pPut.body)}`);
const xcGet = await call(XC.token, "GET", FORM);
// The standard student guard (resolveStudentId) reads the student's profiles row, which RLS doesn't show a collaborator
// (app-wide, not this feature's rule), so a collaborator is refused here like on every resolveStudentId route.
check("a collaborator gets what every resolveStudentId route gives them (refused: profiles RLS hides the student)", xcGet.status === 403 || xcGet.status === 404, `${xcGet.status}`);
for (const [who, u] of [["another student", S2], ["another firm's counselor", X], ["a firm colleague the student isn't shared with", P2]]) {
  const r = await call(u.token, "GET", FORM);
  check(`${who} can't read the form`, r.status === 403 || r.status === 404, `${r.status}`);
  const w = await call(u.token, "PUT", FORM, { answers });
  check(`${who} can't write it`, w.status === 403 || w.status === 404, `${w.status}`);
}
const pend = await call(pending.token, "GET", FORM);
check("a pending counselor is refused", pend.status === 403, `${pend.status}`);
check("anonymous is refused", (await anon("GET", FORM)) === 401);
const sneaky = await call(S.token, "PUT", FORM, { answers: { ...answers, incomeBand: "0-30k" } });
check("an income range in the ordinary answers is refused (400)", sneaky.status === 400, `${sneaky.status}`);
check("...and nothing private was stored with the answers", (await sql(`select (answers ? 'incomeBand')::text from public.student_list_preferences where student_id = '${S.id}'`)) === "false");

// ---- The private answers: the student and their primary counselor only ----
const sPriv = await call(S.token, "PUT", PRIV, { incomeBand: "30-48k", supportServices: ["first_gen", "tutoring"] });
check("the student saves their private answers", sPriv.status === 200 && sPriv.body.incomeBand === "30-48k", `${sPriv.status} ${JSON.stringify(sPriv.body)}`);
const pPriv = await call(P.token, "GET", PRIV);
check("their primary counselor reads them", pPriv.status === 200 && pPriv.body.supportServices.join() === "first_gen,tutoring", `${pPriv.status}`);
const pPrivW = await call(P.token, "PUT", PRIV, { incomeBand: "48-75k", supportServices: [] });
check("their primary counselor writes them", pPrivW.status === 200 && pPrivW.body.incomeBand === "48-75k", `${pPrivW.status}`);
for (const [who, u] of [["a write collaborator", XC], ["another firm's counselor", X], ["a firm colleague", P2], ["another student", S2]]) {
  const r = await call(u.token, "GET", PRIV);
  check(`${who} can't read the private answers (403, no data)`, (r.status === 403 || r.status === 404) && !JSON.stringify(r.body).includes("48-75k"), `${r.status}`);
  const w = await call(u.token, "PUT", PRIV, { incomeBand: "0-30k", supportServices: ["disability"] });
  check(`${who} can't write them`, w.status === 403 || w.status === 404, `${w.status}`);
}
check("...so they are unchanged", (await sql(`select income_band from public.student_list_private_answers where student_id = '${S.id}'`)) === "48-75k");
check("anonymous can't read them", (await anon("GET", PRIV)) === 401);
const badBand = await call(S.token, "PUT", PRIV, { incomeBand: "52000", supportServices: [] });
check("an exact income figure is refused", badBand.status === 400, `${badBand.status}`);

// ---- The student's own export includes the private answers; a collaborator's doesn't ----
const own = await call(S.token, "GET", "/account/export");
const ownText = JSON.stringify(own.body);
check("the student's own export has their form and private answers", own.status === 200 && ownText.includes("student_list_private_answers") && ownText.includes("48-75k"), `${own.status}`);
const collab = await call(XC.token, "POST", "/account/export/students", { studentIds: [S.id] });
check("a collaborator's export of the student has no private answers", !JSON.stringify(collab.body).includes("48-75k"), `${collab.status}`);
const primary = await call(P.token, "POST", "/account/export/students", { studentIds: [S.id] });
check("...the primary counselor's has them, and every table was readable", JSON.stringify(primary.body).includes("48-75k") && primary.body.students?.[0]?.json?.notIncluded?.length === 0, JSON.stringify(primary.body.students?.[0]?.json?.notIncluded));

// ---- Counselor notes: one per practice per college; other practices, students, anonymous see nothing ----
const college = await sql(`select id from public.colleges order by name limit 1`);
const NOTE = `/colleges/${college}/counselor-note`;
const put1 = await call(P.token, "PUT", NOTE, { tag: "great_aid", note: "Generous with need-based aid.", featureKey: "pct_need_met", value: 0.9 });
check("a counselor writes the practice's note", put1.status === 200 && put1.body.note?.tag === "great_aid", `${put1.status} ${JSON.stringify(put1.body)}`);
const put2 = await call(P2.token, "PUT", NOTE, { tag: "culture_fit", note: "Collaborative, quirky." });
check("a colleague's save writes over it (one note per practice and college)", put2.status === 200 && put2.body.note?.id === put1.body.note?.id && put2.body.note?.featureKey === null, `${put2.status}`);
check("...one row in the table", (await sql(`select count(*) from public.college_counselor_notes where college_id = '${college}' and scope_id = '${firmP}'`)) === "1");
const xNote = await call(X.token, "GET", NOTE);
check("another practice reads none", xNote.status === 200 && xNote.body.note === null, JSON.stringify(xNote.body));
const xList = await call(XC.token, "GET", `/colleges/counselor-notes?collegeIds=${college}`);
check("...not even a collaborator on the practice's student", xList.status === 200 && xList.body.notes.length === 0, JSON.stringify(xList.body));
const xPut = await call(X.token, "PUT", NOTE, { tag: "poor_aid", note: "Their own note." });
check("another practice keeps its own note", xPut.status === 200 && xPut.body.note?.id !== put1.body.note?.id, `${xPut.status}`);
const pAfter = await call(P.token, "GET", NOTE);
check("...which doesn't touch the first practice's", pAfter.body.note?.tag === "culture_fit", JSON.stringify(pAfter.body));
const sNote = await call(S.token, "GET", NOTE);
check("a student can't read notes", sNote.status === 403, `${sNote.status}`);
check("anonymous can't read notes", (await anon("GET", NOTE)) === 401);
const xDel = await call(X.token, "DELETE", NOTE);
check("a delete removes only the caller's practice's note", xDel.status === 204 && (await sql(`select count(*) from public.college_counselor_notes where college_id = '${college}'`)) === "1", `${xDel.status}`);
const badKey = await call(P.token, "PUT", NOTE, { tag: "other", note: "x", featureKey: "prestige", value: 1 });
check("a note's value must be for an attribute the list builder scores", badKey.status === 400, `${badKey.status}`);

// ---- Major search ----
const cs = await call(S.token, "GET", "/colleges/majors/search?q=cs");
check("a student searches majors by nickname", cs.status === 200 && cs.body.results[0]?.cips?.[0] === "1107", JSON.stringify(cs.body).slice(0, 200));
const premed = await call(P.token, "GET", "/colleges/majors/search?q=pre-med");
check("pre-med is a track, flagged for the UI", premed.body.results[0]?.isTrack === true, JSON.stringify(premed.body).slice(0, 200));
check("anonymous can't search", (await anon("GET", "/colleges/majors/search?q=cs")) === 401);

// ---- The labels switch (the counselor's own) ----
const lab0 = await call(P.token, "GET", "/colleges/list-builder/settings");
check("students don't see labels by default", lab0.status === 200 && lab0.body.studentsSeeLabels === false, JSON.stringify(lab0.body));
const lab1 = await call(P.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: true });
check("the counselor turns it on", lab1.status === 200 && lab1.body.studentsSeeLabels === true, `${lab1.status}`);
check("...on their own row only", (await sql(`select list_labels_for_students::text from public.profiles where id = '${P2.id}'`)) === "false");
const sLab = await call(S.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: true });
check("a student can't use the switch", sLab.status === 403, `${sLab.status}`);
await call(P.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: false });

// ---- Solo -> firm: a counselor's old solo note stays theirs and never mixes into the firm's (review of #281) ----
{
  const Q = await user("lf-solo-then-firm");
  const QO = await user("lf-new-firm-owner");
  const soloPut = await call(Q.token, "PUT", NOTE, { tag: "weak_program", note: "Written while solo.", featureKey: "pct_need_met", value: 0.2 });
  check("a solo counselor writes a note", soloPut.status === 200 && soloPut.body.note?.tag === "weak_program", `${soloPut.status}`);
  await firmWith(QO, [Q]);
  const g = await call(Q.token, "GET", NOTE);
  check("after joining a firm, the firm's note (none yet) is read, not a 500 on two rows", g.status === 200 && g.body.note === null, `${g.status} ${JSON.stringify(g.body)}`);
  const firmPut = await call(Q.token, "PUT", NOTE, { tag: "great_aid", note: "Written in the firm." });
  check("a save writes a new firm note, not over the old solo one", firmPut.status === 200 && firmPut.body.note?.id !== soloPut.body.note?.id && firmPut.body.note?.tag === "great_aid", `${firmPut.status}`);
  check("...the solo note is untouched", (await sql(`select tag from public.college_counselor_notes where id = '${soloPut.body.note?.id}'`)) === "weak_program");
  const list = await call(Q.token, "GET", `/colleges/counselor-notes?collegeIds=${college}`);
  check("the list shows the firm's note only", list.status === 200 && list.body.notes.length === 1 && list.body.notes[0].id === firmPut.body.note?.id, JSON.stringify(list.body));
  const ownerSees = await call(QO.token, "GET", NOTE);
  check("the firm owner sees the firm's note", ownerSees.body.note?.id === firmPut.body.note?.id, JSON.stringify(ownerSees.body));
  const del = await call(Q.token, "DELETE", NOTE);
  check("a delete removes the firm's note only", del.status === 204 && (await sql(`select count(*) from public.college_counselor_notes where college_id = '${college}' and counselor_id = '${Q.id}'`)) === "1", `${del.status}`);
  await sql(`delete from public.college_counselor_notes where counselor_id in ('${Q.id}', '${QO.id}')`);
}

// ---- The kill switch: v2 flag on, LIST_MATCH_ENABLED off (CI's persona API): a student's board keeps the tag ----
if (process.env.LIST_MATCH_ENABLED !== "true") {
  const K = await user("lf-killswitch");
  const KS = await studentOf(K, "lf-killswitch-student");
  await sql(`update public.profiles set list_match_v2 = true where id = '${K.id}'`);
  const added = await call(K.token, "POST", "/application/college-list", { studentId: KS.id, collegeId: college, fit: "reach" });
  const sb = await call(KS.token, "GET", "/application/college-list");
  check("with LIST_MATCH_ENABLED off a flagged counselor's student still sees fit (v1 unchanged)", added.status === 201 && sb.status === 200 && sb.body.rows?.[0]?.fit === "reach", `${added.status} ${JSON.stringify(sb.body.rows?.map((r) => r.fit))}`);
  const lb = await call(KS.token, "POST", "/colleges/list-builder", { studentId: KS.id, criteria: { majors: [], sizes: [], settings: [], testOptional: null, miles: 3000, origin: null, aid: "No preference", diversity: "No preference" } });
  check("...and their list-builder answer has no version or labelsHidden", lb.status !== 200 || (lb.body.version === undefined && !("labelsHidden" in lb.body)), `${lb.status}`);
  await sql(`update public.profiles set list_match_v2 = false where id = '${K.id}'`);
}

await sql(`delete from public.college_counselor_notes where college_id = '${college}' and counselor_id in ('${P.id}', '${P2.id}', '${X.id}')`);
