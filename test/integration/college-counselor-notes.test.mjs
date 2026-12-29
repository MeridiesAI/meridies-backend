// List builder v2: a practice's own notes on a college (20261222000002) are the practice's alone, like
// college_accessibility_overrides. Database only: straight through PostgREST as each person.
import { check, rest, sql, user } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const a1 = await user("cn-a1");
const a2 = await user("cn-a2");
const firmA = await firmWith(a1, [a2]);
const b = await user("cn-b-solo");
const studentA = await studentOf(a1, "cn-student");
// B collaborates on A's student: sharing a student must not share the practice's notes.
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${studentA.id}', '${b.id}', 'write')`);
const pending = await user("cn-pending", "counselor", { approved: false });
const parent = await user("cn-parent", "student");
await sql(`update public.profiles set role = 'parent', parent_email = '${parent.email}' where id = '${parent.id}'`);
const colleges = (await sql(`select id from public.colleges order by name limit 2`)).split("\n");
const [college, college2] = colleges;

const notes = (token, extra = "") => rest(token, "GET", `/rest/v1/college_counselor_notes?select=id,note,tag,scope_id&college_id=eq.${college}${extra}`);

// ---- The practice writes and reads ----
const ins = await rest(a1.token, "POST", `/rest/v1/college_counselor_notes`, {
  firm_id: firmA, counselor_id: a1.id, college_id: college, tag: "great_aid", note: "Generous with need-based aid for our families.", feature_key: "small_classes", value: 0.8,
}, { Prefer: "return=representation" });
check("A's counselor writes a note", ins.status === 201 && ins.body?.[0]?.scope_id === firmA, `${ins.status} ${JSON.stringify(ins.body)}`);
const noteId = ins.body?.[0]?.id;
const seen = await notes(a2.token);
check("A's other counselor reads it", seen.status === 200 && seen.body.length === 1 && seen.body[0].id === noteId, JSON.stringify(seen.body));
const edit = await rest(a2.token, "PATCH", `/rest/v1/college_counselor_notes?id=eq.${noteId}`, { note: "Edited by a colleague." }, { Prefer: "return=representation" });
check("...and edits it", edit.status === 200 && edit.body?.[0]?.note === "Edited by a colleague.", `${edit.status}`);

// ---- Another practice can't read them ----
const bRead = await notes(b.token);
check("another practice can't read them (the student's collaborator included)", bRead.status === 200 && bRead.body.length === 0, JSON.stringify(bRead.body));
const bUpd = await rest(b.token, "PATCH", `/rest/v1/college_counselor_notes?id=eq.${noteId}`, { note: "overwritten" }, { Prefer: "return=representation" });
check("...can't update them", (bUpd.status >= 400 || bUpd.body.length === 0) && (await sql(`select note from public.college_counselor_notes where id = '${noteId}'`)) === "Edited by a colleague.", `${bUpd.status}`);
const bDel = await rest(b.token, "DELETE", `/rest/v1/college_counselor_notes?id=eq.${noteId}`, undefined, { Prefer: "return=representation" });
check("...can't delete them", (await sql(`select count(*) from public.college_counselor_notes where id = '${noteId}'`)) === "1", `${bDel.status}`);
const bIns = await rest(b.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: b.id, college_id: college2, tag: "other", note: "planted" });
check("...and can't insert into A's practice", bIns.status >= 400, `${bIns.status}`);
const bAsA = await rest(b.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: null, counselor_id: a1.id, college_id: college2, tag: "other", note: "planted" });
check("...nor as A's counselor", bAsA.status >= 400, `${bAsA.status}`);

for (const [who, u] of [["a student", studentA], ["a parent account", parent], ["a pending counselor", pending]]) {
  const r = await notes(u.token);
  check(`${who} reads 0 rows`, r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  const w = await rest(u.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: null, counselor_id: u.id, college_id: college2, tag: "other", note: "x" });
  check(`${who} can't write one`, w.status >= 400, `${w.status}`);
}

// ---- The rules on a note ----
const dupe = await rest(a2.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: a2.id, college_id: college, tag: "great_aid", note: "Second of the same tag" });
check("one note per practice and college (same tag)", dupe.status === 409, `${dupe.status}`);
// 20261229810001: one row per practice per college (must-fix 1), whatever the tag.
const dupeTag = await rest(a2.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: a2.id, college_id: college, tag: "culture_fit", note: "Another tag, same college" });
check("one note per practice and college (another tag)", dupeTag.status === 409, `${dupeTag.status}`);
const long = await rest(a1.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: a1.id, college_id: college, tag: "other", note: "x".repeat(501) });
check("a note over 500 characters is refused", long.status >= 400, `${long.status}`);
const badTag = await rest(a1.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: a1.id, college_id: college, tag: "prestige", note: "x" });
check("an unknown tag is refused", badTag.status >= 400, `${badTag.status}`);
const half = await rest(a1.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: firmA, counselor_id: a1.id, college_id: college, tag: "other", note: "x", feature_key: "greek_life" });
check("a feature without a value is refused", half.status >= 400, `${half.status}`);
const scope = await rest(a1.token, "PATCH", `/rest/v1/college_counselor_notes?id=eq.${noteId}`, { firm_id: null });
check("a note can't be moved to another practice", scope.status >= 400, `${scope.status}`);

// ---- A solo counselor who joins a firm doesn't bring old notes ----
const solo = await user("cn-solo");
const soloIns = await rest(solo.token, "POST", `/rest/v1/college_counselor_notes`, { firm_id: null, counselor_id: solo.id, college_id: college2, tag: "culture_fit", note: "Solo-era note" });
check("a solo counselor writes a note", soloIns.status === 201, `${soloIns.status}`);
const host = await user("cn-host");
await firmWith(host, [solo]);
const hostRead = await rest(host.token, "GET", `/rest/v1/college_counselor_notes?select=id&college_id=eq.${college2}&counselor_id=eq.${solo.id}`);
check("a counselor who leaves a solo practice for a firm doesn't bring old notes to the firm", hostRead.status === 200 && hostRead.body.length === 0, JSON.stringify(hostRead.body));

await sql(`delete from public.college_counselor_notes where counselor_id in ('${a1.id}', '${a2.id}', '${solo.id}')`);
