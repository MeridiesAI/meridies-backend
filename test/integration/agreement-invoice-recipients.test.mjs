// Bug sweep 2026-11-28, A7 follow-up, second half (migration 20261218000003): an invoice that carries an agreement goes
// only to the family's address on the contact card. Needs the API started with AGREEMENTS_ENABLED=true and the local
// Mailpit; against an API with it off only the database checks run.
//
// The attacks this closes:
//   * the composer's To / Cc on an agreement invoice (the email carries the /agree link and the family's pay link,
//     whose Review mints a fresh /agree link): now 400 `agreement_family_address_only`, before anything is numbered,
//     on preview, send and a saved draft;
//   * a plain invoice sent to yourself (To is fine without an agreement), then a client PATCH of `agreement_id`: the
//     client grant is gone and a token sent to another address is never the family's;
//   * editing the card's email to your own: every live /agree link of the family's open agreements expires and every
//     family pay token loses Review (paying keeps working), through the API and straight through PostgREST.
import { createHash } from "node:crypto";
import { API, call, check, rest, sql, user } from "./harness.mjs";

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const octet = () => 1 + Math.floor(Math.random() * 250);
const MY_IP = `10.${octet()}.${octet()}.${octet()}`;
const pub = async (method, path) => {
  const r = await fetch(API + path, {
    method,
    redirect: "manual",
    headers: { "X-Forwarded-For": MY_IP, ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? "" : undefined,
  });
  return { status: r.status, text: await r.text(), location: r.headers.get("location"), code: r.headers.get("x-error-code") };
};
const mailsTo = async (email) => (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json()).messages ?? [];
const ccMails = async (email) => (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`cc:"${email}"`)}`)).json()).messages ?? [];
async function linksIn(email, needle, tries = 40) {
  for (let i = 0; i < tries; i++) {
    for (const m of await mailsTo(email)) {
      if (!m.Subject.includes(needle)) continue;
      const full = await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json();
      const s = `${full.Text}\n${full.HTML}`;
      return { pay: /\/pay\/([A-Za-z0-9_-]{43})/.exec(s)?.[1] ?? null, agree: /\/agree\/([A-Za-z0-9_-]{43})/.exec(s)?.[1] ?? null, subject: m.Subject };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { pay: null, agree: null };
}
const flag = async (token) => sql(`select sent_to_family::text from public.pipeline_pay_tokens where token_hash = '${sha(token)}'`);
const invoiceCount = async (contactId) => Number(await sql(`select count(*) from public.pipeline_invoices where contact_id = '${contactId}'`));
const due = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);

const S = await user("a7rcpt-solo");
const mine = `a7rcpt-counselor-${tag}@self.test`;
const colleague = `a7rcpt-colleague-${tag}@self.test`;
const board = (await call(S.token, "GET", "/pipeline")).body;
const parentEmail = `a7rcpt-parent-${tag}@families.test`;
const contact = (await call(S.token, "POST", "/pipeline/contacts", { stageId: board.stages[0].id, studentName: `Rae Seven ${tag}`, parentName: "Rob Seven", parentEmail })).body;
check("setup: a contact with a parent email", Boolean(contact?.id), JSON.stringify(contact));
const pkg = await call(S.token, "PUT", `/pipeline/contacts/${contact.id}/package`, { packageName: "Senior package", totalCents: 900000, installments: 6 });
check("setup: a package to bill", pkg.status === 200, JSON.stringify(pkg.body));

// ---- The database: no client links an agreement to an invoice -------------------------------------------------
check(
  "in the database: authenticated has no UPDATE on pipeline_invoices.agreement_id",
  (await sql(`select has_column_privilege('authenticated', 'public.pipeline_invoices', 'agreement_id', 'update')::text`)) === "false"
);
check(
  "both triggers are there",
  (await sql(
    `select count(*) from pg_trigger where not tgisinternal and tgname in ('pipeline_contacts_family_address_changed', 'pipeline_invoices_agreement_relinked')`
  )) === "2"
);

const probe = await call(S.token, "POST", "/agreements", { contactId: contact.id, title: `A7 recipients ${tag}`, bodyText: "1. Fees: $9,000." });
if (probe.status !== 201) {
  check("API switched off: agreements_off (only the database checks ran)", probe.status === 404 && probe.body?.code === "agreements_off", JSON.stringify(probe.body));
  process.exit(process.exitCode ?? 0);
}
const A = probe.body.id;
await call(S.token, "GET", "/pipeline/payment-methods");
await call(S.token, "PUT", "/pipeline/payment-methods", { methods: [{ key: "zelle", instructions: "Zelle to pay@practice.test" }] });
// A composer invoice naming a non-card way to pay always carries its own page (a view link), so this runs with no Stripe.
const body = (label, extra = {}) => ({ label: `${label} ${tag}`, amountCents: 50000, dueOn: due, methods: ["zelle"], ...extra });

// ---- A changed To or any Cc on an agreement invoice is refused ------------------------------------------------
const before = await invoiceCount(contact.id);
const toMe = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("To me", { to: mine, agreement: { agreementId: A } }));
check("send with an agreement and To = the counselor: 400 agreement_family_address_only", toMe.status === 400 && toMe.body?.code === "agreement_family_address_only", JSON.stringify(toMe.body));
const ccMe = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("Cc me", { cc: [mine], agreement: { agreementId: A } }));
check("...and with a Cc: the same 400", ccMe.status === 400 && ccMe.body?.code === "agreement_family_address_only", JSON.stringify(ccMe.body));
const newAg = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("New ag", { cc: [mine], agreement: { title: `Inline ${tag}`, bodyText: "Terms." } }));
check("...and with a new agreement written in the form", newAg.status === 400 && newAg.body?.code === "agreement_family_address_only", JSON.stringify(newAg.body));
check("nothing was numbered, saved or sent", (await invoiceCount(contact.id)) === before && (await mailsTo(mine)).length === 0);
check("...and the agreement is still a draft (no link minted)", (await sql(`select status from public.agreements where id = '${A}'`)) === "draft");
const prev = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices/preview`, body("Preview", { cc: [mine], agreement: { agreementId: A } }));
check("the preview says so too", prev.status === 400 && prev.body?.code === "agreement_family_address_only", JSON.stringify(prev.body));
const draft = await call(S.token, "POST", "/pipeline/invoice-drafts", { contactId: contact.id, payload: body("Draft", { to: mine, agreement: { agreementId: A } }) });
check("a saved draft with an agreement and To = the counselor: the same 400", draft.status === 400 && draft.body?.code === "agreement_family_address_only", JSON.stringify(draft.body));
const sameTo = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices/preview`, body("Same", { to: parentEmail.toUpperCase(), agreement: { agreementId: A } }));
check("a To equal to the card's address (any case) is the same send: allowed", sameTo.status === 200, JSON.stringify(sameTo.body).slice(0, 200));

// ---- The family's normal send works --------------------------------------------------------------------------
const sent = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("Deposit", { agreement: { agreementId: A } }));
check("the invoice with its agreement goes to the family", sent.status === 201 && sent.body.emailSent === true && sent.body.sentTo === parentEmail && sent.body.agreement?.id === A, JSON.stringify(sent.body).slice(0, 300));
const I1 = await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' and number = '${sent.body.invoiceNumber}'`);
check("the agreement is linked to the invoice (by the API)", (await sql(`select agreement_id from public.pipeline_invoices where id = '${I1}'`)) === A);
const fam = await linksIn(parentEmail, sent.body.invoiceNumber);
check("the family's email carries the invoice page and the /agree link", Boolean(fam.pay && fam.agree));
check("...its pay token is the family's", (await flag(fam.pay)) === "true");
check("the old /agree link opens", (await pub("GET", `/agree/${fam.agree}`)).status === 200);

