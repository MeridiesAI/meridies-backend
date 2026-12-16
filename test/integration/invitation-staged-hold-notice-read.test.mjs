// A2 follow-up (20261218000001): the "Someone other than ... joined" bell notice (20261217000002) is marked read the
// moment the counselor's Confirm releases the held files and details. Only that hold's notice, only for that
// counselor: their other notices and another counselor's stay as they were.
import { randomUUID } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

const one = async (q) => (await sql(q)).split("\n")[0];

const c = await user("a2read-counselor");
const o = await user("a2read-other");

async function heldInvite(counselor, tag) {
  const email = `a2read-${tag}-${Date.now()}@test.local`;
  const inv = await call(counselor.token, "POST", "/invites", { email, fullName: `Intended ${tag}` });
  if (inv.status !== 201) throw new Error(`invite ${inv.status} ${JSON.stringify(inv.body).slice(0, 200)}`);
  const id = inv.body.id;
  const path = `${counselor.id}/${id}/${Date.now()}-${randomUUID().slice(0, 6)}-transcript.pdf`;
  const up = await fetch(`${SB}/storage/v1/object/student-documents/${path}`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${counselor.token}`, "Content-Type": "application/pdf" },
    body: Buffer.from("%PDF-1.4 a2read"),
  });
  if (!up.ok) throw new Error(`upload ${up.status}`);
  const doc = await call(counselor.token, "POST", `/invites/${id}/documents`, { storagePath: path, filename: "transcript.pdf", kind: "transcript", mimeType: "application/pdf" });
  if (doc.status !== 201) throw new Error(`stage ${doc.status}`);
  const token = await one(`select token from public.invitations where id = '${id}'`);
  const stranger = await user(`a2read-stranger-${tag}`, "student");
  const acc = await call(stranger.token, "POST", "/invites/accept", { token });
  if (acc.status !== 200) throw new Error(`accept ${acc.status}`);
  const noticeId = await one(`select id from public.notifications where recipient_id = '${counselor.id}' and student_id = '${stranger.id}' and title like 'Someone other than%'`);
  if (!noticeId) throw new Error(`no hold notice for ${tag}`);
  return { id, stranger, noticeId };
}

const readAt = (id) => one(`select coalesce(read_at::text, '') from public.notifications where id = '${id}'`);
const heldAt = (id) => one(`select coalesce(staged_held_at::text, '') from public.invitations where id = '${id}'`);

const a = await heldInvite(c, "a");
const b = await heldInvite(c, "b");
const theirs = await heldInvite(o, "o");

// Other notices of the same counselor, about the same student: a system notice, and an invite-kind normal one
// (the shape of the intake "submitted" notice).
const sysId = await one(`insert into public.notifications (recipient_id, student_id, kind, urgency, title)
  values ('${c.id}', '${a.stranger.id}', 'system', 'normal', 'Unrelated') returning id`);
const intakeId = await one(`insert into public.notifications (recipient_id, student_id, kind, urgency, title, href, created_by)
  values ('${c.id}', '${a.stranger.id}', 'invite', 'normal', 'Intake sent', '/dashboard/counselor#student-profiles', '${a.stranger.id}') returning id`);

check("before Confirm: the hold's notice is unread", (await heldAt(a.id)) !== "" && (await readAt(a.noticeId)) === "");

// A plain edit is not a Confirm: nothing moves.
await call(c.token, "PATCH", `/invites/${a.id}`, { fullName: "Intended a2" });
check("an edit of the card leaves it unread", (await readAt(a.noticeId)) === "");

const confirm = await call(c.token, "PATCH", `/invites/${a.id}`, { confirmed: true });
check("the counselor confirms through the API and the hold is released", confirm.status === 200 && (await heldAt(a.id)) === "", `${confirm.status}`);
check("...and the hold's notice is now read", (await readAt(a.noticeId)) !== "");
check("...the counselor's other hold notice is still unread", (await readAt(b.noticeId)) === "");
check("...their unrelated notices about the same student are untouched", (await readAt(sysId)) === "" && (await readAt(intakeId)) === "");
check("...and another counselor's hold notice is untouched", (await readAt(theirs.noticeId)) === "");

// The database covers every path: a Confirm straight through PostgREST with the counselor's own token.
const direct = await rest(c.token, "PATCH", `/rest/v1/invitations?id=eq.${b.id}`, { confirmed_at: new Date().toISOString() });
check("a Confirm straight through PostgREST releases the hold", direct.status < 300 && (await heldAt(b.id)) === "", `${direct.status} ${JSON.stringify(direct.body).slice(0, 120)}`);
check("...and reads that hold's notice too", (await readAt(b.noticeId)) !== "");
check("...still nothing else of this counselor's moved", (await readAt(sysId)) === "" && (await readAt(intakeId)) === "");
check("...nor the other counselor's", (await readAt(theirs.noticeId)) === "");

// Another counselor can't release (or read) someone else's hold.
const foreign = await rest(o.token, "PATCH", `/rest/v1/invitations?id=eq.${a.id}`, { confirmed_at: new Date().toISOString() });
check("another counselor's PATCH on this invitation changes nothing", foreign.status < 300 ? (foreign.body?.length ?? 0) === 0 : true, `${foreign.status}`);

// A notice the counselor already read keeps its own read time.
await sql(`update public.notifications set read_at = '2026-01-01T00:00:00Z' where id = '${theirs.noticeId}'`);
const before = await readAt(theirs.noticeId);
const oConfirm = await call(o.token, "PATCH", `/invites/${theirs.id}`, { confirmed: true });
check("a notice already read keeps its read time on Confirm", oConfirm.status === 200 && (await heldAt(theirs.id)) === "" && (await readAt(theirs.noticeId)) === before, `${oConfirm.status} ${await readAt(theirs.noticeId)}`);
