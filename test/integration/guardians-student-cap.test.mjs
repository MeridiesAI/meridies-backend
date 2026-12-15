// A student's own parents: the 4-parent cap and "not primary" hold in the database, not just the API
// (bug sweep 2026-11-28, R2-2; migration 20261216000010). Before it, 12 parallel PostgREST inserts by a student all
// succeeded and a student's insert could set is_primary. Real API, real database (RLS + guardians_student_insert_guard).
import { call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const tag = Date.now().toString(36);
const c = await user("gcap-counselor");
const s = await studentOf(c, "gcap-student");
const s2 = await studentOf(c, "gcap-racer");
const count = async (id) => Number(await sql(`select count(*) from public.guardians where student_id = '${id}'`));
const direct = (who, sid, i, extra = {}) =>
  rest(who.token, "POST", "/rest/v1/guardians", { student_id: sid, full_name: `Direct ${i}`, email: `direct-${i}-${tag}@example.test`, ...extra }, { Prefer: "return=representation" });

// ---- is_primary: a student's own insert never takes it -----------------------------------------------------
const cAdd = await call(c.token, "POST", "/accountability/guardians", { studentId: s.id, full_name: "Counselor Parent", email: `cparent-${tag}@example.test` });
check("counselor adds a parent (API)", cAdd.status === 200 || cAdd.status === 201, `${cAdd.status} ${JSON.stringify(cAdd.body).slice(0, 160)}`);
const prim = await direct(s, s.id, "primary", { is_primary: true, alerts_enabled: true });
const pid = Array.isArray(prim.body) ? prim.body[0]?.id : null;
check("PostgREST: a student's insert can't make itself primary (nor switch alerts on)",
  prim.status === 201 && (await sql(`select is_primary || ':' || alerts_enabled from public.guardians where id = '${pid}'`)) === "false:false",
  `status ${prim.status}`);
const viaApi = await call(s.token, "POST", "/me/guardians", { name: "Api Parent", relationship: "Mother", email: `api-${tag}@example.test` });
check("API: the student's normal add still works (3 on file)", viaApi.status === 201 && (await count(s.id)) === 3, `${viaApi.status} ${JSON.stringify(viaApi.body).slice(0, 160)}`);

// ---- the cap, straight through PostgREST, in parallel ----------------------------------------------------------
const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => direct(s, s.id, `burst${i}`)));
const created = burst.filter((r) => r.status === 201).length;
const refused = burst.filter((r) => r.status === 400 && r.body?.code === "23514").length;
check("PostgREST: 12 parallel inserts by the student add exactly one (the 4th)", created === 1 && refused === 11 && (await count(s.id)) === 4,
  `created ${created}, refused ${refused}, on file ${await count(s.id)}, statuses ${burst.map((r) => r.status).join(",")}`);
const api5 = await call(s.token, "POST", "/me/guardians", { name: "Fifth", relationship: "Other", email: `fifth-${tag}@example.test` });
check("API: a 5th is 409 guardians_full", api5.status === 409 && api5.body?.code === "guardians_full", `${api5.status} ${JSON.stringify(api5.body)}`);

// ---- the cap through the API, in parallel (each request's own count passes; the trigger answers) ----------------
const apiBurst = await Promise.all(Array.from({ length: 8 }, (_, i) =>
  call(s2.token, "POST", "/me/guardians", { name: `Racer ${i}`, relationship: "Other", email: `racer-${i}-${tag}@example.test` })));
const ok = apiBurst.filter((r) => r.status === 201).length;
const full = apiBurst.filter((r) => r.status === 409 && r.body?.code === "guardians_full").length;
check("API: 8 parallel adds give exactly 4, the rest 409 guardians_full", ok === 4 && full === 4 && (await count(s2.id)) === 4,
  `ok ${ok}, full ${full}, other ${apiBurst.filter((r) => r.status !== 201 && r.status !== 409).map((r) => `${r.status}:${r.body?.code}`).join(",")}, on file ${await count(s2.id)}`);

// ---- legitimate flows are unchanged ----------------------------------------------------------------------------
const rm = await call(s.token, "DELETE", `/me/guardians/${viaApi.body?.guardian?.id}`);
const again = await call(s.token, "POST", "/me/guardians", { name: "Api Parent", relationship: "Mother", email: `again-${tag}@example.test` });
check("a student under the cap again (after removing one) can add again", rm.status === 200 && again.status === 201 && (await count(s.id)) === 4, `${rm.status}/${again.status}`);
const cOver = await call(c.token, "POST", "/accountability/guardians", { studentId: s.id, full_name: "Counselor Fifth", email: `cfifth-${tag}@example.test` });
check("the counselor isn't capped (API)", (cOver.status === 200 || cOver.status === 201) && (await count(s.id)) === 5, `${cOver.status}`);
const cPrim = await direct(c, s.id, "cprimary", { is_primary: true });
const cpid = Array.isArray(cPrim.body) ? cPrim.body[0]?.id : null;
check("the counselor's direct insert keeps is_primary and isn't capped", cPrim.status === 201 && (await sql(`select is_primary::text from public.guardians where id = '${cpid}'`)) === "true", `status ${cPrim.status}`);
await sql(`insert into public.guardians (student_id, full_name, email, is_primary) values ('${s.id}', 'Service Row', 'svc-${tag}@example.test', true)`);
check("a service-role / postgres insert isn't capped", (await count(s.id)) === 7);
const sOver = await direct(s, s.id, "over");
check("...and the student, over the cap, is still refused", sOver.status === 400 && sOver.body?.code === "23514" && (await count(s.id)) === 7, `status ${sOver.status}`);

// ---- another student can't use the guard to probe or write someone else's record ----------------------------------
const cross = await direct(s2, s.id, "cross");
check("another student's insert for this student is refused by RLS (42501, not the cap)", cross.status === 403 && cross.body?.code === "42501", `${cross.status} ${JSON.stringify(cross.body)}`);
