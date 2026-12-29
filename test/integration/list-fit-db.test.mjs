// Reach / Target / Safety is served by the API only (20261230100001, lib/fitColumns.ts; spec decision table "Labels
// switch, database"). Straight through PostgREST no client (student, counselor) can read a band column on the four
// list tables, while every other column still reads, and the API (persona API, LIST_MATCH_ENABLED off: everyone is
// v1 here) still shows the stored tag to the counselor and to the student on every path that showed it before: the
// board, a row edit, the student record, the older /student-colleges collection, recommendations and the exports.
// The hidden-labels (v2) student through the API is in list-v2-labels.test.mjs (LIST_V2_SUITE=1).
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const C = await user("fitdb-counselor");
const S = await studentOf(C, "fitdb-student");
const O = await studentOf(await user("fitdb-other"), "fitdb-outsider");
const [college, college2] = (await sql(`select string_agg(id::text, ',') from (select id from public.colleges order by name limit 2) x`)).split(",");

// ---- The grants: every column but the band ones, for every table ----
const HIDDEN = {
  student_colleges: ["fit"],
  student_college_recommendations: ["fit"],
  college_list_items: ["fit"],
  student_college_fit: ["fit", "admit_probability", "admit_prob_school", "admit_prob_region"],
};
for (const [table, hidden] of Object.entries(HIDDEN)) {
  const cols = (await sql(`select string_agg(column_name || ':' || has_column_privilege('authenticated', 'public.${table}', column_name, 'SELECT')::text || ':' || has_column_privilege('anon', 'public.${table}', column_name, 'SELECT')::text, ',' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = '${table}'`)).split(",");
  const wrong = cols.filter((c) => {
    const [name, auth, anon] = c.split(":");
    return hidden.includes(name) ? auth !== "false" : auth !== "true";
  });
  check(`${table}: authenticated reads every column but ${hidden.join(", ")} (a new column needs its own grant)`, wrong.length === 0, wrong.join(" "));
  check(`${table}: anon reads no column`, cols.every((c) => c.split(":")[2] === "false"));
  check(`${table}: writes unchanged (authenticated keeps INSERT/UPDATE)`, (await sql(`select has_table_privilege('authenticated', 'public.${table}', 'INSERT') and has_table_privilege('authenticated', 'public.${table}', 'UPDATE')`)) === "t");
}

// ---- Rows: the counselor tags a school Reach and recommends one as Target through the API ----
const add = await call(C.token, "POST", "/application/college-list", { studentId: S.id, collegeId: college, fit: "reach" });
check("the counselor adds a Reach through the API (the write still works) and sees the tag", add.status === 201 && add.body.fit === "reach", `${add.status} ${JSON.stringify(add.body).slice(0, 200)}`);
const rowId = add.body.id;
const rec = await call(C.token, "POST", "/application/college-list/recommendations", { studentId: S.id, collegeId: college2, fit: "target", why: "Strong program" });
check("the counselor recommends a Target and sees the tag", (rec.status === 201 || rec.status === 200) && rec.body.fit === "target", `${rec.status} ${JSON.stringify(rec.body).slice(0, 200)}`);
const recId = rec.body.id;
const variant = (await sql(`insert into public.college_list_variants (student_id, name, generated_by, created_by) values ('${S.id}', 'Fit test', 'counselor', '${C.id}') returning id`)).split("\n")[0].trim();
await sql(`insert into public.college_list_items (variant_id, student_id, name, fit) values ('${variant}', '${S.id}', 'Item U', 'likely')`);
await sql(`insert into public.student_college_fit (student_id, college_id, fit, admit_probability) values ('${S.id}', '${college}', 'reach', 0.12)`);
check("the stored tag is in the table", (await sql(`select fit from public.student_colleges where id = '${rowId}'`)) === "reach");

