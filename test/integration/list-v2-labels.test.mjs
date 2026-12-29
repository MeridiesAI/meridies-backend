// List builder v2, phase 3: the "students see reach / target / likely" switch end to end (lib/listV2Labels.ts
// studentHidesFit, routes/application.ts fitMask, routes/collegesV10.ts). Needs an API started with
// LIST_MATCH_ENABLED=true, so it runs only with LIST_V2_SUITE=1 (CI: its own step and API on :4102, after the persona
// suite). The persona suite (switch off) skips it; list-v2-form-api.test.mjs checks the kill switch there.
//
// Checked: a v2 student with the switch off gets one unlabelled tier and `fit` null on every list answer (the board,
// add, update); the switch on gives three bands and the stored fit; the counselor always sees bands and fit; a v1
// student's answers are unchanged (no version, no labelsHidden, fit shown).
import { call, check, sql, user } from "./harness.mjs";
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

const [college, college2] = (await sql(`select string_agg(id::text, ',') from (select id from public.colleges order by name limit 2) x`)).split(",");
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

await sql(`update public.profiles set list_match_v2 = false where id = '${C.id}'`);
