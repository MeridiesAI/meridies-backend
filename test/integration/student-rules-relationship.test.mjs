// "Hide from the student" rules key on the relationship, not only the role (bug sweep 2026-11-28, D6 follow-up,
// migration 20261219000001). 20261216000003 stops a rostered student becoming a counselor; this checks the layer
// under it: even if some path DID change their role (forced here with triggers off, as postgres), the student still
// can't read their own counselor-only rows or change their own files' protected settings. Real database, through
// PostgREST with the student's own login.
import { check, rest, sql, user } from "./harness.mjs";

const counselor = await user("relrule-counselor");
const student = await user("relrule-student", "student");
await sql(`update public.profiles set counselor_id = '${counselor.id}' where id = '${student.id}'`);
const sid = student.id;
const one = (o) => o.split("\n")[0];

// Rows the student must never see: a hidden task (and a stage on it), a FERPA-waived letter, an IEP file.
const hiddenTask = one(await sql(`insert into public.deliverables (student_id, kind, title, visible_to_student) values ('${sid}', 'custom', 'HIDDEN-relrule counselor-only task', false) returning id`));
await sql(`insert into public.deliverable_stages (deliverable_id, student_id, name, sequence) values ('${hiddenTask}', '${sid}', 'Hidden stage', 0)`);
const shownTask = one(await sql(`insert into public.deliverables (student_id, kind, title, visible_to_student) values ('${sid}', 'custom', 'Shared task', true) returning id`));
const letter = one(await sql(`insert into public.documents (owner_id, student_id, storage_path, filename, kind, ferpa_waived) values ('${counselor.id}', '${sid}', 'x/relrule-letter-${sid}', 'letter.pdf', 'recommendation-letter', true) returning id`));
const iep = one(await sql(`insert into public.documents (owner_id, student_id, storage_path, filename, kind) values ('${counselor.id}', '${sid}', 'x/relrule-iep-${sid}', 'iep.pdf', 'iep-504') returning id`));
// A file the student uploaded themselves: visible, but its AI and FERPA settings are the counselor's.
const own = one(await sql(`insert into public.documents (owner_id, student_id, storage_path, filename, kind) values ('${sid}', '${sid}', 'x/relrule-own-${sid}', 'essay.pdf', 'essay') returning id`));

async function reads(label) {
  const tasks = await rest(student.token, "GET", `/rest/v1/deliverables?student_id=eq.${sid}&select=id`);
  const ids = (tasks.body ?? []).map((r) => r.id);
  check(`${label}: the shared task is visible`, tasks.status === 200 && ids.includes(shownTask), `${tasks.status} ${JSON.stringify(tasks.body)}`);
  check(`${label}: the hidden task is not`, !ids.includes(hiddenTask), JSON.stringify(ids));
  const stages = await rest(student.token, "GET", `/rest/v1/deliverable_stages?deliverable_id=eq.${hiddenTask}&select=id`);
  check(`${label}: nor its stage`, stages.status === 200 && stages.body.length === 0, `${stages.status} ${JSON.stringify(stages.body)}`);
  const docs = await rest(student.token, "GET", `/rest/v1/documents?student_id=eq.${sid}&select=id`);
  const docIds = (docs.body ?? []).map((r) => r.id);
  check(`${label}: their own upload is visible`, docs.status === 200 && docIds.includes(own), `${docs.status} ${JSON.stringify(docs.body)}`);
  check(`${label}: the FERPA-waived letter is not`, !docIds.includes(letter), JSON.stringify(docIds));
  check(`${label}: nor the IEP file`, !docIds.includes(iep), JSON.stringify(docIds));
  const flip = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${own}`, { ai_access: "excluded" }, { Prefer: "return=representation" });
  check(`${label}: changing their own file's AI setting is refused`, flip.status === 403, `${flip.status} ${JSON.stringify(flip.body)}`);
  const folder = await rest(student.token, "POST", `/rest/v1/folders`, { name: "Mine", student_id: sid, owner_id: sid });
  check(`${label}: creating a folder is refused`, folder.status >= 400, `${folder.status} ${JSON.stringify(folder.body)}`);
}

// ---- 1. As a student: unchanged ----------------------------------------------------------------------------------
await reads("student");

// ---- 2. Role forced to an approved counselor (no path allows this; simulate one that someday might) -------------
await sql(`set session_replication_role = replica; update public.profiles set role = 'counselor', counselor_approved_at = now(), counselor_approved_via = 'team' where id = '${sid}'`);
check("setup: the rostered student now has role counselor, approved", (await sql(`select role || ' ' || (counselor_approved_at is not null) || ' ' || (counselor_id is not null) from public.profiles where id = '${sid}'`)) === "counselor true true");
await reads("role forced to counselor");

// ---- 3. The counselor still sees everything ----------------------------------------------------------------------
const cTasks = await rest(counselor.token, "GET", `/rest/v1/deliverables?student_id=eq.${sid}&select=id`);
check("counselor: still sees the hidden task", (cTasks.body ?? []).some((r) => r.id === hiddenTask), `${cTasks.status} ${JSON.stringify(cTasks.body)}`);
const cDocs = await rest(counselor.token, "GET", `/rest/v1/documents?student_id=eq.${sid}&select=id`);
const cIds = (cDocs.body ?? []).map((r) => r.id);
check("counselor: still sees the letter and the IEP file", cIds.includes(letter) && cIds.includes(iep), JSON.stringify(cIds));

// Put the account back so the local database doesn't keep a rostered counselor.
await sql(`set session_replication_role = replica; update public.profiles set role = 'student', counselor_approved_at = null, counselor_approved_via = null where id = '${sid}'`);
