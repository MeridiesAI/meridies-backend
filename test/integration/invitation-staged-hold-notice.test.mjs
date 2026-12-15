// A2 follow-up (20261217000002): when someone other than the invited address joins and the staged files and details
// are held (20261216000007), the counselor is told once, in plain words (who joined vs. who was invited), by a bell
// notification the database writes and one email from POST /invites/accept, and the New student card lists the held
// files by name. Nobody else hears or sees it: not the account that joined, not another counselor.
import { randomUUID } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

const one = async (q) => (await sql(q)).split("\n")[0];
const count = async (q) => Number(await sql(q));

const c = await user("a2note-counselor");
const other = await user("a2note-other");

async function stagedInvite(email, fullName, { files = ["transcript.pdf"], info = true } = {}) {
  const inv = await call(c.token, "POST", "/invites", { email, fullName });
  if (inv.status !== 201) throw new Error(`invite ${inv.status} ${JSON.stringify(inv.body).slice(0, 200)}`);
  const id = inv.body.id;
  for (const filename of files) {
    const path = `${c.id}/${id}/${Date.now()}-${randomUUID().slice(0, 6)}-${filename}`;
    const up = await fetch(`${SB}/storage/v1/object/student-documents/${path}`, {
      method: "POST",
      headers: { apikey: ANON, Authorization: `Bearer ${c.token}`, "Content-Type": "application/pdf" },
      body: Buffer.from("%PDF-1.4 a2note"),
    });
    if (!up.ok) throw new Error(`upload ${up.status}`);
    const doc = await call(c.token, "POST", `/invites/${id}/documents`, { storagePath: path, filename, kind: "transcript", mimeType: "application/pdf" });
    if (doc.status !== 201) throw new Error(`stage ${doc.status} ${JSON.stringify(doc.body).slice(0, 200)}`);
  }
  if (info) {
    const r = await call(c.token, "PATCH", `/invites/${id}/info`, { sat: 1490, privateNote: "A2 notice note" });
    if (r.status !== 200) throw new Error(`info ${r.status}`);
  }
  return { id, token: await one(`select token from public.invitations where id = '${id}'`) };
}

const notices = (studentId) =>
  count(`select count(*) from public.notifications where recipient_id = '${c.id}' and student_id = '${studentId}' and kind = 'invite' and title like 'Someone other than%'`);
const noticesTo = (recipient) =>
  count(`select count(*) from public.notifications where recipient_id = '${recipient}' and title like 'Someone other than%'`);
const emails = (studentId) =>
  count(`select count(*) from public.message_deliveries where recipient_id = '${c.id}' and student_id = '${studentId}' and template = 'staged-hold-counselor'`);
const card = async (token, id) => {
  const b = await call(token, "GET", "/invites/building");
  return Array.isArray(b.body) ? b.body.find((x) => x.id === id) : undefined;
};

// ---- the invited address's own account: no notice ---------------------------------------------------------------
const own = await user("a2note-own", "student");
const ownInv = await stagedInvite(own.email, "Own Student");
const ownAccept = await call(own.token, "POST", "/invites/accept", { token: ownInv.token });
check("the invited address's own account joins", ownAccept.status === 200, `${ownAccept.status}`);
check("...no hold, so no bell notice", (await notices(own.id)) === 0);
check("...and no email", (await emails(own.id)) === 0);
const ownCard = await card(c.token, ownInv.id);
check("...its card is not held and lists no held files", ownCard?.stagedHeld === false && ownCard?.joinedEmail === null && Array.isArray(ownCard?.heldFiles) && ownCard.heldFiles.length === 0,
  JSON.stringify({ h: ownCard?.stagedHeld, j: ownCard?.joinedEmail, f: ownCard?.heldFiles }));

// ---- someone else joins through the API: one notice, one email ------------------------------------------------
const intended = `a2note-intended-${Date.now()}@test.local`;
const inv = await stagedInvite(intended, "Intended Student", { files: ["transcript.pdf", "iep-plan.pdf"] });
const stranger = await user("a2note-stranger", "student");
const accept = await call(stranger.token, "POST", "/invites/accept", { token: inv.token });
check("another account joins with the link", accept.status === 200, `${accept.status} ${JSON.stringify(accept.body).slice(0, 160)}`);
check("...the response carries nothing about the invited address or the hold",
  !JSON.stringify(accept.body).includes(intended) && !/held|on hold|iep-plan/i.test(JSON.stringify(accept.body)));