// ---- A plain invoice still takes To and Cc, and its token is not the family's ----------------------------------
const plain = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("Plain", { to: mine, cc: [colleague] }));
check("an invoice without an agreement still allows To and Cc", plain.status === 201 && plain.body.emailSent === true && plain.body.sentTo === mine, JSON.stringify(plain.body).slice(0, 200));
const P = await linksIn(mine, plain.body.invoiceNumber);
check("...the Cc got it", (await ccMails(colleague)).length >= 1);
check("...and its token (sent to another address) is not the family's", Boolean(P.pay) && (await flag(P.pay)) === "false");
const IP = await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' and number = '${plain.body.invoiceNumber}'`);
const patch = await rest(S.token, "PATCH", `/rest/v1/pipeline_invoices?id=eq.${IP}`, { agreement_id: A });
check("the counselor can't link an agreement to it through PostgREST", patch.status === 401 || patch.status === 403, `${patch.status} ${JSON.stringify(patch.body)}`);
check("...it stays unlinked", (await sql(`select coalesce(agreement_id::text, 'none') from public.pipeline_invoices where id = '${IP}'`)) === "none");
const plainCc = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, body("Plain cc", { cc: [colleague] }));
const PC = await linksIn(parentEmail, plainCc.body.invoiceNumber);
check("a plain invoice to the card with a Cc: sent, and its token is not the family's (someone else got it too)", plainCc.status === 201 && Boolean(PC.pay) && (await flag(PC.pay)) === "false");

