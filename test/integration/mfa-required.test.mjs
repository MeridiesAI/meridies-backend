// Two-step login can't be skipped (bug sweep 2026-11-28, P1). A password sign-in gives an aal1 token; once the
// account has a verified factor the API refuses that token with 401 mfa_required (the app sends the person to the
// code page) instead of opening the account. Users without a factor, and an unverified (half-enrolled) factor, are
// unaffected. Real API, real Supabase Auth (it lists the factors). The factor is written straight into
// auth.mfa_factors because local TOTP is off (supabase/config.toml); the aal2 side is covered by
// test/unit/mfa-gate.test.ts.
import { randomUUID } from "node:crypto";
import { call, check, sql, user } from "./harness.mjs";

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