check("the counselor gets exactly one bell notice", (await notices(stranger.id)) === 1, String(await notices(stranger.id)));
const row = JSON.parse(await one(`select row_to_json(n) from public.notifications n where recipient_id = '${c.id}' and student_id = '${stranger.id}' and title like 'Someone other than%'`));
check("...titled with the invited address", row.title === `Someone other than ${intended} joined with your invitation`, row.title);
check("...saying who joined, by sign-in email", row.body.includes(stranger.email.toLowerCase()) && row.body.includes(`invitation you sent to ${intended}`), row.body);
check("...that the 2 files and the details are on hold until they confirm",
  row.body.includes("The 2 files and the details you added for this student are on hold") && /Confirm only if it is your student/.test(row.body), row.body);
check("...listing the held files by name", JSON.stringify(row.action_items) === JSON.stringify(["transcript.pdf", "iep-plan.pdf"]), JSON.stringify(row.action_items));
check("...high urgency, linking to the New student card", row.urgency === "high" && row.href === "/dashboard/counselor#student-profiles", `${row.urgency} ${row.href}`);
check("the counselor gets exactly one email", (await emails(stranger.id)) === 1, String(await emails(stranger.id)));
const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
async function mailTo(address) {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
    const list = (await r.json()).messages ?? [];
    if (list.length) return Promise.all(list.map(async (m) => (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json()));
    await new Promise((res) => setTimeout(res, 250));
  }
  return [];
}
const mails = (await mailTo(c.email)).filter((m) => (m.Subject ?? "").includes(intended));
const mailText = mails.map((m) => m.Text ?? "").join("\n");
check("...in the same words: who joined, who was invited, the files on hold",
  mails.length === 1 && mailText.includes(stranger.email.toLowerCase()) && mailText.includes(`invitation you sent to ${intended}`)
    && mailText.includes("on hold") && mailText.includes("iep-plan.pdf"), `${mails.length} ${mailText.slice(0, 300)}`);
const leaked = await mailTo(stranger.email);
check("...and the account that joined is emailed nothing about it", !leaked.some((m) => (m.Subject ?? "").includes("Someone other than")));
check("another counselor hears nothing", (await noticesTo(other.id)) === 0);

// The joining account can't see the notice through the API or PostgREST.
const mine = await call(stranger.token, "GET", "/notifications");
check("the joined account's own bell has no such notice",
  mine.status === 200 && !JSON.stringify(mine.body).includes(intended) && !JSON.stringify(mine.body).includes("Someone other than"), `${mine.status}`);
const peek = await rest(stranger.token, "GET", `/rest/v1/notifications?id=eq.${row.id}&select=id,title`);
check("...nor read it through PostgREST", peek.status === 200 && peek.body.length === 0, `${peek.status} ${JSON.stringify(peek.body).slice(0, 120)}`);
const otherPeek = await rest(other.token, "GET", `/rest/v1/notifications?id=eq.${row.id}&select=id`);
check("...nor can another counselor", otherPeek.status === 200 && otherPeek.body.length === 0, `${otherPeek.status}`);

// The card: who joined, and the held files by name, for the owning counselor only.
const held = await card(c.token, inv.id);
check("the card reads held, with the joined account's email beside the invited one",
  held?.stagedHeld === true && held?.joinedEmail === stranger.email.toLowerCase() && held?.email === intended,
  JSON.stringify({ h: held?.stagedHeld, j: held?.joinedEmail, e: held?.email }));
check("...and lists the held files by name", JSON.stringify(held?.heldFiles) === JSON.stringify(["transcript.pdf", "iep-plan.pdf"]), JSON.stringify(held?.heldFiles));
check("...names only: no storage path or id leaks into the list", !JSON.stringify(held?.heldFiles).includes(c.id));
check("another counselor's building list has no such card", (await card(other.token, inv.id)) === undefined);
const docs = await call(c.token, "GET", `/invites/${inv.id}/documents`);
check("GET /invites/:id/documents lists the held files for the owning counselor",
  docs.status === 200 && Array.isArray(docs.body) && docs.body.length === 2, `${docs.status} ${JSON.stringify(docs.body).slice(0, 160)}`);
