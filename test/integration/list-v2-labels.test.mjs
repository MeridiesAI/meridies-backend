// List builder v2, phase 3: the "students see reach / target / likely" switch end to end (lib/listV2Labels.ts
// studentHidesFit, routes/application.ts fitMask, routes/collegesV10.ts). Needs an API started with
// LIST_MATCH_ENABLED=true, so it runs only with LIST_V2_SUITE=1 (CI: its own step and API on :4102, after the persona
// suite). The persona suite (switch off) skips it; list-v2-form-api.test.mjs checks the kill switch there.
//
// Checked: a v2 student with the switch off gets one unlabelled tier and `fit` null on every list answer (the board,
// add, update); the switch on gives three bands and the stored fit; the counselor always sees bands and fit; a v1
// student's answers are unchanged (no version, no labelsHidden, fit shown). Since 20261230100001 also: the hidden
// student's recommendations, own record, older /student-colleges list and data export, and PostgREST with their own
// login (list-fit-db.test.mjs checks the grants for everyone).
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

if (process.env.LIST_V2_SUITE !== "1") {
  console.log("SKIP  list v2 labels suite (set LIST_V2_SUITE=1 with an API started with LIST_MATCH_ENABLED=true)");
  process.exit(0);
}

const CRITERIA = { majors: [], sizes: [], settings: [], testOptional: null, miles: 3000, origin: null, aid: "No preference", diversity: "No preference" };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const C = await user("lbl-v2-counselor");
const S = await studentOf(C, "lbl-v2-student");
const C1 = await user("lbl-v1-counselor");
const S1 = await studentOf(C1, "lbl-v1-student");
await sql(`update public.profiles set list_match_v2 = true where id = '${C.id}'`);
for (const c of [C, C1]) await call(c.token, "PATCH", "/settings/privacy", { studentAiTools: true });
await pause(200);

// GET /auth/me's listMatchV2 (lib/listMatchLoad.ts listMatchV2ForUser): the app's switch for v2-only screens.
{
  const me = async (u) => (await call(u.token, "GET", "/auth/me")).body?.listMatchV2;
  check("auth/me: the v2 counselor and their student see listMatchV2 true", (await me(C)) === true && (await me(S)) === true);
  check("auth/me: the v1 counselor and their student see listMatchV2 false", (await me(C1)) === false && (await me(S1)) === false);
}

const [college, college2, college3] = (await sql(`select string_agg(id::text, ',') from (select id from public.colleges order by name limit 3) x`)).split(",");
const board = (token, studentId) => call(token, "GET", `/application/college-list${studentId ? `?studentId=${studentId}` : ""}`);
const build = (token, studentId) => call(token, "POST", "/colleges/list-builder", { studentId, criteria: CRITERIA });
const schoolsOf = (body) => (body?.tiers ?? []).flatMap((t) => t.schools ?? []);

// ---- Rows on the board: the counselor tags one Reach ----
const add = await call(C.token, "POST", "/application/college-list", { studentId: S.id, collegeId: college, fit: "reach" });
check("the counselor adds a Reach and sees the tag", add.status === 201 && add.body.fit === "reach", `${add.status} ${JSON.stringify(add.body).slice(0, 200)}`);
const rowId = add.body.id;
const add1 = await call(C1.token, "POST", "/application/college-list", { studentId: S1.id, collegeId: college, fit: "reach" });
check("...and a v1 counselor does the same", add1.status === 201 && add1.body.fit === "reach", `${add1.status}`);

