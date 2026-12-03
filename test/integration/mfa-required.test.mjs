// Two-step login can't be skipped (bug sweep 2026-11-28, P1). A password sign-in gives an aal1 token; once the
// account has a verified factor that token opens nothing:
//   - the API answers 401 mfa_required (the app sends the person to the code page);
//   - PostgREST answers 401 mfa_required to every request, tables and SECURITY DEFINER functions alike
//     (20261205000002's pre-request check, request_guard.check);
//   - Storage shows none of their files (private.account_open in storage.objects' approval_gate);
//   - RLS alone (no PostgREST) refuses it too: private.account_open is false for that token, true for aal2.
// Users without a factor, an unverified (half-enrolled) factor, anon and the service role are unaffected. Real API,
// real Supabase Auth (it lists the factors). The factor is written straight into auth.mfa_factors because local TOTP
// is off (supabase/config.toml), so an aal2 token is only ever a JWT claim set in SQL here; the API's aal2 side is
// test/unit/mfa-gate.test.ts.
import { randomUUID } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

const factor = (userId, status) =>
  sql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
    values ('${randomUUID()}', '${userId}', 'mfa-test-${status}-${Date.now()}', 'totp', '${status}', now(), now(), 'JBSWY3DPEHPK3PXP')`);

const plain = await user("mfa-plain-counselor");
const halfway = await user("mfa-halfway-counselor");
const guarded = await user("mfa-guarded-counselor");

// ---- Before: every one of them opens with the password alone ---------------------------------------------------
for (const [label, u] of [["no factor", plain], ["about to enroll", guarded]]) {
  const r = await call(u.token, "GET", "/auth/me");
  check(`${label}: the password token opens /auth/me (200)`, r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
}

// A file of the guarded user's own, uploaded while their password token still worked (axis-attachments: own folder).
const filePath = `${guarded.id}/mfa-test-${Date.now()}.txt`;
const up = await rest(guarded.token, "POST", `/storage/v1/object/axis-attachments/${filePath}`, "hello", { "Content-Type": "text/plain" });
check("before: the guarded user uploads a file of their own", up.status === 200, `${up.status} ${JSON.stringify(up.body)}`);
const listOwn = (token) =>
  rest(token, "POST", "/storage/v1/object/list/axis-attachments", { prefix: guarded.id, limit: 10 });
const before = await listOwn(guarded.token);
check("...and lists it (1 file)", before.status === 200 && Array.isArray(before.body) && before.body.length === 1, `${before.status} ${JSON.stringify(before.body).slice(0, 160)}`);

await factor(halfway.id, "unverified");
await factor(guarded.id, "verified");

// A production API keeps "has a factor" for up to MFA_FACTOR_CACHE_MS (60 s); a development one keeps nothing.
// Wait it out only if an earlier answer is still served (an API started with NODE_ENV=production).
async function meAfterCache(u) {
  const deadline = Date.now() + 65_000;
  let r = await call(u.token, "GET", "/auth/me");
  while (r.status === 200 && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 2_000));
    r = await call(u.token, "GET", "/auth/me");
  }
  return r;
}

// ---- After: the verified factor makes the aal1 token useless --------------------------------------------------
const me = await meAfterCache(guarded);
check(
  "verified factor: the password token is refused with 401 mfa_required",
  me.status === 401 && me.body?.code === "mfa_required",
  `${me.status} ${JSON.stringify(me.body)}`
);
for (const [method, path] of [["GET", "/students"], ["GET", "/work-items"], ["PATCH", "/me/preferences"]]) {
  const r = await call(guarded.token, method, path, method === "GET" ? undefined : {});
  check(`...and ${method} ${path} too (401 mfa_required)`, r.status === 401 && r.body?.code === "mfa_required", `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}

// ---- Unaffected -------------------------------------------------------------------------------------------------
const p = await call(plain.token, "GET", "/auth/me");
check("no factor: still 200", p.status === 200, `${p.status}`);
const h = await call(halfway.token, "GET", "/auth/me");
check("an unverified (half-enrolled) factor: still 200", h.status === 200, `${h.status} ${JSON.stringify(h.body)}`);

// ---- The database: PostgREST, functions, Storage, RLS alone --------------------------------------------------------
const pg = await rest(guarded.token, "GET", "/rest/v1/profiles?select=id&limit=1");
check(
  "PostgREST: a table read is 401 mfa_required",
  pg.status === 401 && pg.body?.message === "mfa_required",
  `${pg.status} ${JSON.stringify(pg.body).slice(0, 160)}`
);
const rpc = await rest(guarded.token, "POST", "/rest/v1/rpc/crm_my_workspace", {});
check(
  "PostgREST: a SECURITY DEFINER function (crm_my_workspace) is 401 mfa_required too",
  rpc.status === 401 && rpc.body?.message === "mfa_required",
  `${rpc.status} ${JSON.stringify(rpc.body).slice(0, 160)}`
);
const own = await rest(guarded.token, "PATCH", `/rest/v1/profiles?id=eq.${guarded.id}`, { full_name: "MFA hijacked" }, { Prefer: "return=representation" });
check("PostgREST: a write to their own profile is refused (401)", own.status === 401, `${own.status}`);
check("...and changed nothing", (await sql(`select full_name from public.profiles where id = '${guarded.id}'`)) !== "MFA hijacked");

const after = await listOwn(guarded.token);
check("Storage: their own file is no longer listed", after.status !== 200 || (Array.isArray(after.body) && after.body.length === 0), `${after.status} ${JSON.stringify(after.body).slice(0, 160)}`);
const dl = await rest(guarded.token, "GET", `/storage/v1/object/axis-attachments/${filePath}`);
check("Storage: nor downloaded (not 200)", dl.status !== 200, `${dl.status}`);

// RLS alone, as PostgREST would run it but without the pre-request check: the same token's claims in SQL.
const asClaims = (aal) =>
  sql(`begin; set local role authenticated;
    select set_config('request.jwt.claims', '{"sub":"${guarded.id}","role":"authenticated","aal":"${aal}"}', true);
    select private.account_open('${guarded.id}'::uuid)::text || ' ' ||
      (select count(*) from storage.objects where bucket_id = 'axis-attachments' and name = '${filePath}')::text;
    rollback;`);
// psql prints every statement's result (BEGIN, SET, the claims, ROLLBACK); keep the "<open> <count>" line.
const answerOf = (out) => out.split("\n").find((l) => /^(true|false) \d+$/.test(l.trim()))?.trim() ?? out;
const rlsAal1 = answerOf(await asClaims("aal1"));
const rlsAal2 = answerOf(await asClaims("aal2"));
check("RLS alone: account_open is false for the aal1 token and its file is hidden", rlsAal1 === "false 0", rlsAal1);
check("RLS alone: the same user with an aal2 token is open and sees the file", rlsAal2 === "true 1", rlsAal2);

// ---- The database: unaffected ------------------------------------------------------------------------------------
const pp = await rest(plain.token, "GET", "/rest/v1/profiles?select=id&limit=1");
check("PostgREST: no factor, still 200", pp.status === 200, `${pp.status}`);
const hp = await rest(halfway.token, "GET", "/rest/v1/profiles?select=id&limit=1");
check("PostgREST: an unverified factor, still 200", hp.status === 200, `${hp.status}`);
const anon = await fetch(`${SB}/rest/v1/colleges?select=id&limit=1`, { headers: { apikey: ANON } });
check("PostgREST: anon still 200", anon.status === 200, `${anon.status}`);
