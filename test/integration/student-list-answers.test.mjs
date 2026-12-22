// List builder v2: the student's list form answers (20261222000003). The income range and support services are
// readable and writable only by the student and their primary counselor, straight through PostgREST too. The ordinary
// answers follow the standard student rules. Database only.
import { check, rest, sql, user } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const P = await user("la-primary");
const F = await user("la-firm-colleague");
await firmWith(P, [F]);
const C1 = await user("la-read-collab");
const C2 = await user("la-write-collab");
const S = await studentOf(P, "la-student");
const S2 = await studentOf(P, "la-other-student");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${S.id}', '${C1.id}', 'read'), ('${S.id}', '${C2.id}', 'write')`);
const G = await user("la-parent", "student");
await sql(`update public.profiles set role = 'parent', parent_email = '${G.email}' where id = '${G.id}'`);
await sql(`insert into public.guardians (student_id, full_name, relationship, email, alerts_enabled) values ('${S.id}', 'Parent', 'Mother', '${G.email}', true)`);

const PRIVATE = "/rest/v1/student_list_private_answers";
const stored = () => sql(`select coalesce(income_band, '-') || '|' || array_to_string(support_services, ',') from public.student_list_private_answers where student_id = '${S.id}'`);

// ---- The student and their primary counselor ----
const own = await rest(S.token, "POST", PRIVATE, { student_id: S.id, income_band: "30-48k", support_services: ["first_gen", "disability"] });
check("S writes their own private answers", own.status === 201, `${own.status} ${JSON.stringify(own.body)}`);
const ownRead = await rest(S.token, "GET", `${PRIVATE}?student_id=eq.${S.id}&select=income_band,support_services`);
check("...and reads them", ownRead.status === 200 && ownRead.body?.[0]?.income_band === "30-48k", JSON.stringify(ownRead.body));
const pRead = await rest(P.token, "GET", `${PRIVATE}?student_id=eq.${S.id}&select=income_band`);
check("P (the primary counselor) reads them", pRead.status === 200 && pRead.body?.[0]?.income_band === "30-48k", JSON.stringify(pRead.body));
const pWrite = await rest(P.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { income_band: "48-75k" }, { Prefer: "return=representation" });
check("P writes them", pWrite.status === 200 && (await stored()) === "48-75k|first_gen,disability", `${pWrite.status}`);