// ---- Switch off (the default) ----
{
  const sb = await board(S.token);
  check("switch off: the v2 student's board has fit null", sb.status === 200 && sb.body.rows.length === 1 && sb.body.rows[0].fit === null, JSON.stringify(sb.body.rows?.map((r) => r.fit)));
  check("...and the stored tag is untouched", (await sql(`select fit from public.student_colleges where id = '${rowId}'`)) === "reach");
  const cb = await board(C.token, S.id);
  check("the counselor's view of the same board keeps the tag", cb.status === 200 && cb.body.rows[0]?.fit === "reach", JSON.stringify(cb.body.rows?.map((r) => r.fit)));
  const upd = await call(S.token, "PATCH", `/application/college-list/${rowId}`, { notes: "Visited in June" });
  check("a student's row edit answers with fit null (the app doesn't show the label again)", upd.status === 200 && upd.body.fit === null && upd.body.notes === "Visited in June", `${upd.status} ${JSON.stringify(upd.body).slice(0, 200)}`);
  const sAdd = await call(S.token, "POST", "/application/college-list", { studentId: S.id, collegeId: college2, fit: "likely" });
  check("a student's own add answers with fit null", sAdd.status === 201 && sAdd.body.fit === null, `${sAdd.status} ${JSON.stringify(sAdd.body).slice(0, 200)}`);
  const cUpd = await call(C.token, "PATCH", `/application/college-list/${rowId}`, { notes: "Counselor note" });
  check("the counselor's row edit keeps the tag", cUpd.status === 200 && cUpd.body.fit === "reach", `${cUpd.status}`);

  const sl = await build(S.token, S.id);
  const tiers = sl.body?.tiers ?? [];
  check("the v2 student's list-builder answer: labelsHidden, ONE tier, fit null", sl.status === 200 && sl.body.version === "v2" && sl.body.labelsHidden === true && tiers.length === 1 && tiers[0].fit === null, `${sl.status} ${JSON.stringify(sl.body).slice(0, 300)}`);
  check("...no school carries fit or oddsLabel", schoolsOf(sl.body).every((s) => !("fit" in s) && !("oddsLabel" in s)), JSON.stringify(schoolsOf(sl.body)[0] ?? {}).slice(0, 200));
  const cl = await build(C.token, S.id);
  check("the counselor's run for the same student: three bands, not hidden", cl.status === 200 && cl.body.version === "v2" && cl.body.labelsHidden === false && (cl.body.tiers ?? []).length === 3 && cl.body.tiers.every((t) => t.fit !== null), `${cl.status} ${JSON.stringify(cl.body?.tiers?.map((t) => t.fit))}`);
}

// ---- Switch on ----
{
  const on = await call(C.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: true });
  check("the counselor lets students see labels", on.status === 200 && on.body.studentsSeeLabels === true, `${on.status}`);
  const sl = await build(S.token, S.id);
  check("switch on: the student gets three bands", sl.status === 200 && sl.body.labelsHidden === false && (sl.body.tiers ?? []).length === 3, `${sl.status} ${JSON.stringify(sl.body?.tiers?.map((t) => t.fit))}`);
  const sb = await board(S.token);
  const mine = (sb.body.rows ?? []).find((r) => r.id === rowId);
  check("...and the stored tag on their board", sb.status === 200 && mine?.fit === "reach", JSON.stringify(sb.body.rows?.map((r) => r.fit)));
  const upd = await call(S.token, "PATCH", `/application/college-list/${rowId}`, { notes: "Again" });
  check("...and on a row edit", upd.status === 200 && upd.body.fit === "reach", `${upd.status}`);
  await call(C.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: false });
}

// ---- A v1 student: unchanged ----
{
  const sl = await build(S1.token, S1.id);
  check("a v1 student's list-builder answer has no version or labelsHidden", sl.status === 200 && sl.body.version === undefined && !("labelsHidden" in sl.body), `${sl.status} ${JSON.stringify(sl.body).slice(0, 200)}`);
  const sb = await board(S1.token);
  check("...and their board keeps the tag", sb.status === 200 && sb.body.rows[0]?.fit === "reach", JSON.stringify(sb.body.rows?.map((r) => r.fit)));
}

