// Bug sweep 2026-11-28, A7 follow-up (migration 20261218000004): when a card edit cancels agreement links sent to the
// family's old address, that old address gets one email saying so (never naming the new address). Needs the API with
// AGREEMENTS_ENABLED=true and the local Mailpit; with it off only the database checks run.
import { API, CRON_SECRET, call, check, rest, sql, user } from "./harness.mjs";

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const mailsTo = async (email) => (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json()).messages ?? [];
const notices = async (email) => (await mailsTo(email)).filter((m) => m.Subject === "Your contact email on Meridies was changed");
async function waitFor(fn, tries = 40) {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
const dispatch = () => fetch(`${API}/communication/internal/dispatch`, { method: "POST", headers: { Authorization: `Bearer ${CRON_SECRET}` } });
const due = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);

const S = await user("famaddr-solo");
check(
  "the table is the service role's only: authenticated has no SELECT",
  (await sql(`select has_table_privilege('authenticated', 'public.family_address_notices', 'select')::text`)) === "false"
);
const peek = await rest(S.token, "GET", "/rest/v1/family_address_notices?select=id");
check("...and a counselor reads nothing through PostgREST", peek.status === 401 || peek.status === 403 || peek.status === 404, `${peek.status}`);

const board = (await call(S.token, "GET", "/pipeline")).body;
const oldEmail = `famaddr-parent-${tag}@families.test`;
const newEmail = `famaddr-counselor-${tag}@self.test`;
const contact = (await call(S.token, "POST", "/pipeline/contacts", { stageId: board.stages[0].id, studentName: `Rae Notice ${tag}`, parentName: "Rob Notice", parentEmail: oldEmail })).body;
check("setup: a contact with a parent email", Boolean(contact?.id), JSON.stringify(contact));

// A card with nothing sent: changing its email notifies nobody.
const quiet = (await call(S.token, "POST", "/pipeline/contacts", { stageId: board.stages[0].id, studentName: `Quiet ${tag}`, parentEmail: `famaddr-quiet-${tag}@families.test` })).body;
await call(S.token, "PATCH", `/pipeline/contacts/${quiet.id}`, { parentEmail: `famaddr-quiet2-${tag}@families.test`, allowDuplicate: true });
check("an email change with nothing out queues no notice", (await sql(`select count(*) from public.family_address_notices where contact_id = '${quiet.id}'`)) === "0");

await call(S.token, "PUT", `/pipeline/contacts/${contact.id}/package`, { packageName: "Senior package", totalCents: 900000, installments: 6 });
const probe = await call(S.token, "POST", "/agreements", { contactId: contact.id, title: `Notice ${tag}`, bodyText: "1. Fees: $9,000." });
if (probe.status !== 201) {
  check("API switched off: agreements_off (only the database checks ran)", probe.status === 404 && probe.body?.code === "agreements_off", JSON.stringify(probe.body));
  process.exit(process.exitCode ?? 0);
}
await call(S.token, "GET", "/pipeline/payment-methods");
await call(S.token, "PUT", "/pipeline/payment-methods", { methods: [{ key: "zelle", instructions: "Zelle to pay@practice.test" }] });
const sent = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, { label: `Deposit ${tag}`, amountCents: 50000, dueOn: due, methods: ["zelle"], agreement: { agreementId: probe.body.id } });
check("setup: the invoice with its agreement went to the family", sent.status === 201 && sent.body.sentTo === oldEmail, JSON.stringify(sent.body).slice(0, 200));

// Through the API: the old address is emailed at once.
const edit = await call(S.token, "PATCH", `/pipeline/contacts/${contact.id}`, { parentEmail: newEmail, allowDuplicate: true });
check("the counselor points the card at their own address", edit.status === 200, JSON.stringify(edit.body).slice(0, 200));
check("the old address gets the notice", await waitFor(async () => (await notices(oldEmail)).length === 1));
const n = (await notices(oldEmail))[0];
const full = n ? await (await fetch(`${MAILPIT}/api/v1/message/${n.ID}`)).json() : { Text: "", HTML: "" };
check("...which names the student and says the agreement links stopped", /Rae Notice/.test(full.Text) && /Agreement links sent to this address no longer work/.test(full.Text));
check("...and never the new address", !full.Text.includes(newEmail) && !full.HTML.includes(newEmail));
check("the new address gets no notice", (await notices(newEmail)).length === 0);
check("the row is marked sent", (await sql(`select count(*) from public.family_address_notices where contact_id = '${contact.id}' and sent_at is not null`)) === "1");

// Straight through PostgREST: queued by the trigger, sent by the cron.
await call(S.token, "POST", `/pipeline/invoices/${await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' limit 1`)}/send`, { agreement: { agreementId: probe.body.id } });
const direct = await rest(S.token, "PATCH", `/rest/v1/pipeline_contacts?id=eq.${contact.id}`, { parent_email: oldEmail });
check("a direct PostgREST edit back to the family's address", direct.status === 204 || direct.status === 200, `${direct.status}`);
check("...queues a notice to the address it replaced (the counselor's)", (await sql(`select count(*) from public.family_address_notices where contact_id = '${contact.id}' and old_email = '${newEmail}' and sent_at is null`)) === "1");
const d = await dispatch();
check("the dispatch cron runs", d.status === 200, `${d.status}`);
check("...and sends it", await waitFor(async () => (await notices(newEmail)).length === 1));
await dispatch();
await new Promise((r) => setTimeout(r, 1000));
check("a second cron run sends nothing more", (await notices(newEmail)).length === 1 && (await notices(oldEmail)).length === 1);