// Send again with an agreement on a plain invoice that had a Cc: the stored Cc is left off.
const ccBefore = (await ccMails(colleague)).length;
const again = await call(S.token, "POST", `/pipeline/invoices/${await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' and number = '${plainCc.body.invoiceNumber}'`)}/send`, { agreement: { agreementId: A } });
check("Send again with an agreement goes to the card's address", again.status === 200 && again.body.sentTo === parentEmail && again.body.emailSent === true, JSON.stringify(again.body));
await new Promise((r) => setTimeout(r, 1500));
check("...and the stored Cc gets nothing", (await ccMails(colleague)).length === ccBefore);
// That send superseded the family's first /agree link (a resend expires the earlier ones): read the newest.
const againMails = (await mailsTo(parentEmail)).filter((m) => m.Subject.includes(plainCc.body.invoiceNumber) && /agreement/i.test(m.Subject));
check("...the family got it with the agreement", againMails.length >= 1);
const fam2Full = againMails.length ? await (await fetch(`${MAILPIT}/api/v1/message/${againMails[0].ID}`)).json() : { Text: "" };
const agree2 = /\/agree\/([A-Za-z0-9_-]{43})/.exec(`${fam2Full.Text}\n${fam2Full.HTML}`)?.[1] ?? null;
check("...with a live /agree link", Boolean(agree2) && (await pub("GET", `/agree/${agree2}`)).status === 200);

// ---- Changing the card's email cancels what went to the old address ---------------------------------------------
const famPageBefore = await pub("GET", `/pay/${fam.pay}`);
check("before the change: the family's pay page offers Review", famPageBefore.status === 200 && famPageBefore.text.includes(`/pay/${fam.pay}/contract`));
const edit = await call(S.token, "PATCH", `/pipeline/contacts/${contact.id}`, { parentEmail: mine, allowDuplicate: true });
check("the counselor changes the card's parent email to their own", edit.status === 200, JSON.stringify(edit.body).slice(0, 200));
check("the old /agree link is refused (410)", (await pub("GET", `/agree/${agree2}`)).status === 410);
check("...and so is accepting through it", (await pub("POST", `/agree/${agree2}`)).status === 410);
check("the old family token lost Review", (await flag(fam.pay)) === "false");
const oldReview = await pub("POST", `/pay/${fam.pay}/contract`);
check("...Review on it is 403 agreement_review_family_link_only and mints nothing", oldReview.status === 403 && oldReview.code === "agreement_review_family_link_only" && !oldReview.location, `${oldReview.status} ${oldReview.code}`);
const oldPage = await pub("GET", `/pay/${fam.pay}`);
check("...its page still shows the invoice (paying keeps working), with the note in place of Review", oldPage.status === 200 && oldPage.text.includes(sent.body.invoiceNumber) && !oldPage.text.includes("/contract"));
check("the agreement is still waiting for the family (sent)", (await sql(`select status from public.agreements where id = '${A}'`)) === "sent");

// A fresh send reaches the new address. (Here that is the counselor's own: the card is theirs to edit, see the PR.)
const fresh = await call(S.token, "POST", `/pipeline/invoices/${I1}/send`, { agreement: { agreementId: A } });
check("a fresh send goes to the card's new address", fresh.status === 200 && fresh.body.sentTo === mine, JSON.stringify(fresh.body));
const famNew = await linksIn(mine, sent.body.invoiceNumber);
check("...with a live /agree link and a family token", Boolean(famNew.agree && famNew.pay) && (await flag(famNew.pay)) === "true" && (await pub("GET", `/agree/${famNew.agree}`)).status === 200);

// The same straight through PostgREST: the trigger, not the route, does it.
const direct = await rest(S.token, "PATCH", `/rest/v1/pipeline_contacts?id=eq.${contact.id}`, { parent_email: parentEmail });
check("a direct PostgREST edit of the card's email is allowed", direct.status === 204 || direct.status === 200, `${direct.status} ${JSON.stringify(direct.body)}`);
check("...and cancels the /agree link sent to the previous address", (await pub("GET", `/agree/${famNew.agree}`)).status === 410);
check("...and that token's Review", (await flag(famNew.pay)) === "false" && (await pub("POST", `/pay/${famNew.pay}/contract`)).status === 403);

// Saving the card with the same address (any case, spaces) changes nothing.
const fresh2 = await call(S.token, "POST", `/pipeline/invoices/${I1}/send`, { agreement: { agreementId: A } });
check("setup: one more send to the family", fresh2.status === 200 && fresh2.body.sentTo === parentEmail, JSON.stringify(fresh2.body));
await new Promise((r) => setTimeout(r, 1000));
const latest = (await mailsTo(parentEmail)).filter((m) => m.Subject.includes(sent.body.invoiceNumber));
const latestFull = await (await fetch(`${MAILPIT}/api/v1/message/${latest[0].ID}`)).json();
const agree3 = /\/agree\/([A-Za-z0-9_-]{43})/.exec(`${latestFull.Text}\n${latestFull.HTML}`)?.[1];
const same = await rest(S.token, "PATCH", `/rest/v1/pipeline_contacts?id=eq.${contact.id}`, { parent_email: `  ${parentEmail.toUpperCase()} ` });
check("re-saving the same address (case and spaces) leaves the link alone", (same.status === 204 || same.status === 200) && Boolean(agree3) && (await pub("GET", `/agree/${agree3}`)).status === 200, `${same.status}`);
const studentOnly = await rest(S.token, "PATCH", `/rest/v1/pipeline_contacts?id=eq.${contact.id}`, { student_email: `a7rcpt-student-${tag}@families.test` });
check("...and so does a student email change while a parent email is on the card", (studentOnly.status === 204 || studentOnly.status === 200) && (await pub("GET", `/agree/${agree3}`)).status === 200);