// ---- The other paths a student reads list rows on, and the database (20261230100001, lib/fitColumns.ts) ----
// Switch off again (the block above turned it back off). Every answer is null for the hidden student, the counselor
// keeps the tag, and the student's own login can't read the band straight from PostgREST either.
{
  const mine = (rows) => (Array.isArray(rows) ? rows : []).find((r) => r.id === rowId);
  const rec = await call(C.token, "POST", "/application/college-list/recommendations", { studentId: S.id, collegeId: college3, fit: "target", why: "Good fit" });
  check("the counselor recommends a Target and sees the tag", (rec.status === 201 || rec.status === 200) && rec.body.fit === "target", `${rec.status} ${JSON.stringify(rec.body).slice(0, 200)}`);
  const sb = await board(S.token);
  check("hidden: the student's board shows the recommendation without its tag", sb.status === 200 && sb.body.recommendations.length > 0 && sb.body.recommendations.every((r) => r.fit === null), JSON.stringify(sb.body.recommendations?.map((r) => r.fit)));
  const cb = await board(C.token, S.id);
  check("...the counselor's board keeps it", cb.status === 200 && cb.body.recommendations.some((r) => r.fit === "target"), JSON.stringify(cb.body.recommendations?.map((r) => r.fit)));
  const srec = await call(S.token, "GET", `/students/${S.id}`);
  check("hidden: the student's own record has fit null", srec.status === 200 && mine(srec.body.profile?.colleges)?.fit === null, `${srec.status} ${JSON.stringify(srec.body.profile?.colleges?.map((c) => c.fit))}`);
  const crec = await call(C.token, "GET", `/students/${S.id}`);
  check("...the counselor's record of them keeps the tag", crec.status === 200 && mine(crec.body.profile?.colleges)?.fit === "reach", `${crec.status}`);
  const scoll = await call(S.token, "GET", "/student-colleges");
  check("hidden: the older /student-colleges list has fit null", scoll.status === 200 && mine(scoll.body)?.fit === null, `${scoll.status} ${JSON.stringify(scoll.body).slice(0, 200)}`);
  const ccoll = await call(C.token, "GET", `/student-colleges?studentId=${S.id}`);
  check("...the counselor's keeps the tag", ccoll.status === 200 && mine(ccoll.body)?.fit === "reach", `${ccoll.status}`);
  const sex = await call(S.token, "GET", "/account/export");
  const sRows = sex.body?.records ?? {};
  check("hidden: the student's own data export has fit null on list rows and recommendations", sex.status === 200 && mine(sRows.student_colleges)?.fit === null && (sRows.student_college_recommendations ?? []).every((r) => r.fit === null), `${sex.status} ${JSON.stringify(sex.body?.notIncluded)}`);
  const cex = await call(C.token, "GET", `/account/students/${S.id}/export`);
  check("...the counselor's export of them keeps the tags", cex.status === 200 && mine(cex.body?.records?.student_colleges)?.fit === "reach" && cex.body.records.student_college_recommendations?.some((r) => r.fit === "target"), `${cex.status}`);
  for (const table of ["student_colleges", "student_college_recommendations"]) {
    const direct = await rest(S.token, "GET", `/rest/v1/${table}?select=id,fit&student_id=eq.${S.id}`);
    check(`hidden: the student's own login can't read ${table}.fit through PostgREST`, direct.status >= 400 && !JSON.stringify(direct.body).includes("reach") && !JSON.stringify(direct.body).includes("target"), `${direct.status} ${JSON.stringify(direct.body).slice(0, 160)}`);
  }
  const cols = await rest(S.token, "GET", `/rest/v1/student_colleges?select=id,name,status&id=eq.${rowId}`);
  check("...while the other columns of their row still read", cols.status === 200 && cols.body.length === 1, `${cols.status}`);
  const s1 = await call(S1.token, "GET", "/student-colleges");
  check("a v1 student's /student-colleges keeps the tag", s1.status === 200 && (s1.body ?? []).some((r) => r.fit === "reach"), `${s1.status}`);
}

// ---- "Add to my list" from the list builder: tagged by the server, shown only when labels are ----
{
  const idOf = (slug) => sql(`select id from public.colleges where slug = '${slug}'`);
  const caltech = await idOf("caltech"); // 2.7% admitted: a reach for anyone, by v1's rules and v2's
  const ithaca = await idOf("ithaca-college"); // 80% admitted, no scores on file: a safety
  const addAs = (u, collegeId) => call(u.token, "POST", "/colleges/list-builder/add", { collegeIds: [collegeId] });
  const stored = (u, collegeId) => sql(`select fit from public.student_colleges where student_id = '${u.id}' and college_id = '${collegeId}'`);
  const hidden = await addAs(S, caltech);
  check("hidden: adding from the list builder answers with the school and fit null", hidden.status === 200 && hidden.body.added?.length === 1 && hidden.body.added[0].fit === null && Boolean(hidden.body.added[0].name), `${hidden.status} ${JSON.stringify(hidden.body).slice(0, 200)}`);
  check("...while the tag is stored for the counselor", (await stored(S, caltech)) === "reach");
  await call(C.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: true });
  const shown = await addAs(S, ithaca);
  check("switch on: the add answers with the stored tag", shown.status === 200 && shown.body.added?.[0]?.fit === "likely" && (await stored(S, ithaca)) === "likely", `${shown.status} ${JSON.stringify(shown.body).slice(0, 200)}`);
  await call(C.token, "PUT", "/colleges/list-builder/settings", { studentsSeeLabels: false });
  const v1 = await addAs(S1, caltech);
  check("a v1 student's add keeps its tag", v1.status === 200 && v1.body.added?.[0]?.fit === "reach", `${v1.status} ${JSON.stringify(v1.body).slice(0, 200)}`);
}

await sql(`update public.profiles set list_match_v2 = false where id = '${C.id}'`);
