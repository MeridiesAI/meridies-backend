// A student connected to a counselor can't switch their own account to "counselor" (bug sweep 2026-11-28, D6).
// As a counselor, every "hide from students" policy stopped applying to their own record (waived letters, hidden
// tasks), because those policies test the role while can_view_student(self, self) stays true.
// Migration 20261216000003: confirm_user_role refuses it, accept_invitation confirms the role, and a profiles trigger
// keeps "only a student has a counselor_id" for every writer. Real API, real database.
import { randomBytes } from "node:crypto";
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";

const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const svc = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };

/** An OAuth-style sign-up: no role metadata, so handle_new_user makes it an UNCONFIRMED student. */
async function unconfirmed(tag) {
  const email = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.local`;
  const password = `pw-${Math.random().toString(36).slice(2)}-Aa1!`;
  let r = await fetch(`${SB}/auth/v1/admin/users`, { method: "POST", headers: svc, body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: tag } }) });
  const u = await r.json();
  if (!r.ok) throw new Error("create user " + JSON.stringify(u));
  r = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  const t = await r.json();
  if (!r.ok) throw new Error("login " + JSON.stringify(t));
  return { id: u.id, email, token: t.access_token };
}
const roleOf = (id) => sql(`select role || ' ' || role_confirmed || ' ' || (counselor_id is not null) from public.profiles where id = '${id}'`);
const invite = async (counselor, email) => {
  const token = randomBytes(24).toString("hex");
  await sql(`insert into public.invitations (counselor_id, email, token) values ('${counselor.id}', '${email}', '${token}')`);
  return token;
};
const rpcConfirm = (token, p_role) => rest(token, "POST", "/rest/v1/rpc/confirm_user_role", { p_role });

const counselor = await user("role-lock-counselor");

// ---- 1. Accepting an invitation settles the role ---------------------------------------------------------------
const joined = await unconfirmed("role-lock-joined");
check("an OAuth sign-up starts as an unconfirmed student", (await roleOf(joined.id)) === "student false false", await roleOf(joined.id));
const acc = await rest(joined.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: await invite(counselor, joined.email) });
check("accept_invitation still works (returns the counselor)", acc.status === 200 && acc.body === counselor.id, `${acc.status} ${JSON.stringify(acc.body)}`);
check("...and confirms the student role", (await roleOf(joined.id)) === "student true true", await roleOf(joined.id));
const apiJoined = await call(joined.token, "POST", "/auth/confirm-role", { role: "counselor" });
check("API: that student's switch to counselor is refused (409)", apiJoined.status === 409, `${apiJoined.status} ${JSON.stringify(apiJoined.body)}`);
const restJoined = await rpcConfirm(joined.token, "counselor");
check("PostgREST: refused too", restJoined.status >= 400, `${restJoined.status} ${JSON.stringify(restJoined.body)}`);
check("...still a student", (await roleOf(joined.id)) === "student true true", await roleOf(joined.id));

// ---- 2. An account already on a roster with an unconfirmed role (joined before this fix) ----------------------
const legacy = await unconfirmed("role-lock-legacy");
await sql(`update public.profiles set counselor_id = '${counselor.id}' where id = '${legacy.id}'`);
check("setup: a rostered student with an unconfirmed role", (await roleOf(legacy.id)) === "student false true", await roleOf(legacy.id));
const apiLegacy = await call(legacy.token, "POST", "/auth/confirm-role", { role: "counselor" });
check(
  "API: switch to counselor refused (403 role_locked_student)",
  apiLegacy.status === 403 && apiLegacy.body?.code === "role_locked_student",
  `${apiLegacy.status} ${JSON.stringify(apiLegacy.body)}`
);
const restLegacy = await rpcConfirm(legacy.token, "counselor");
check("PostgREST: rpc/confirm_user_role counselor refused (403, 42501)", restLegacy.status === 403 && restLegacy.body?.code === "42501", `${restLegacy.status} ${JSON.stringify(restLegacy.body)}`);
check("...still an unconfirmed student on the roster", (await roleOf(legacy.id)) === "student false true", await roleOf(legacy.id));
const patchLegacy = await rest(legacy.token, "PATCH", `/rest/v1/profiles?id=eq.${legacy.id}`, { role: "counselor" }, { Prefer: "return=representation" });
check("PostgREST: a direct PATCH of role is refused", patchLegacy.status >= 400, `${patchLegacy.status}`);
// The legitimate pick for this account: student.
const pickStudent = await call(legacy.token, "POST", "/auth/confirm-role", { role: "student" });
check("API: the same account may still confirm student (200)", pickStudent.status === 200 && pickStudent.body?.role === "student", `${pickStudent.status} ${JSON.stringify(pickStudent.body)}`);
check("...confirmed", (await roleOf(legacy.id)) === "student true true", await roleOf(legacy.id));

// ---- 3. Removed from the roster since, but once accepted an invitation -----------------------------------------
const removed = await unconfirmed("role-lock-removed");
await rest(removed.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: await invite(counselor, removed.email) });
await sql(`update public.profiles set counselor_id = null, role_confirmed = false where id = '${removed.id}'`);
const restRemoved = await rpcConfirm(removed.token, "counselor");
check("PostgREST: a student who accepted an invitation and was removed is still refused", restRemoved.status === 403, `${restRemoved.status} ${JSON.stringify(restRemoved.body)}`);
const apiRemoved = await call(removed.token, "POST", "/auth/confirm-role", { role: "counselor" });
check("API: same (403)", apiRemoved.status === 403, `${apiRemoved.status} ${JSON.stringify(apiRemoved.body)}`);
check("...still a student", (await roleOf(removed.id)).startsWith("student "), await roleOf(removed.id));

// ---- 4. The invariant holds for every writer, even postgres / the service role ---------------------------------
let blocked = false;
try {
  await sql(`update public.profiles set role = 'counselor' where id = '${legacy.id}'`);
} catch {
  blocked = true;
}
check("trigger: a rostered student can't be made a counselor by any writer", blocked && (await roleOf(legacy.id)) === "student true true", await roleOf(legacy.id));
const svcPatch = await fetch(`${SB}/rest/v1/profiles?id=eq.${legacy.id}`, { method: "PATCH", headers: svc, body: JSON.stringify({ role: "parent" }) });
check("trigger: nor a parent, through the service role", svcPatch.status >= 400 && (await roleOf(legacy.id)) === "student true true", `${svcPatch.status} ${await roleOf(legacy.id)}`);
let attached = false;
try {
  await sql(`update public.profiles set counselor_id = '${counselor.id}' where id = '${counselor.id}'`);
  attached = true;
} catch {}
check("trigger: a counselor can't be given a counselor_id", !attached);

// ---- 5. The legitimate OAuth sign-ups are unchanged -----------------------------------------------------------
const freshC = await unconfirmed("role-lock-fresh-counselor");
const okC = await call(freshC.token, "POST", "/auth/confirm-role", { role: "counselor" });
check("API: an unconnected sign-up still picks counselor (200)", okC.status === 200 && okC.body?.role === "counselor", `${okC.status} ${JSON.stringify(okC.body)}`);
check("...counselor, confirmed", (await roleOf(freshC.id)) === "counselor true false", await roleOf(freshC.id));
const again = await call(freshC.token, "POST", "/auth/confirm-role", { role: "student" });
check("...and only once (409)", again.status === 409, String(again.status));
const freshC2 = await unconfirmed("role-lock-fresh-counselor-rest");
const okC2 = await rpcConfirm(freshC2.token, "counselor");
check("PostgREST: an unconnected sign-up still picks counselor", okC2.status === 200 && okC2.body?.role === "counselor", `${okC2.status} ${JSON.stringify(okC2.body)}`);
const freshS = await unconfirmed("role-lock-fresh-student");
const okS = await rpcConfirm(freshS.token, "student");
check("PostgREST: an unconnected sign-up still picks student", okS.status === 200 && okS.body?.role === "student", `${okS.status} ${JSON.stringify(okS.body)}`);
// The app's callback order: confirm student, then accept the invite.
const accS = await rest(freshS.token, "POST", "/rest/v1/rpc/accept_invitation", { p_token: await invite(counselor, freshS.email) });
check("...then accepting an invitation still works", accS.status === 200 && (await roleOf(freshS.id)) === "student true true", `${accS.status} ${await roleOf(freshS.id)}`);
