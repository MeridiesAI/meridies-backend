// Bug sweep 2026-11-28, A7: practice staff can no longer mint their own agreement link and accept as the family
// (migration 20261216000011). Needs the API started with AGREEMENTS_ENABLED=true; against an API with it off only the
// database checks run.
//
// The attack: whoever may bill a contact called `issue_agreement_link` straight through PostgREST with a token they
// chose, opened /agree/<token> and "accepted" with the parent's name. Now:
//   * neither `issue_agreement_link` nor the new `issue_agreement_link_as` is callable by a signed-in user or anon,
//   * so a token the counselor chose opens nothing (404) and never expires the family's real link,
//   * the API has no route that takes a token, and its Send still works: the family's emailed link is accepted,
//   * `issue_agreement_link_as` (service role) still refuses an actor who may not bill the contact and a bad hash.
import { createHash, randomBytes } from "node:crypto";
import { API, SB, call, check, rest, serviceRpc, sql, user } from "./harness.mjs";

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
const ANON = process.env.SUPABASE_ANON_KEY;
const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const octet = () => 1 + Math.floor(Math.random() * 250);
const MY_IP = `10.${octet()}.${octet()}.${octet()}`;
const pub = async (method, path, body) => {
  const r = await fetch(API + path, {
    method,
    redirect: "manual",
    headers: { "X-Forwarded-For": MY_IP, ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body,
  });
  return { status: r.status, text: await r.text() };
};
const mailsTo = async (email) => (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json()).messages ?? [];
async function linkFor(email, title) {
  for (let i = 0; i < 40; i++) {
    for (const m of await mailsTo(email)) {
      if (!m.Subject.includes(title)) continue;
      const full = await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json();
      const tok = /\/agree\/([A-Za-z0-9_-]{43})/.exec(full.Text)?.[1];
      if (tok) return tok;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
const inFuture = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

const S = await user("a7-solo");
const X = await user("a7-outsider");
const board = (await call(S.token, "GET", "/pipeline")).body;
const parentEmail = `a7-parent-${tag}@families.test`;
const contact = (await call(S.token, "POST", "/pipeline/contacts", { stageId: board.stages[0].id, studentName: `Ada Seven ${tag}`, parentName: "Pat Seven", parentEmail })).body;
check("setup: a contact with a parent email", Boolean(contact?.id), JSON.stringify(contact));

// The agreement: through the API when switched on, else straight into the table (database checks only).
const title = `A7 agreement ${tag}`;
const probe = await call(S.token, "POST", "/agreements", { contactId: contact.id, title, bodyText: "1. Fees: $4,000." });
const apiOn = probe.status === 201;
let A = probe.body?.id;
if (!apiOn) {
  check("API switched off: agreements_off (only the database checks run)", probe.status === 404 && probe.body?.code === "agreements_off", JSON.stringify(probe.body));
  const ins = await rest(S.token, "POST", "/rest/v1/agreements?select=id", { counselor_id: S.id, contact_id: contact.id, title, body_text: "1. Fees: $4,000.", consent_version: "v1-2026-11-11" }, { Prefer: "return=representation" });
  A = ins.body?.[0]?.id;
}
check("setup: a draft agreement", Boolean(A), JSON.stringify(probe.body));

// ---- The attack, straight through PostgREST ----------------------------------------------------
const chosen = randomBytes(32).toString("base64url");
const oldRpc = await rest(S.token, "POST", "/rest/v1/rpc/issue_agreement_link", { p_agreement: A, p_token_hash: sha(chosen), p_expires_at: inFuture(30) });
check("the biller can't call issue_agreement_link through PostgREST", oldRpc.status === 401 || oldRpc.status === 403 || oldRpc.status === 404, `${oldRpc.status} ${JSON.stringify(oldRpc.body)}`);
const newRpc = await rest(S.token, "POST", "/rest/v1/rpc/issue_agreement_link_as", { p_actor: S.id, p_agreement: A, p_token_hash: sha(chosen), p_expires_at: inFuture(30) });
check("...nor issue_agreement_link_as, even naming themselves", newRpc.status === 401 || newRpc.status === 403 || newRpc.status === 404, `${newRpc.status} ${JSON.stringify(newRpc.body)}`);
const anonRpc = await fetch(`${SB}/rest/v1/rpc/issue_agreement_link_as`, {
  method: "POST",
  headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
  body: JSON.stringify({ p_actor: S.id, p_agreement: A, p_token_hash: sha(chosen), p_expires_at: inFuture(30) }),
});
check("...nor anon", anonRpc.status === 401 || anonRpc.status === 403 || anonRpc.status === 404, String(anonRpc.status));
check("no token row was written for the chosen token", (await sql(`select count(*) from public.agreement_tokens where token_hash = '${sha(chosen)}'`)) === "0");
check("the agreement is still a draft", (await sql(`select status from public.agreements where id = '${A}'`)) === "draft");
check(
  "in the database: authenticated has no EXECUTE on either function",
  (await sql(`select has_function_privilege('authenticated', 'public.issue_agreement_link(uuid, text, timestamptz)', 'execute')::text || ' ' || has_function_privilege('authenticated', 'public.issue_agreement_link_as(uuid, uuid, text, timestamptz)', 'execute')::text || ' ' || has_function_privilege('anon', 'public.issue_agreement_link_as(uuid, uuid, text, timestamptz)', 'execute')::text`)) === "false false false"
);

// ---- The service-role function keeps the old checks for the actor it is given -------------------
const outsider = await serviceRpc("issue_agreement_link_as", { p_actor: X.id, p_agreement: A, p_token_hash: sha(randomBytes(32).toString("base64url")), p_expires_at: inFuture(30) });
check("issue_agreement_link_as refuses an actor who may not bill the contact (P0002)", outsider.status >= 400 && outsider.body?.code === "P0002", JSON.stringify(outsider.body));
const noActor = await serviceRpc("issue_agreement_link_as", { p_actor: null, p_agreement: A, p_token_hash: sha("y"), p_expires_at: inFuture(30) });
check("...and no actor (42501)", noActor.status >= 400 && noActor.body?.code === "42501", JSON.stringify(noActor.body));
const badHash = await serviceRpc("issue_agreement_link_as", { p_actor: S.id, p_agreement: A, p_token_hash: "not-a-hash", p_expires_at: inFuture(30) });
check("...and a hash that isn't sha256 hex (22023)", badHash.status >= 400 && badHash.body?.code === "22023", JSON.stringify(badHash.body));
const tooLong = await serviceRpc("issue_agreement_link_as", { p_actor: S.id, p_agreement: A, p_token_hash: sha("z"), p_expires_at: inFuture(120) });
check("...and a link over 90 days (22023)", tooLong.status >= 400 && tooLong.body?.code === "22023", JSON.stringify(tooLong.body));
check("none of those wrote a token or sent the agreement", (await sql(`select count(*) || ' ' || (select status from public.agreements where id = '${A}') from public.agreement_tokens where agreement_id = '${A}'`)) === "0 draft");

if (!apiOn) {
  console.log("AGREEMENTS_ENABLED is off on this API: only the database checks ran.");
  process.exit(process.exitCode ?? 0);
}

// ---- Through the API: the attacker's token opens nothing, the family's link works ---------------
const attackGet = await pub("GET", `/agree/${chosen}`);
check("the counselor's chosen token opens nothing (404)", attackGet.status === 404, String(attackGet.status));

const sent = await call(S.token, "POST", `/agreements/${A}/send`);
check("Send through the API still works for the biller", sent.status === 200 && sent.body.agreement?.status === "sent" && sent.body.sentTo === parentEmail, JSON.stringify(sent.body));
const xs = await call(X.token, "POST", `/agreements/${A}/send`);
check("another practice still can't send it (404)", xs.status === 404, JSON.stringify(xs.body));
check("the token row names the sender as created_by", (await sql(`select count(*) from public.agreement_tokens where agreement_id = '${A}' and created_by = '${S.id}' and expires_at > now()`)) === "1");

// After a real send the attacker tries again to supersede the family's link with their own.
const again = await rest(S.token, "POST", "/rest/v1/rpc/issue_agreement_link", { p_agreement: A, p_token_hash: sha(chosen), p_expires_at: inFuture(30) });
check("after Send the biller still can't mint (or expire the family's link)", again.status === 401 || again.status === 403 || again.status === 404, `${again.status} ${JSON.stringify(again.body)}`);
const attackPost = await pub("POST", `/agree/${chosen}`, "signerName=Pat+Seven&consent=yes");
check("accepting with the chosen token is refused (404)", attackPost.status === 404, String(attackPost.status));
check("...and records no acceptance", (await sql(`select count(*) from public.agreement_acceptances where agreement_id = '${A}'`)) === "0");

const familyToken = await linkFor(parentEmail, title);
check("the family got their link by email", Boolean(familyToken));
const view = await pub("GET", `/agree/${familyToken}`);
check("the family's link opens the agreement", view.status === 200 && /name="signerName"/.test(view.text), String(view.status));
const accept = await pub("POST", `/agree/${familyToken}`, "signerName=Pat+Seven&consent=yes");
check("the family accepts with their link", accept.status === 200 || accept.status === 303, String(accept.status));
check("one acceptance, the agreement accepted", (await sql(`select count(*) || ' ' || (select status from public.agreements where id = '${A}') from public.agreement_acceptances where agreement_id = '${A}'`)) === "1 accepted");
