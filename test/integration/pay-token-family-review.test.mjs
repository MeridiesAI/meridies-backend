// Bug sweep 2026-11-28, A7 follow-up (migration 20261217000001): only the pay link that was sent to the family can
// open "Review and accept" on the pay page. Needs the API started with AGREEMENTS_ENABLED=true and the local Mailpit;
// against an API with it off only the database checks run.
//
// The attack: a biller gets a pay token of their own (GET /pipeline/invoices/:id/pay-link returns the url to them, and
// `pipeline_pay_tokens` took a client INSERT), presses Review (POST /pay/:token/contract), which mints a fresh /agree
// link with the service role, and accepts the invoice's agreement as the family. Now:
//   * no client (authenticated or anon) can INSERT a pay token or call `mint_pay_token_as`,
//   * `mint_pay_token_as` (service role) keeps the old policy's checks for the actor it is given,
//   * the invoice email's own link is marked `sent_to_family` and its Review still opens the agreement,
//   * any other token (Copy pay link's `sent_to_family = false`) shows a note instead of the button, and Review on it
//     answers 403 with `X-Error-Code: agreement_review_family_link_only` and mints no agreement link.
import { createHash, randomBytes } from "node:crypto";
import { API, SB, call, check, rest, serviceRpc, sql, user } from "./harness.mjs";

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
const ANON = process.env.SUPABASE_ANON_KEY;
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
async function payTokenIn(email, needle) {
  for (let i = 0; i < 40; i++) {
    for (const m of await mailsTo(email)) {
      if (!m.Subject.includes(needle)) continue;
      const full = await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json();
      const tok = /\/pay\/([A-Za-z0-9_-]{43})/.exec(`${full.Text}\n${full.HTML}`)?.[1];
      if (tok) return tok;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
const agreementLinks = async (a) => Number(await sql(`select count(*) from public.agreement_tokens where agreement_id = '${a}'`));

const S = await user("a7pay-solo");
const X = await user("a7pay-outsider");
const board = (await call(S.token, "GET", "/pipeline")).body;
const parentEmail = `a7pay-parent-${tag}@families.test`;
const contact = (await call(S.token, "POST", "/pipeline/contacts", { stageId: board.stages[0].id, studentName: `Pia Seven ${tag}`, parentName: "Pat Seven", parentEmail })).body;
check("setup: a contact with a parent email", Boolean(contact?.id), JSON.stringify(contact));
const pkg = await call(S.token, "PUT", `/pipeline/contacts/${contact.id}/package`, { packageName: "Senior package", totalCents: 600000, installments: 3 });
check("setup: a package to bill", pkg.status === 200, JSON.stringify(pkg.body));
// An invoice row to aim at for the database checks (recorded only, not sent).
const rec = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, { label: `Recorded ${tag}`, amountCents: 50000, dueOn: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10), send: false });
check("setup: a recorded invoice", rec.status === 201, JSON.stringify(rec.body));
const I0 = await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' order by created_at desc limit 1`);

// ---- The database: no client writes a pay token --------------------------------------------------
const chosen = randomBytes(32).toString("base64url");
const ins = await rest(S.token, "POST", "/rest/v1/pipeline_pay_tokens", { token_hash: sha(chosen), invoice_id: I0, created_by: S.id });
check("the biller can't INSERT a pay token through PostgREST", ins.status === 401 || ins.status === 403, `${ins.status} ${JSON.stringify(ins.body)}`);
const insFlag = await rest(S.token, "POST", "/rest/v1/pipeline_pay_tokens", { token_hash: sha(chosen), invoice_id: I0, created_by: S.id, sent_to_family: true });
check("...not even one claiming to be the family's", insFlag.status === 401 || insFlag.status === 403, `${insFlag.status} ${JSON.stringify(insFlag.body)}`);
const rpc = await rest(S.token, "POST", "/rest/v1/rpc/mint_pay_token_as", { p_actor: S.id, p_invoice: I0, p_token_hash: sha(chosen), p_sent_to_family: true });
check("...nor call mint_pay_token_as, naming themselves", rpc.status === 401 || rpc.status === 403 || rpc.status === 404, `${rpc.status} ${JSON.stringify(rpc.body)}`);
const anonRpc = await fetch(`${SB}/rest/v1/rpc/mint_pay_token_as`, {
  method: "POST",
  headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
  body: JSON.stringify({ p_actor: S.id, p_invoice: I0, p_token_hash: sha(chosen), p_sent_to_family: true }),
});
check("...nor anon", anonRpc.status === 401 || anonRpc.status === 403 || anonRpc.status === 404, String(anonRpc.status));
check("no token row was written for the chosen token", (await sql(`select count(*) from public.pipeline_pay_tokens where token_hash = '${sha(chosen)}'`)) === "0");
check(
  "in the database: authenticated has no INSERT on the table and no EXECUTE on the function; anon neither",
  (await sql(
    `select has_table_privilege('authenticated', 'public.pipeline_pay_tokens', 'insert')::text || ' ' || has_table_privilege('anon', 'public.pipeline_pay_tokens', 'insert')::text || ' ' || has_function_privilege('authenticated', 'public.mint_pay_token_as(uuid, uuid, text, boolean)', 'execute')::text || ' ' || has_function_privilege('anon', 'public.mint_pay_token_as(uuid, uuid, text, boolean)', 'execute')::text`
  )) === "false false false false"
);
check("the biller can still read their invoice's tokens (select kept)", (await rest(S.token, "GET", `/rest/v1/pipeline_pay_tokens?invoice_id=eq.${I0}&select=token_hash`)).status === 200);

// ---- The service-role function keeps the old checks for the actor it is given ---------------------
const outsider = await serviceRpc("mint_pay_token_as", { p_actor: X.id, p_invoice: I0, p_token_hash: sha(randomBytes(32).toString("base64url")), p_sent_to_family: true });
check("mint_pay_token_as refuses an actor who may not bill the family (P0002)", outsider.status >= 400 && outsider.body?.code === "P0002", JSON.stringify(outsider.body));
const noActor = await serviceRpc("mint_pay_token_as", { p_actor: null, p_invoice: I0, p_token_hash: sha("n"), p_sent_to_family: true });
check("...and no actor (42501)", noActor.status >= 400 && noActor.body?.code === "42501", JSON.stringify(noActor.body));
const badHash = await serviceRpc("mint_pay_token_as", { p_actor: S.id, p_invoice: I0, p_token_hash: "not-a-hash", p_sent_to_family: true });
check("...and a hash that isn't sha256 hex (22023)", badHash.status >= 400 && badHash.body?.code === "22023", JSON.stringify(badHash.body));
check("none of those wrote a token", (await sql(`select count(*) from public.pipeline_pay_tokens where invoice_id = '${I0}'`)) === "0");
const okHash = sha(randomBytes(32).toString("base64url"));
const ok = await serviceRpc("mint_pay_token_as", { p_actor: S.id, p_invoice: I0, p_token_hash: okHash, p_sent_to_family: false });
check("the biller, through the service role, records a token", ok.status < 300, JSON.stringify(ok.body));
check("...with created_by the actor and not the family's", (await sql(`select created_by || ' ' || sent_to_family from public.pipeline_pay_tokens where token_hash = '${okHash}'`)) === `${S.id} false`);

// ---- Through the API ---------------------------------------------------------------------------------
const title = `A7 pay agreement ${tag}`;
const probe = await call(S.token, "POST", "/agreements", { contactId: contact.id, title, bodyText: "1. Fees: $6,000." });
if (probe.status !== 201) {
  check("API switched off: agreements_off (only the database checks ran)", probe.status === 404 && probe.body?.code === "agreements_off", JSON.stringify(probe.body));
  console.log("AGREEMENTS_ENABLED is off on this API: only the database checks ran.");
  process.exit(process.exitCode ?? 0);
}
const A = probe.body.id;
await call(S.token, "GET", "/pipeline/payment-methods");
await call(S.token, "PUT", "/pipeline/payment-methods", { methods: [{ key: "zelle", instructions: "Zelle to pay@practice.test" }] });
// A composer invoice that names a way to pay other than card always carries its own page (a view link), with or
// without Stripe, so this runs on a local API with no Stripe keys.
const sent = await call(S.token, "POST", `/pipeline/contacts/${contact.id}/invoices`, {
  label: `Deposit ${tag}`,
  amountCents: 50000,
  dueOn: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
  methods: ["zelle"],
  agreement: { agreementId: A },
});
check("the invoice with its agreement goes to the family", sent.status === 201 && sent.body.emailSent === true && sent.body.agreement?.id === A, JSON.stringify(sent.body));
const I1 = await sql(`select id from public.pipeline_invoices where contact_id = '${contact.id}' and number = '${sent.body.invoiceNumber}'`);
const familyToken = await payTokenIn(parentEmail, sent.body.invoiceNumber);
check("the family's email carries the invoice's page link", Boolean(familyToken));
check("its token is marked sent to the family, created by the sender", (await sql(`select created_by || ' ' || sent_to_family from public.pipeline_pay_tokens where token_hash = '${sha(familyToken)}'`)) === `${S.id} true`);

// The biller's own token for the same invoice: what Copy pay link mints (GET /pipeline/invoices/:id/pay-link needs
// Stripe, so the same service-role call is made here with the flag Copy pay link passes).
const mine = randomBytes(32).toString("base64url");
const minted = await serviceRpc("mint_pay_token_as", { p_actor: S.id, p_invoice: I1, p_token_hash: sha(mine), p_sent_to_family: false });
check("setup: a pay token the biller holds (Copy pay link)", minted.status < 300, JSON.stringify(minted.body));

const famPage = await pub("GET", `/pay/${familyToken}`);
check("the family's link shows the agreement with its Review button", famPage.status === 200 && famPage.text.includes(`/pay/${familyToken}/contract`) && famPage.text.includes("Review and accept the agreement"), String(famPage.status));
const myPage = await pub("GET", `/pay/${mine}`);
check("the biller's link shows the invoice", myPage.status === 200 && myPage.text.includes(sent.body.invoiceNumber), String(myPage.status));
check("...and the agreement with a note, never the Review button", myPage.text.includes(title) && myPage.text.includes("sent to the family") && !myPage.text.includes("/contract") && !myPage.text.includes("Review and accept the agreement"));

const linksBefore = await agreementLinks(A);
const attack = await pub("POST", `/pay/${mine}/contract`);
check("Review on the biller's link is refused: 403 with the code", attack.status === 403 && attack.code === "agreement_review_family_link_only" && !attack.location, `${attack.status} ${attack.code}`);
check("...with a plain message", /sent to the family/.test(attack.text));
check("...and mints no agreement link", (await agreementLinks(A)) === linksBefore);

const review = await pub("POST", `/pay/${familyToken}/contract`);
const agreeTok = /\/agree\/([A-Za-z0-9_-]{43})/.exec(review.location ?? "")?.[1];
check("Review on the family's link still redirects to a fresh /agree link", review.status === 303 && Boolean(agreeTok), `${review.status} ${review.location}`);
check("...minted for this click", (await agreementLinks(A)) === linksBefore + 1);
check("the agreement is still waiting for the family", (await sql(`select status from public.agreements where id = '${A}'`)) === "sent");