// ---- Straight through PostgREST ----
const refused = (r) => r.status >= 400 && (r.body?.code === "42501" || /permission denied/i.test(JSON.stringify(r.body)));
const asked = {
  student_colleges: "fit",
  student_college_recommendations: "fit",
  college_list_items: "fit",
  student_college_fit: "admit_probability",
};
for (const [table, col] of Object.entries(asked)) {
  for (const [who, tok] of [["the student", S.token], ["the counselor", C.token]]) {
    const r = await rest(tok, "GET", `/rest/v1/${table}?select=${col}&student_id=eq.${S.id}`);
    check(`PostgREST: ${who} can't read ${table}.${col}`, refused(r), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  }
  const star = await rest(S.token, "GET", `/rest/v1/${table}?student_id=eq.${S.id}`);
  check(`PostgREST: the student's select=* on ${table} is refused, not answered with the band`, refused(star), `${star.status} ${JSON.stringify(star.body).slice(0, 160)}`);
}
{
  const r = await rest(S.token, "GET", `/rest/v1/student_colleges?select=id,name,status,round&id=eq.${rowId}`);
  check("PostgREST: the student still reads their row's other columns", r.status === 200 && r.body.length === 1 && !("fit" in r.body[0]), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  const f = await rest(S.token, "GET", `/rest/v1/student_colleges?select=id&fit=eq.reach&student_id=eq.${S.id}`);
  check("PostgREST: filtering on fit is refused too (no guessing the band by filter)", refused(f), `${f.status} ${JSON.stringify(f.body).slice(0, 160)}`);
  const ord = await rest(S.token, "GET", `/rest/v1/student_colleges?select=id&order=fit&student_id=eq.${S.id}`);
  check("PostgREST: ordering by fit is refused", refused(ord), `${ord.status}`);
  const emb = await rest(S.token, "GET", `/rest/v1/profiles?select=id,student_colleges!student_colleges_student_id_fkey(fit)&id=eq.${S.id}`);
  check("PostgREST: an embedded read of fit is refused", refused(emb), `${emb.status} ${JSON.stringify(emb.body).slice(0, 160)}`);
  const o = await rest(O.token, "GET", `/rest/v1/student_colleges?select=id,name&id=eq.${rowId}`);
  check("PostgREST: another student still sees no row (RLS unchanged)", o.status === 200 && o.body.length === 0, `${o.status}`);
  const upd = await rest(C.token, "PATCH", `/rest/v1/student_colleges?id=eq.${rowId}`, { fit: "target" }, { Prefer: "return=minimal" });
  check("PostgREST: the counselor can still write fit (no read needed)", upd.status === 204 && (await sql(`select fit from public.student_colleges where id = '${rowId}'`)) === "target", `${upd.status}`);
  const sw = await rest(S.token, "PATCH", `/rest/v1/student_colleges?id=eq.${rowId}`, { fit: "likely" }, { Prefer: "return=minimal" });
  check("PostgREST: the student still can't set fit (trigger unchanged)", sw.status >= 400 && (await sql(`select fit from public.student_colleges where id = '${rowId}'`)) === "target", `${sw.status}`);
  await sql(`update public.student_colleges set fit = 'reach' where id = '${rowId}'`);
}

// ---- The API still serves the tag (persona API: v1 for everyone) ----
{
  const cb = await call(C.token, "GET", `/application/college-list?studentId=${S.id}`);
  check("API: the counselor's board shows the tag and the recommendation's", cb.status === 200 && cb.body.rows.find((r) => r.id === rowId)?.fit === "reach" && cb.body.recommendations.find((r) => r.id === recId)?.fit === "target", `${cb.status} ${JSON.stringify(cb.body).slice(0, 300)}`);
  const sb = await call(S.token, "GET", "/application/college-list");
  check("API: a v1 student's board shows the tag (unchanged)", sb.status === 200 && sb.body.rows.find((r) => r.id === rowId)?.fit === "reach", `${sb.status} ${JSON.stringify(sb.body.rows?.map((r) => r.fit))}`);
  const upd = await call(S.token, "PATCH", `/application/college-list/${rowId}`, { notes: "Visited" });
  check("API: a v1 student's row edit answers with the tag", upd.status === 200 && upd.body.fit === "reach" && upd.body.notes === "Visited", `${upd.status} ${JSON.stringify(upd.body).slice(0, 200)}`);
  const cupd = await call(C.token, "PATCH", `/application/college-list/${rowId}`, { fit: "target" });
  check("API: the counselor changes the tag and sees the new one", cupd.status === 200 && cupd.body.fit === "target", `${cupd.status} ${JSON.stringify(cupd.body).slice(0, 200)}`);
  await call(C.token, "PATCH", `/application/college-list/${rowId}`, { fit: "reach" });
  const recUpd = await call(C.token, "PATCH", `/application/college-list/recommendations/${recId}`, { fit: "likely" });
  check("API: a recommendation's tag changes and answers", recUpd.status === 200 && recUpd.body.fit === "likely", `${recUpd.status} ${JSON.stringify(recUpd.body).slice(0, 200)}`);
  const again = await call(C.token, "POST", "/application/college-list/recommendations", { studentId: S.id, collegeId: college2, why: "Still a fit" });
  check("API: recommending it again without a tag keeps the stored one", (again.status === 200 || again.status === 201) && again.body.fit === "likely", `${again.status} ${JSON.stringify(again.body).slice(0, 200)}`);
  const rec2 = await call(C.token, "GET", `/students/${S.id}`);
  check("API: the counselor's student record carries the tag", rec2.status === 200 && rec2.body.profile?.colleges?.find((c) => c.id === rowId)?.fit === "reach", `${rec2.status} ${JSON.stringify(rec2.body?.profile?.colleges ?? rec2.body).slice(0, 200)}`);
  const srec = await call(S.token, "GET", `/students/${S.id}`);
  check("API: a v1 student's own record carries the tag", srec.status === 200 && srec.body.profile?.colleges?.find((c) => c.id === rowId)?.fit === "reach", `${srec.status}`);
  const coll = await call(C.token, "GET", `/student-colleges?studentId=${S.id}`);
  check("API: the older /student-colleges list carries the tag", coll.status === 200 && coll.body.find?.((c) => c.id === rowId)?.fit === "reach", `${coll.status} ${JSON.stringify(coll.body).slice(0, 200)}`);
  const scoll = await call(S.token, "GET", "/student-colleges");
  check("API: ...and for the v1 student", scoll.status === 200 && scoll.body.find?.((c) => c.id === rowId)?.fit === "reach", `${scoll.status}`);
  const ex = await call(C.token, "GET", `/account/students/${S.id}/export`);
  const exRows = ex.body?.records ?? {};
  check("API: the counselor's export of the student has every list table with its band", ex.status === 200 && exRows.student_colleges?.find((r) => r.id === rowId)?.fit === "reach" && exRows.student_college_recommendations?.[0]?.fit === "likely" && exRows.college_list_items?.[0]?.fit === "likely" && Number(exRows.student_college_fit?.[0]?.admit_probability) === 0.12, `${ex.status} ${JSON.stringify(ex.body?.notIncluded)}`);
  check("API: ...and none of them is left out", !(ex.body?.notIncluded ?? []).some((t) => Object.keys(HIDDEN).includes(t)), JSON.stringify(ex.body?.notIncluded));
  const sex = await call(S.token, "GET", "/account/export");
  check("API: a v1 student's own export carries the band", sex.status === 200 && sex.body?.records?.student_colleges?.find((r) => r.id === rowId)?.fit === "reach", `${sex.status} ${JSON.stringify(sex.body?.notIncluded)}`);
  const del = await call(C.token, "DELETE", `/student-colleges/${rowId}?studentId=${S.id}`);
  check("API: deleting through the older collection still works (its returned row names columns)", del.status === 200, `${del.status} ${JSON.stringify(del.body).slice(0, 200)}`);
}
