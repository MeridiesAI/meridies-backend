// Staged invitation documents can't claim someone else's file (bug sweep 2026-11-28, C1; migration 20261216000004).
// A counselor used to stage any path straight through PostgREST and have a throwaway student accept: the accept
// trigger (SECURITY DEFINER) filed it as a `documents` row owned by the counselor, skipping every path guard, so they
// could download, delete and AI-read a file that had lost its row. Now the API and the database both refuse the path,
// and the accept trigger files only the counselor's own staging paths. The legitimate flow is unchanged.
import { randomUUID } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

const one = async (q) => (await sql(q)).split("\n")[0];
const count = async (q) => Number(await sql(q));

const c = await user("c1-counselor");
const victim = await user("c1-victim", "student");

async function upload(who, path, body = "%PDF-1.4 secret", type = "application/pdf") {
  return fetch(`${SB}/storage/v1/object/student-documents/${path}`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${who.token}`, "Content-Type": type },
    body: Buffer.from(body),
  });
}
const invite = async (tag) => {
  const s = await user(tag, "student");
  const email = await one(`select email from public.profiles where id = '${s.id}'`);
  const id = await one(
    `insert into public.invitations (counselor_id, email, token, source, full_name) values ('${c.id}', '${email}', '${tag}-${Date.now()}-${randomUUID()}', 'intake', 'C1 Student') returning id`
  );
  const token = await one(`select token from public.invitations where id = '${id}'`);
  return { s, id, token };
};
const pathFor = (inv, name) => `${c.id}/${inv}/${Date.now()}-${randomUUID().slice(0, 6)}-${name}`;
const restInsert = (row) =>
  rest(c.token, "POST", "/rest/v1/invitation_documents", row, { Prefer: "return=representation" });
const refused = (r) => r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0);

// The victim's file: uploaded by the student at their own path, then its row gone (account deletion, AxIS trash...).
const victimPath = `${victim.id}/${Date.now()}-transcript.pdf`;
check("the victim's object is uploaded", (await upload(victim, victimPath)).ok);
check("...and has no documents row", (await count(`select count(*) from public.documents where storage_path = '${victimPath}'`)) === 0);
const visibleToCounselor = async () => {
  const r = await rest(c.token, "POST", "/storage/v1/object/list/student-documents", { prefix: victim.id, limit: 100 });
  return Array.isArray(r.body) ? r.body.length : -1;
};
check("the counselor sees none of the victim's objects to begin with", (await visibleToCounselor()) === 0);

const att = await invite("c1-throwaway");

// ---- The API refuses it (as before) ------------------------------------------------------------------------------
const viaApi = await call(c.token, "POST", `/invites/${att.id}/documents`, { storagePath: victimPath, filename: "transcript.pdf" });
check("API: staging another user's path is refused (400)", viaApi.status === 400, `${viaApi.status}`);

// ---- ...and straight through PostgREST -----------------------------------------------------------------------------
const base = { invitation_id: att.id, counselor_id: c.id, filename: "transcript.pdf", kind: "transcript" };
const direct = await restInsert({ ...base, storage_path: victimPath });
check("PostgREST: inserting another user's path is refused", refused(direct), `${direct.status} ${JSON.stringify(direct.body).slice(0, 160)}`);
const otherInv = await restInsert({ ...base, storage_path: `${c.id}/${randomUUID()}/1-x.pdf` });
check("PostgREST: a path under another invitation is refused", refused(otherInv), `${otherInv.status}`);
const deep = await restInsert({ ...base, storage_path: `${c.id}/${att.id}/a/b.pdf` });
check("PostgREST: an extra folder level is refused", refused(deep), `${deep.status}`);
const dots = await restInsert({ ...base, storage_path: `${c.id}/${att.id}/..` });
check("PostgREST: a '..' segment is refused", refused(dots), `${dots.status}`);
const svgPath = pathFor(att.id, "logo.svg");
const svg = await restInsert({ ...base, storage_path: svgPath, filename: "logo.svg", mime_type: "image/svg+xml" });
check("PostgREST: SVG is refused", refused(svg), `${svg.status}`);

// INSERT a fine path, then UPDATE it to the victim's.
const okPath = pathFor(att.id, "mine.pdf");
check("the counselor uploads their own staged file", (await upload(c, okPath)).ok);
const okRow = await restInsert({ ...base, storage_path: okPath, filename: "mine.pdf" });
check("PostgREST: the counselor's own staging path still inserts", okRow.status === 201 && okRow.body?.[0]?.id, `${okRow.status} ${JSON.stringify(okRow.body).slice(0, 160)}`);
const okId = okRow.body?.[0]?.id;
const patch = await rest(c.token, "PATCH", `/rest/v1/invitation_documents?id=eq.${okId}`, { storage_path: victimPath }, { Prefer: "return=representation" });
check("PostgREST: changing a staged row's path is refused", refused(patch), `${patch.status} ${JSON.stringify(patch.body).slice(0, 160)}`);
check("...and the row keeps its path", (await one(`select storage_path from public.invitation_documents where id = '${okId}'`)) === okPath);
const rename = await rest(c.token, "PATCH", `/rest/v1/invitation_documents?id=eq.${okId}`, { filename: "evil.svg", mime_type: "image/svg+xml" }, { Prefer: "return=representation" });
check("PostgREST: changing a staged row's name or type is refused", refused(rename), `${rename.status}`);

// A row written around the API before this migration (simulated as postgres): the accept trigger must not file it.
await sql(`insert into public.invitation_documents (invitation_id, counselor_id, storage_path, filename, kind)
  values ('${att.id}', '${c.id}', '${victimPath}', 'transcript.pdf', 'transcript')`);
const accept = await call(att.s.token, "POST", "/invites/accept", { token: att.token });
check("the throwaway student accepts", accept.status === 200, `${accept.status} ${JSON.stringify(accept.body).slice(0, 160)}`);
check("accept: the victim's file is NOT filed as a document", (await count(`select count(*) from public.documents where storage_path = '${victimPath}'`)) === 0);
check("...the counselor still sees none of the victim's objects", (await visibleToCounselor()) === 0);
check("...the counselor's own staged file IS filed in the student's folder",
  (await one(`select (owner_id = '${c.id}' and student_id = '${att.s.id}')::text from public.documents where storage_path = '${okPath}'`)) === "true");
check("...and no staged row is left", (await count(`select count(*) from public.invitation_documents where invitation_id = '${att.id}'`)) === 0);
const listed = await call(c.token, "GET", `/files/documents?studentId=${att.s.id}`);
check("the counselor lists only their own file through Files",
  listed.status === 200 && listed.body.some((d) => d.filename === "mine.pdf") && !listed.body.some((d) => d.storagePath === victimPath), `${listed.status}`);

// ---- The legitimate API flow, including a resend (the row moves to a new invitation; its path keeps the old id) ----
const legit = await invite("c1-legit");
const p = pathFor(legit.id, "essay.pdf");
await upload(c, p);
const add = await call(c.token, "POST", `/invites/${legit.id}/documents`, { storagePath: p, filename: "essay.pdf", kind: "essay" });
check("API: staging the counselor's own path works (201)", add.status === 201, `${add.status} ${JSON.stringify(add.body).slice(0, 160)}`);
const resend = await call(c.token, "POST", `/invites/${legit.id}/resend`);
const newId = resend.body?.id;
check("resend makes a new invitation and the file follows it",
  Boolean(newId) && (await count(`select count(*) from public.invitation_documents where invitation_id = '${newId}'`)) === 1, `${resend.status}`);
const newToken = await one(`select token from public.invitations where id = '${newId}'`);
const ok = await call(legit.s.token, "POST", "/invites/accept", { token: newToken });
check("the real student accepts", ok.status === 200, `${ok.status}`);
check("...and the resent file is filed in their folder",
  (await one(`select (student_id = '${legit.s.id}' and owner_id = '${c.id}')::text from public.documents where storage_path = '${p}'`)) === "true");
