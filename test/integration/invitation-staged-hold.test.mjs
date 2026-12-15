// Bug sweep 2026-11-28, A2 (20261216000007): an invitation link is a bearer link, so whoever holds it can join, but
// the files and details the counselor staged for the invited student are filed only when the account that accepts
// is the invited address's own (confirmed sign-in email). Anyone else joins with nothing staged; the files and
// details stay with the invitation until the counselor confirms the student, through the API or straight through
// PostgREST alike.
import { randomUUID } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

// psql prints the command tag ("INSERT 0 1") after a RETURNING row; keep the first line.
const one = async (q) => (await sql(q)).split("\n")[0];
const count = async (q) => Number(await sql(q));

const c = await user("a2hold-counselor");

/** A pending invitation to `email` with one staged transcript and some drafted info, made the way the app does. */
async function stagedInvite(email, fullName) {
  const inv = await call(c.token, "POST", "/invites", { email, fullName });
  if (inv.status !== 201) throw new Error(`invite ${inv.status} ${JSON.stringify(inv.body).slice(0, 200)}`);
  const id = inv.body.id;
  const path = `${c.id}/${id}/${Date.now()}-${randomUUID().slice(0, 6)}-transcript.pdf`;
  const up = await fetch(`${SB}/storage/v1/object/student-documents/${path}`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${c.token}`, "Content-Type": "application/pdf" },
    body: Buffer.from("%PDF-1.4 a2"),
  });
  if (!up.ok) throw new Error(`upload ${up.status}`);
  const doc = await call(c.token, "POST", `/invites/${id}/documents`, { storagePath: path, filename: "transcript.pdf", kind: "transcript", mimeType: "application/pdf", sizeBytes: 11 });
  if (doc.status !== 201) throw new Error(`stage ${doc.status} ${JSON.stringify(doc.body).slice(0, 200)}`);
  const info = await call(c.token, "PATCH", `/invites/${id}/info`, { phone: "555-0199", sat: 1510, parentEmail: "parent.a2@example.com", privateNote: "A2 note" });
  if (info.status !== 200) throw new Error(`info ${info.status} ${JSON.stringify(info.body).slice(0, 200)}`);
  const token = await one(`select token from public.invitations where id = '${id}'`);
  return { id, token, path };
}

const filedFor = (studentId, path) =>
  count(`select count(*) from public.documents where storage_path = '${path}' and student_id = '${studentId}'`);
const satOf = (studentId) => one(`select coalesce(sat_superscore::text, '') from public.student_academics where student_id = '${studentId}'`);
const heldAt = (id) => one(`select coalesce(staged_held_at::text, '') from public.invitations where id = '${id}'`);
const card = async (id) => {
  const b = await call(c.token, "GET", "/invites/building");
  return Array.isArray(b.body) ? b.body.find((x) => x.id === id) : undefined;
};

// ---- the invited student's own account: filed at once (unchanged) --------------------------------------------
const own = await user("a2hold-own", "student");
const ownInv = await stagedInvite(own.email, "Own Student");
const ownAccept = await call(own.token, "POST", "/invites/accept", { token: ownInv.token });
check("the invited address's own account accepts", ownAccept.status === 200, `${ownAccept.status} ${JSON.stringify(ownAccept.body).slice(0, 160)}`);
check("...its staged transcript is filed as its document at once", (await filedFor(own.id, ownInv.path)) === 1);
check("...its drafted SAT is filled at once", (await satOf(own.id)) === "1510", await satOf(own.id));
check("...nothing is held", (await heldAt(ownInv.id)) === "");
check("...and nothing is left staged", (await count(`select count(*) from public.invitation_documents where invitation_id = '${ownInv.id}'`)) === 0);

// ---- a different account holding the link, through the API --------------------------------------------------
const intended = `a2hold-intended-${Date.now()}@test.local`;
const viaApiInv = await stagedInvite(intended, "Intended Student");
const stranger = await user("a2hold-stranger", "student");
const apiAccept = await call(stranger.token, "POST", "/invites/accept", { token: viaApiInv.token });
check("another account can still join through the link (bearer link by design)", apiAccept.status === 200, `${apiAccept.status} ${JSON.stringify(apiAccept.body).slice(0, 160)}`);
check("...it is now the counselor's student", (await one(`select counselor_id from public.profiles where id = '${stranger.id}'`)) === c.id);
check("...but the staged transcript is NOT filed as its document", (await count(`select count(*) from public.documents where storage_path = '${viaApiInv.path}'`)) === 0);
check("...the drafted SAT is NOT copied into its record", (await satOf(stranger.id)) === "", await satOf(stranger.id));
check("...no parent was added from the draft", (await count(`select count(*) from public.guardians where student_id = '${stranger.id}'`)) === 0);
check("...no private note was written", (await count(`select count(*) from public.student_private_notes where student_id = '${stranger.id}'`)) === 0);
check("...the file stays staged on the invitation", (await count(`select count(*) from public.invitation_documents where invitation_id = '${viaApiInv.id}'`)) === 1);
check("...and the invitation is marked held", (await heldAt(viaApiInv.id)) !== "");
const strangerFiles = await call(stranger.token, "GET", `/files/documents?studentId=${stranger.id}`);
check("...its own file list carries no transcript",
  strangerFiles.status === 200 && !JSON.stringify(strangerFiles.body ?? "").includes("transcript.pdf"), `${strangerFiles.status}`);

// The joined account can't read what is held, nor release it.
const peekDocs = await rest(stranger.token, "GET", `/rest/v1/invitation_documents?invitation_id=eq.${viaApiInv.id}&select=storage_path`);
check("the joined account reads no staged rows through PostgREST", peekDocs.status === 200 && peekDocs.body.length === 0, `${peekDocs.status} ${JSON.stringify(peekDocs.body).slice(0, 120)}`);
const peekInfo = await rest(stranger.token, "GET", `/rest/v1/invitations?id=eq.${viaApiInv.id}&select=info`);
check("...nor the drafted details", peekInfo.status === 200 && peekInfo.body.length === 0, `${peekInfo.status} ${JSON.stringify(peekInfo.body).slice(0, 120)}`);
const peekObj = await fetch(`${SB}/storage/v1/object/authenticated/student-documents/${viaApiInv.path}`, { headers: { apikey: ANON, Authorization: `Bearer ${stranger.token}` } });
check("...nor download the staged object", !peekObj.ok, `${peekObj.status}`);
const strangerRelease = await rest(stranger.token, "PATCH", `/rest/v1/invitations?id=eq.${viaApiInv.id}`, { confirmed_at: new Date().toISOString() }, { Prefer: "return=representation" });
check("...nor confirm itself to release them", strangerRelease.status >= 400 || (Array.isArray(strangerRelease.body) && strangerRelease.body.length === 0),
  `${strangerRelease.status} ${JSON.stringify(strangerRelease.body).slice(0, 120)}`);
check("...still held", (await heldAt(viaApiInv.id)) !== "" && (await count(`select count(*) from public.documents where storage_path = '${viaApiInv.path}'`)) === 0);

// The counselor's card says so.
const heldCard = await card(viaApiInv.id);
check("the New student card reads stagedHeld with the held file counted", heldCard?.stagedHeld === true && heldCard?.documentCount === 1,
  `held ${heldCard?.stagedHeld} count ${heldCard?.documentCount}`);
const ownCard = await card(ownInv.id);
check("...the invited student's own card does not", ownCard?.stagedHeld === false, `held ${ownCard?.stagedHeld}`);

// A client can't clear the hold by hand, not even the counselor.
const clear = await rest(c.token, "PATCH", `/rest/v1/invitations?id=eq.${viaApiInv.id}`, { staged_held_at: null });
check("the counselor can't clear staged_held_at directly (no column grant)", clear.status >= 400, `${clear.status} ${JSON.stringify(clear.body).slice(0, 120)}`);
const dismissOnly = await rest(c.token, "PATCH", `/rest/v1/invitations?id=eq.${viaApiInv.id}`, { full_name: "Intended Student" });
check("...and an unrelated edit leaves it held", dismissOnly.status < 300 && (await heldAt(viaApiInv.id)) !== "", `${dismissOnly.status}`);

// The counselor confirms the student who joined: everything is filed.
const confirm = await call(c.token, "PATCH", `/invites/${viaApiInv.id}`, { confirmed: true });
check("the counselor confirms the student", confirm.status === 200, `${confirm.status} ${JSON.stringify(confirm.body).slice(0, 160)}`);
check("...the hold is released", (await heldAt(viaApiInv.id)) === "");
check("...the transcript is filed as the student's document", (await filedFor(stranger.id, viaApiInv.path)) === 1);
check("...the SAT is filled", (await satOf(stranger.id)) === "1510", await satOf(stranger.id));
check("...the drafted parent is added", (await count(`select count(*) from public.guardians where student_id = '${stranger.id}' and email = 'parent.a2@example.com'`)) === 1);
check("...and nothing is left staged", (await count(`select count(*) from public.invitation_documents where invitation_id = '${viaApiInv.id}'`)) === 0);

// ---- a different account, straight through PostgREST ------------------------------------------------------
const rpcInv = await stagedInvite(`a2hold-intended2-${Date.now()}@test.local`, "Second Intended");
const rpcStranger = await user("a2hold-rpc", "student");
const rpcAccept = await rest(rpcStranger.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: rpcInv.token });
check("rpc/accept_invitation with the link joins", rpcAccept.status === 200, `${rpcAccept.status} ${JSON.stringify(rpcAccept.body).slice(0, 160)}`);
check("...but files nothing staged", (await count(`select count(*) from public.documents where storage_path = '${rpcInv.path}'`)) === 0);
check("...copies no drafted details", (await satOf(rpcStranger.id)) === "" && (await count(`select count(*) from public.guardians where student_id = '${rpcStranger.id}'`)) === 0);
check("...and holds them", (await heldAt(rpcInv.id)) !== "");

// The student leaves before the counselor confirms: a direct confirm releases nothing.
await sql(`update public.profiles set counselor_id = null where id = '${rpcStranger.id}'`);
const lateConfirm = await rest(c.token, "PATCH", `/rest/v1/invitations?id=eq.${rpcInv.id}`, { confirmed_at: new Date().toISOString() });
check("a confirm after the student left is written", lateConfirm.status < 300, `${lateConfirm.status} ${JSON.stringify(lateConfirm.body).slice(0, 120)}`);
check("...but releases nothing", (await heldAt(rpcInv.id)) !== "" && (await count(`select count(*) from public.documents where storage_path = '${rpcInv.path}'`)) === 0);

// ---- an unconfirmed sign-in email counts as someone else ------------------------------------------------------
const unconfirmed = await user("a2hold-unconfirmed", "student");
const unInv = await stagedInvite(unconfirmed.email, "Unconfirmed Student");
await sql(`update auth.users set email_confirmed_at = null where id = '${unconfirmed.id}'`);
const unAccept = await rest(unconfirmed.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: unInv.token });
check("an account whose address isn't confirmed joins", unAccept.status === 200, `${unAccept.status}`);
check("...with its staged files held", (await heldAt(unInv.id)) !== "" && (await count(`select count(*) from public.documents where storage_path = '${unInv.path}'`)) === 0);

// ---- an invitation with nothing staged is never marked held ---------------------------------------------------
const bare = await call(c.token, "POST", "/invites", { email: `a2hold-bare-${Date.now()}@test.local`, fullName: "Bare Student" });
const bareToken = await one(`select token from public.invitations where id = '${bare.body?.id}'`);
const bareStudent = await user("a2hold-bare", "student");
const bareAccept = await call(bareStudent.token, "POST", "/invites/accept", { token: bareToken });
check("a link with nothing staged joins as before", bareAccept.status === 200 && (await heldAt(bare.body?.id)) === "", `${bareAccept.status}`);