const otherDocs = await call(other.token, "GET", `/invites/${inv.id}/documents`);
check("...and nothing to another counselor", otherDocs.status === 404 || (otherDocs.status === 200 && otherDocs.body.length === 0), `${otherDocs.status} ${JSON.stringify(otherDocs.body).slice(0, 120)}`);
const studentDocs = await call(stranger.token, "GET", `/invites/${inv.id}/documents`);
check("...nor to the account that joined", studentDocs.status === 403, `${studentDocs.status}`);
const studentBuilding = await call(stranger.token, "GET", "/invites/building");
check("...which can't read the building list either", studentBuilding.status === 403, `${studentBuilding.status}`);

// Later writes never repeat the notice: an edit, and the Confirm that releases the hold.
await call(c.token, "PATCH", `/invites/${inv.id}`, { fullName: "Intended Student B" });
const confirm = await call(c.token, "PATCH", `/invites/${inv.id}`, { confirmed: true });
check("the counselor confirms and the hold is released", confirm.status === 200 && (await one(`select coalesce(staged_held_at::text, '') from public.invitations where id = '${inv.id}'`)) === "", `${confirm.status}`);
check("...still exactly one notice and one email", (await notices(stranger.id)) === 1 && (await emails(stranger.id)) === 1);
const released = await card(c.token, inv.id);
check("...and the card is gone from New students (confirmed)", released === undefined);

// ---- straight through PostgREST: the bell notice still comes (the database writes it) -------------------------
const rpcInv = await stagedInvite(`a2note-intended2-${Date.now()}@test.local`, "Second Intended", { files: ["only.pdf"], info: false });
const rpcStranger = await user("a2note-rpc", "student");
const rpcAccept = await rest(rpcStranger.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: rpcInv.token });
check("rpc/accept_invitation joins", rpcAccept.status === 200, `${rpcAccept.status}`);
check("...and the counselor still gets one bell notice", (await notices(rpcStranger.id)) === 1);
const rpcBody = await one(`select body from public.notifications where recipient_id = '${c.id}' and student_id = '${rpcStranger.id}' and title like 'Someone other than%'`);
check("...worded for one file and no details", rpcBody.includes("The 1 file you added for this student is on hold"), rpcBody);

// ---- an unconfirmed sign-in with the invited address: the notice says why -----------------------------------
const unconfirmed = await user("a2note-unconfirmed", "student");
const unInv = await stagedInvite(unconfirmed.email, "Unconfirmed Student");
await sql(`update auth.users set email_confirmed_at = null where id = '${unconfirmed.id}'`);
await rest(unconfirmed.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: unInv.token });
const unBody = await one(`select body from public.notifications where recipient_id = '${c.id}' and student_id = '${unconfirmed.id}' and title like 'Someone other than%'`);
check("an unconfirmed address that matches gets a notice saying it isn't confirmed", unBody.includes("haven't confirmed that email address yet"), unBody);

// ---- nothing staged: no hold, no notice --------------------------------------------------------------------------
const bare = await call(c.token, "POST", "/invites", { email: `a2note-bare-${Date.now()}@test.local`, fullName: "Bare Student" });
const bareToken = await one(`select token from public.invitations where id = '${bare.body?.id}'`);
const bareStudent = await user("a2note-bare", "student");
await call(bareStudent.token, "POST", "/invites/accept", { token: bareToken });
check("a link with nothing staged sends no notice", (await notices(bareStudent.id)) === 0 && (await emails(bareStudent.id)) === 0);

// ---- an unapproved counselor's invitation: nobody is told (the gate) ---------------------------------------------
const pendingInvId = await one(`insert into public.invitations (counselor_id, email, token, status, audience, source, info)
  values ('${other.id}', 'a2note-gate-${Date.now()}@test.local', '${randomUUID()}${randomUUID()}', 'pending', 'student', 'single', '{"sat":1400}') returning id`);
await sql(`update public.profiles set counselor_approved_at = null where id = '${other.id}'`);
const gateStudent = await user("a2note-gate", "student");
await sql(`update public.invitations set status = 'accepted', accepted_by = '${gateStudent.id}', accepted_at = now() where id = '${pendingInvId}'`);
check("a hold on a revoked counselor's invitation notifies nobody",
  (await one(`select (staged_held_at is not null)::text from public.invitations where id = '${pendingInvId}'`)) === "true" && (await noticesTo(other.id)) === 0);
