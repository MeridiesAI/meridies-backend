// Documents: a student can't rewrite a file's extracted text or read status, or re-type a file their counselor
// uploaded (bug sweep 2026-11-28, C7; migration 20261216000001). Refused through the API and straight through
// PostgREST; the student's own uploads, the counselor's type confirmation and the service role's writes still work.
import { call, check, rest, sql, SB, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const counselor = await user("c7-guard-counselor");
const student = await studentOf(counselor, "c7-guard-student");
const tag = Date.now();

const counselorDoc = (kind, text) =>
  sql(`with d as (insert into public.documents (student_id, owner_id, storage_path, filename, kind, parse_status, parsed_data)
    values ('${student.id}', '${counselor.id}', '${counselor.id}/c7-${kind}-${tag}.pdf', '${kind}.pdf', '${kind}', 'parsed',
            jsonb_build_object('text', '${text}')) returning id) select id from d`);
const stateOf = (id) => sql(`select kind || '|' || parse_status || '|' || coalesce(parse_error, '') || '|' || coalesce(parsed_data->>'text', '')
  from public.documents where id = '${id}'`);
const refused = (r) => r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0);

const transcript = await counselorDoc("transcript", "Cumulative GPA 3.10");
const financial = await counselorDoc("financial", "Family income 40000");
const transcriptBefore = await stateOf(transcript);
const financialBefore = await stateOf(financial);

// ---- PostgREST as the student: the counselor's transcript text, status and error ---------------------------------
for (const [label, body] of [
  ["parsed_data", { parsed_data: { text: "Cumulative GPA 4.00" } }],
  ["parsed_data + parse_status", { parsed_data: { text: "Cumulative GPA 4.00" }, parse_status: "parsed" }],
  ["parse_status", { parse_status: "failed" }],
  ["parse_error", { parse_error: "unreadable" }],
]) {
  const r = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${transcript}`, body, { Prefer: "return=representation" });
  check(`PostgREST: the student's ${label} on the counselor's transcript is refused`, refused(r), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}
check("...and the transcript is untouched", (await stateOf(transcript)) === transcriptBefore, await stateOf(transcript));

// ---- PostgREST as the student: re-typing the counselor's financial file ---------------------------------------------
const retype = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${financial}`, { kind: "other" }, { Prefer: "return=representation" });
check("PostgREST: the student's financial -> other on the counselor's file is refused", refused(retype), `${retype.status} ${JSON.stringify(retype.body).slice(0, 160)}`);
check("...and it is still financial", (await stateOf(financial)) === financialBefore, await stateOf(financial));

// ---- The API as the student: same answer ----------------------------------------------------------------------------
const apiRetype = await call(student.token, "PATCH", `/files/documents/${financial}`, { kind: "other" });
check("API: the student's re-type of the counselor's file is 403", apiRetype.status === 403, `${apiRetype.status} ${JSON.stringify(apiRetype.body)}`);
const apiText = await call(student.token, "PATCH", `/files/documents/${transcript}`, { parsedData: { text: "x" } });
check("API: the student can't send text at all (400, strict body)", apiText.status === 400, String(apiText.status));
check("...and both files are untouched", (await stateOf(financial)) === financialBefore && (await stateOf(transcript)) === transcriptBefore);

// ---- PostgREST as the student: an insert with text already "extracted" ----------------------------------------------
const insertDoc = (extra) =>
  rest(student.token, "POST", "/rest/v1/documents", {
    student_id: student.id, owner_id: student.id, storage_path: `${student.id}/c7-ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.pdf`,
    filename: "mine.pdf", kind: "transcript", ...extra,
  }, { Prefer: "return=representation" });
for (const [label, extra] of [
  ["parsed_data", { parsed_data: { text: "Cumulative GPA 4.00" } }],
  ["parse_status parsed", { parse_status: "parsed" }],
  ["parse_error", { parse_error: "no-text" }],
]) {
  const r = await insertDoc(extra);
  check(`PostgREST: the student's insert with ${label} is refused`, r.status >= 400, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}

// ---- The student's legitimate writes: their own upload, plain ------------------------------------------------------
const own = await insertDoc({});
const ownId = Array.isArray(own.body) ? own.body[0]?.id : null;
check("PostgREST: the student's plain insert of their own file still works", own.status === 201 && Boolean(ownId), `${own.status} ${JSON.stringify(own.body).slice(0, 160)}`);
if (ownId) {
  const ownRetype = await call(student.token, "PATCH", `/files/documents/${ownId}`, { kind: "essay", title: "My essay" });
  check("API: the student can still re-type and rename their own upload", ownRetype.status === 200 && ownRetype.body.kind === "essay", `${ownRetype.status} ${JSON.stringify(ownRetype.body).slice(0, 160)}`);
  const ownRest = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${ownId}`, { kind: "resume" }, { Prefer: "return=representation" });
  check("PostgREST: ...and re-type it directly", ownRest.status === 200 && ownRest.body?.[0]?.kind === "resume", `${ownRest.status}`);
  const ownText = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${ownId}`, { parsed_data: { text: "made up" } }, { Prefer: "return=representation" });
  check("PostgREST: but not write text into their own upload either", refused(ownText), `${ownText.status}`);
}
const rename = await call(student.token, "PATCH", `/files/documents/${transcript}`, { title: "My transcript" });
check("API: the student can still rename the counselor's file (title only)", rename.status === 200, `${rename.status} ${JSON.stringify(rename.body).slice(0, 160)}`);

// ---- The counselor: re-types and queues extraction exactly as before ------------------------------------------------
const cRetype = await call(counselor.token, "PATCH", `/files/documents/${financial}`, { kind: "other" });
check("API: the counselor re-types their own financial file (200)", cRetype.status === 200 && cRetype.body.kind === "other", `${cRetype.status} ${JSON.stringify(cRetype.body).slice(0, 160)}`);
const cConfirm = await call(counselor.token, "PATCH", `/files/documents/${transcript}`, { kind: "transcript" });
check("API: the counselor's type confirmation still resets parse_status to pending", cConfirm.status === 200 && cConfirm.body.parseStatus === "pending", `${cConfirm.status} ${cConfirm.body?.parseStatus}`);
const cRest = await rest(counselor.token, "PATCH", `/rest/v1/documents?id=eq.${transcript}`, { parse_status: "failed", parse_error: "unreadable" }, { Prefer: "return=representation" });
check("PostgREST: the counselor's session is not held to the student rule", cRest.status === 200 && cRest.body?.[0]?.parse_status === "failed", `${cRest.status}`);

// ---- The service role (the extraction worker) still writes the text ---------------------------------------------------
const svc = await fetch(`${SB}/rest/v1/documents?id=eq.${transcript}`, {
  method: "PATCH",
  headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", Prefer: "return=representation" },
  body: JSON.stringify({ parse_status: "parsed", parse_error: null, parsed_data: { text: "Cumulative GPA 3.10 (re-read)" } }),
});
check("the service role writes extracted text", svc.status === 200 && (await stateOf(transcript)).endsWith("|parsed||Cumulative GPA 3.10 (re-read)"), `${svc.status} ${await stateOf(transcript)}`);