// ---- Nobody else ----
for (const [who, u] of [["C1 (read collaborator)", C1], ["C2 (write collaborator)", C2], ["F (firm colleague)", F], ["G (parent)", G], ["S2 (another student)", S2]]) {
  const r = await rest(u.token, "GET", `${PRIVATE}?student_id=eq.${S.id}&select=income_band`);
  check(`${who} reads 0 rows`, r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  const upd = await rest(u.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { income_band: "0-30k" });
  const del = await rest(u.token, "DELETE", `${PRIVATE}?student_id=eq.${S.id}`);
  check(`${who}'s update and delete change nothing`, (await stored()) === "48-75k|first_gen,disability", `${upd.status} ${del.status}`);
}
const fresh = await studentOf(P, "la-fresh");
await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${fresh.id}', '${C2.id}', 'write')`);
const plant = await rest(C2.token, "POST", PRIVATE, { student_id: fresh.id, income_band: "0-30k" });
check("a write collaborator can't insert answers for a shared student", plant.status >= 400, `${plant.status}`);
const otherPlant = await rest(S2.token, "POST", PRIVATE, { student_id: S.id, income_band: "0-30k" });
check("another student can't insert answers for S", otherPlant.status >= 400, `${otherPlant.status}`);

// ---- The value rules ----
const badBand = await rest(S.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { income_band: "52000" });
check("an income band outside the list is refused", badBand.status >= 400, `${badBand.status}`);
const badService = await rest(S.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { support_services: ["therapy_dogs"] });
check("an unknown support service is refused", badService.status >= 400, `${badService.status}`);

// ---- A caseload transfer moves the access ----
const P2 = await user("la-new-primary");
await sql(`update public.profiles set counselor_id = '${P2.id}' where id = '${S.id}'`);
const newRead = await rest(P2.token, "GET", `${PRIVATE}?student_id=eq.${S.id}&select=income_band`);
const oldRead = await rest(P.token, "GET", `${PRIVATE}?student_id=eq.${S.id}&select=income_band`);
check("after a caseload transfer the new primary reads them and the old one doesn't",
  newRead.body?.[0]?.income_band === "48-75k" && Array.isArray(oldRead.body) && oldRead.body.length === 0, `${JSON.stringify(newRead.body)} ${JSON.stringify(oldRead.body)}`);
await sql(`update public.profiles set counselor_id = '${P.id}' where id = '${S.id}'`);

// ---- The ordinary answers: the standard student rules ----
const PREFS = "/rest/v1/student_list_preferences";
const sPrefs = await rest(S.token, "POST", PREFS, { student_id: S.id, answers: { size: { importance: "very" } }, home_state: "CA" });
check("S writes their ordinary answers", sPrefs.status === 201, `${sPrefs.status} ${JSON.stringify(sPrefs.body)}`);
const c1Read = await rest(C1.token, "GET", `${PREFS}?student_id=eq.${S.id}&select=home_state`);
check("C1 (read collaborator) reads them", c1Read.body?.[0]?.home_state === "CA", JSON.stringify(c1Read.body));
const c1Write = await rest(C1.token, "PATCH", `${PREFS}?student_id=eq.${S.id}`, { home_state: "NY" });
check("C1 can't change them", (await sql(`select home_state from public.student_list_preferences where student_id = '${S.id}'`)) === "CA", `${c1Write.status}`);
const c2Write = await rest(C2.token, "PATCH", `${PREFS}?student_id=eq.${S.id}`, { home_state: "TX" }, { Prefer: "return=representation" });
check("C2 (write collaborator) writes them", c2Write.status === 200 && (await sql(`select home_state from public.student_list_preferences where student_id = '${S.id}'`)) === "TX", `${c2Write.status}`);
const fRead = await rest(F.token, "GET", `${PREFS}?student_id=eq.${S.id}&select=home_state`);
check("F (firm colleague, not shared) reads nothing", Array.isArray(fRead.body) && fRead.body.length === 0, JSON.stringify(fRead.body));
const badState = await rest(S.token, "PATCH", `${PREFS}?student_id=eq.${S.id}`, { home_state: "California" });
check("home_state must be two capital letters", badState.status >= 400, `${badState.status}`);
const big = await rest(S.token, "PATCH", `${PREFS}?student_id=eq.${S.id}`, { answers: { blob: "x".repeat(17000) } });
check("answers over 16,000 bytes are refused", big.status >= 400, `${big.status}`);

await sql(`delete from public.guardians where student_id = '${S.id}'`);

// ---- Review fixes: a row can't move to another student; updated_by is always the writer ----
{
  const T = await studentOf(P, "la-move-target");
  await sql(`insert into public.student_collaborators (student_id, counselor_id, access) values ('${T.id}', '${C2.id}', 'write')`);
  const move = await rest(C2.token, "PATCH", `/rest/v1/student_list_preferences?student_id=eq.${S.id}`, { student_id: T.id });
  check("a write collaborator of two students can't move one's answers to the other", move.status >= 400 && (await sql(`select count(*) from public.student_list_preferences where student_id = '${T.id}'`)) === "0", `${move.status}`);
  const forged = await rest(P.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { income_band: "75-110k", updated_by: C1.id });
  check("updated_by can't be written by a client", forged.status >= 400, `${forged.status}`);
  await rest(P.token, "PATCH", `${PRIVATE}?student_id=eq.${S.id}`, { income_band: "75-110k" });
  check("updated_by is the writer's own id", (await sql(`select updated_by from public.student_list_private_answers where student_id = '${S.id}'`)) === P.id);
  await rest(C2.token, "PATCH", `/rest/v1/student_list_preferences?student_id=eq.${S.id}`, { home_state: "WA" });
  check("...on the ordinary answers too", (await sql(`select updated_by from public.student_list_preferences where student_id = '${S.id}'`)) === C2.id);
}
