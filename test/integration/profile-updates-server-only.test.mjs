// Profile Update: only the server files a "filed update" (bug sweep 2026-11-28, R2-1 follow-up, 20261218000002).
// `profile_updates` is the log the counselor reads. A student could insert rows straight through PostgREST and skip
// every check the chat makes; now clients may only SELECT it and the API writes it with the service role.
//
// The chat turn needs a model: start the API with ANTHROPIC_API_KEY + ANTHROPIC_BASE_URL pointing at a local
// stand-in that answers a complete, confirmed activity (as the R2-1 sweep did). With no model the chat part is
// skipped and says so; POST /profile-updates/file (no model) still checks the API's own filing path.
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const counselor = await user("pu-server-counselor");
const student = await studentOf(counselor, "pu-server-student");
const other = await studentOf(counselor, "pu-server-other");

const logCount = (studentId) => sql(`select count(*) from public.profile_updates where student_id = '${studentId}'`).then(Number);

// A real sheet row the student owns, so a forged log row would otherwise have had something to point at.
const activity = await sql(`insert into public.activities (student_id, name, organization, position, source)
  values ('${student.id}', 'Chess', 'Chess', 'Member', 'manual') returning id`).then((s) => s.split("\n")[0]);
const forged = {
  student_id: student.id,
  kind: "activity",
  summary: "Founded a national nonprofit (forged)",
  filed_table: "activities",
  filed_id: activity,
  details: { organization: "Forged" },
};

// ---- The attack: straight through PostgREST ------------------------------------------------------------------
const ins = await rest(student.token, "POST", "/rest/v1/profile_updates", forged, { Prefer: "return=representation" });
check("PostgREST: a student's direct insert into profile_updates is refused", ins.status === 401 || ins.status === 403, `${ins.status} ${JSON.stringify(ins.body).slice(0, 160)}`);
check("...and no row appeared", (await logCount(student.id)) === 0);

const bulk = await rest(student.token, "POST", "/rest/v1/profile_updates", [forged, { ...forged, summary: "second" }], { Prefer: "return=representation" });
check("PostgREST: a batch insert is refused too", bulk.status >= 400, `${bulk.status}`);
const upsert = await rest(student.token, "POST", "/rest/v1/profile_updates", forged, { Prefer: "resolution=merge-duplicates,return=representation" });
check("PostgREST: an upsert is refused too", upsert.status >= 400, `${upsert.status}`);
check("...still no row", (await logCount(student.id)) === 0);

// ---- The normal filing path through the API (no model needed) ------------------------------------------------
const draft = {
  kind: "activity",
  organization: "Debate Team",
  position: "Captain",
  category: "Debate/Speech",
  description: "Led the varsity debate team to the state final.",
  gradeLevels: ["11"],
  hoursPerWeek: 5,
  weeksPerYear: 30,
};
const filedViaApi = await call(student.token, "POST", "/profile-updates/file", { draft });
check("API: POST /profile-updates/file still files (201)", filedViaApi.status === 201 && filedViaApi.body?.filed?.id, `${filedViaApi.status} ${JSON.stringify(filedViaApi.body).slice(0, 200)}`);
const fileRowId = filedViaApi.body?.filed?.id;
check("...one log row, for the student", (await logCount(student.id)) === 1);
const fileRow = await sql(`select filed_table || '|' || (select organization from public.activities a where a.id = u.filed_id) || '|' || coalesce(thread_id::text, '') from public.profile_updates u where id = '${fileRowId}'`);
check("...pointing at the sheet row the API wrote, with its thread", fileRow.startsWith("activities|Debate Team|") && fileRow.split("|")[2].length > 0, fileRow);

const incomplete = await call(student.token, "POST", "/profile-updates/file", { draft: { ...draft, position: null } });
check("API: the checks still hold (an incomplete record is 400, nothing logged)", incomplete.status === 400 && (await logCount(student.id)) === 1, `${incomplete.status}`);

// ---- The chat files end to end (needs a model or a stand-in) -------------------------------------------------
const turn = await call(student.token, "POST", "/profile-updates/chat", { message: "I started a robotics club this year, I run it, 4 hours a week" });
if (turn.status === 503) {
  console.log("  (skipped: the chat turn needs an API started with a model or a stand-in, see the file header)");
} else {
  check("API: a chat turn that completes the record files it (200)", turn.status === 200 && turn.body?.filed?.id, `${turn.status} ${JSON.stringify(turn.body).slice(0, 240)}`);
  check("...the thread is marked filed and points at the log row", turn.body?.thread?.status === "filed" && turn.body?.thread?.filedUpdateId === turn.body?.filed?.id,
    JSON.stringify({ s: turn.body?.thread?.status, f: turn.body?.thread?.filedUpdateId }));
  check("...two log rows now", (await logCount(student.id)) === 2);
}

// ---- Update and delete: refused, nothing changes --------------------------------------------------------------
const upd = await rest(student.token, "PATCH", `/rest/v1/profile_updates?id=eq.${fileRowId}`, { summary: "Rewritten (forged)" }, { Prefer: "return=representation" });
check("PostgREST: a student's update is refused", upd.status >= 400 || (Array.isArray(upd.body) && upd.body.length === 0), `${upd.status} ${JSON.stringify(upd.body).slice(0, 120)}`);
const del = await rest(student.token, "DELETE", `/rest/v1/profile_updates?id=eq.${fileRowId}`, undefined, { Prefer: "return=representation" });
check("PostgREST: a student's delete is refused", del.status >= 400 || (Array.isArray(del.body) && del.body.length === 0), `${del.status} ${JSON.stringify(del.body).slice(0, 120)}`);
const summaryNow = await sql(`select summary from public.profile_updates where id = '${fileRowId}'`);
check("...the row is still there, unchanged", summaryNow.length > 0 && !summaryNow.includes("forged"), summaryNow);
const cUpd = await rest(counselor.token, "PATCH", `/rest/v1/profile_updates?id=eq.${fileRowId}`, { summary: "Counselor edit" });
const cIns = await rest(counselor.token, "POST", "/rest/v1/profile_updates", forged);
check("PostgREST: the counselor can't insert or update the log either", cIns.status >= 400 && (cUpd.status >= 400 || (await sql(`select summary from public.profile_updates where id = '${fileRowId}'`)) !== "Counselor edit"), `${cIns.status} ${cUpd.status}`);

// ---- Reading is unchanged ------------------------------------------------------------------------------------
const mine = await call(student.token, "GET", "/profile-updates");
check("API: the student still reads their filed updates", mine.status === 200 && mine.body.updates.some((u) => u.id === fileRowId), `${mine.status}`);
const theirs = await call(counselor.token, "GET", `/students/${student.id}/profile-updates`);
check("API: the counselor still reads the filed update", theirs.status === 200 && theirs.body.updates.some((u) => u.id === fileRowId && u.summary.includes("Debate Team")),
  `${theirs.status} ${JSON.stringify(theirs.body).slice(0, 200)}`);
const direct = await rest(counselor.token, "GET", `/rest/v1/profile_updates?student_id=eq.${student.id}&select=id`);
check("PostgREST: the counselor's own read still works", direct.status === 200 && direct.body.some((r) => r.id === fileRowId), `${direct.status}`);
const peek = await rest(other.token, "GET", `/rest/v1/profile_updates?student_id=eq.${student.id}&select=id`);
check("PostgREST: another student reads none of them", peek.status === 200 && peek.body.length === 0, `${peek.status}`);
