// Learning support is the primary Consultant's alone (bug sweep 2026-11-28, D2; migration 20261216000005).
// A collaborator, read-only or write, used to read and overwrite the note straight through PostgREST because the
// policy was `is_counselor_of`, which admits every student_collaborators row. Real API, real database.
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const primary = await user("ls-primary");
const readCollab = await user("ls-read-collab");
const writeCollab = await user("ls-write-collab");
const student = await studentOf(primary, "ls-student");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values
  ('${student.id}', '${readCollab.id}', 'read'), ('${student.id}', '${writeCollab.id}', 'write')`);

const SECRET = "D2 SECRET: IEP, extended time on tests";
const stored = () => sql(`select need_level || '|' || coalesce(notes, '') from public.student_learning_support where student_id = '${student.id}'`);

// ---- The primary Consultant: saves and reads through the API, as before -----------------------------------------
const put = await call(primary.token, "PUT", `/students/${student.id}/learning-support`, { needLevel: "enhanced", notes: SECRET });
check("the primary Consultant saves the note (200)", put.status === 200 && put.body.notes === SECRET, `${put.status} ${JSON.stringify(put.body)}`);
const got = await call(primary.token, "GET", `/students/${student.id}/learning-support`);
check("...and reads it back", got.status === 200 && got.body.needLevel === "enhanced" && got.body.notes === SECRET, `${got.status} ${JSON.stringify(got.body)}`);
const own = await rest(primary.token, "GET", `/rest/v1/student_learning_support?student_id=eq.${student.id}&select=notes`);
check("the primary Consultant still reads it straight through PostgREST", own.status === 200 && own.body?.[0]?.notes === SECRET, `${own.status} ${JSON.stringify(own.body)}`);

for (const [who, c] of [["a read-only collaborator", readCollab], ["a write collaborator", writeCollab]]) {
  // ---- The API: refused --------------------------------------------------------------------------------------------
  const g = await call(c.token, "GET", `/students/${student.id}/learning-support`);
  check(`${who}: the route refuses the read`, [403, 404].includes(g.status) && !JSON.stringify(g.body).includes("D2 SECRET"), `${g.status} ${JSON.stringify(g.body)}`);
  const p = await call(c.token, "PUT", `/students/${student.id}/learning-support`, { needLevel: "none", notes: "overwritten via API" });
  check(`${who}: the route refuses the write`, [403, 404].includes(p.status), `${p.status} ${JSON.stringify(p.body)}`);

  // ---- PostgREST: 0 rows, every write refused or a no-op -----------------------------------------------------------
  const r = await rest(c.token, "GET", `/rest/v1/student_learning_support?student_id=eq.${student.id}`);
  check(`${who}: PostgREST read returns zero rows`, r.status === 200 && Array.isArray(r.body) && r.body.length === 0, `${r.status} ${JSON.stringify(r.body)}`);
  const patch = await rest(c.token, "PATCH", `/rest/v1/student_learning_support?student_id=eq.${student.id}`, { notes: "overwritten via PostgREST", need_level: "none" }, { Prefer: "return=representation" });
  check(`${who}: PostgREST PATCH changes nothing`, (patch.status >= 400 || (Array.isArray(patch.body) && patch.body.length === 0)) && (await stored()) === `enhanced|${SECRET}`, `${patch.status} ${JSON.stringify(patch.body)}`);
  const upsert = await rest(c.token, "POST", `/rest/v1/student_learning_support?on_conflict=student_id`, { student_id: student.id, need_level: "none", notes: "upserted" }, { Prefer: "resolution=merge-duplicates,return=representation" });
  check(`${who}: PostgREST upsert is refused`, upsert.status >= 400 && (await stored()) === `enhanced|${SECRET}`, `${upsert.status} ${JSON.stringify(upsert.body)}`);
  const del = await rest(c.token, "DELETE", `/rest/v1/student_learning_support?student_id=eq.${student.id}`, undefined, { Prefer: "return=representation" });
  check(`${who}: PostgREST DELETE removes nothing`, (del.status >= 400 || (Array.isArray(del.body) && del.body.length === 0)) && (await stored()) === `enhanced|${SECRET}`, `${del.status} ${JSON.stringify(del.body)}`);
}

// A collaborator can't plant a note on a shared student who has none yet either (INSERT, not only UPDATE).
const fresh = await studentOf(primary, "ls-fresh");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${fresh.id}', '${writeCollab.id}', 'write')`);
const ins = await rest(writeCollab.token, "POST", "/rest/v1/student_learning_support", { student_id: fresh.id, need_level: "comprehensive", notes: "planted" });
check("a write collaborator can't insert a new note", ins.status >= 400 && (await sql(`select count(*) from public.student_learning_support where student_id = '${fresh.id}'`)) === "0", `${ins.status} ${JSON.stringify(ins.body)}`);

// The primary Consultant's write still works after all that, and the note is what they last saved.
const put2 = await call(primary.token, "PUT", `/students/${student.id}/learning-support`, { needLevel: "standard", notes: "updated by primary" });
check("the primary Consultant still updates it", put2.status === 200 && (await stored()) === "standard|updated by primary", `${put2.status} ${await stored()}`);

// A primary Consultant whose approval is revoked loses it (is_counselor still asked).
await sql(`update public.profiles set counselor_approved_at = null where id = '${primary.id}'`);
const revoked = await rest(primary.token, "GET", `/rest/v1/student_learning_support?student_id=eq.${student.id}`);
check("an unapproved primary Consultant reads nothing", revoked.status === 200 && Array.isArray(revoked.body) && revoked.body.length === 0, `${revoked.status} ${JSON.stringify(revoked.body)}`);
await sql(`update public.profiles set counselor_approved_at = now() where id = '${primary.id}'`);
