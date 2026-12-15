// Documents bucket: no XML (bug sweep 2026-11-28, C2 + app S1). A student uploaded an `<svg>` document straight to
// Storage as `text/xml` under a `.pdf` name and registered it as `application/pdf`; the counselor's signed link then ran
// its script. 20261216000008 widens private.is_active_content (Storage's insert policy and the documents guard) to every
// XML type, a type list with a comma, and .xml-family names; the API's isActiveContentFile matches it. Real API, real
// Storage, real database. test/unit/storage-path.test.ts has the same rule as a table.
import { ANON, SB, call, check, rest, sql, user } from "./harness.mjs";
import { studentOf } from "./imports-helpers.mjs";

const counselor = await user("c2-xml-counselor");
const student = await studentOf(counselor, "c2-xml-student");
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>document.documentElement.setAttribute("data-c2","ran")</script></svg>'
);
const PDF = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 10]);
let n = 0;
const pathFor = (who, name) => `${who.id}/${Date.now()}${n++}-c2-${name}`;
const put = (who, path, bytes, type) =>
  rest(who.token, "POST", `/storage/v1/object/student-documents/${path}`, bytes, { "Content-Type": type });
const stored = async (path) => Number(await sql(`select count(*) from storage.objects where bucket_id = 'student-documents' and name = '${path}'`));

// ---- Straight to Storage with the student's own token: every XML door is shut -----------------------------------
for (const [name, type] of [
  ["resume.pdf", "text/xml"],
  ["resume.pdf", "application/xml"],
  ["resume.pdf", "text/xml; charset=utf-8"],
  ["resume.pdf", "application/rss+xml"],
  ["resume.pdf", "text/xsl"],
  ["notes.xml", "application/pdf"],
  ["resume.pdf", "image/svg+xml"],
]) {
  const path = pathFor(student, name);
  const r = await put(student, path, SVG, type);
  check(`Storage: the student's ${name} as ${type} is refused`, r.status >= 400 && (await stored(path)) === 0, `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
}
// A comma-separated type: whatever Storage does with the header, no object may land with an XML/HTML type.
{
  const path = pathFor(student, "resume.pdf");
  const r = await put(student, path, SVG, "application/pdf, text/xml");
  const mime = await sql(`select coalesce(metadata->>'mimetype', '') from storage.objects where bucket_id = 'student-documents' and name = '${path}'`);
  check("Storage: a comma-separated type never stores an XML file", r.status >= 400 || !/xml|html/i.test(mime), `${r.status} ${mime}`);
}

// A signed upload URL: Storage checks the insert policy when the URL is made (no type yet) and writes the PUT without
// RLS, so the storage.objects trigger is what refuses it.
{
  const path = pathFor(student, "signed.pdf");
  const signed = await rest(student.token, "POST", `/storage/v1/object/upload/sign/student-documents/${path}`, {});
  check("Storage: the student can make a signed upload URL for their own folder", signed.status === 200 && typeof signed.body?.url === "string", `${signed.status}`);
  if (signed.status === 200) {
    const r = await fetch(`${SB}/storage/v1${signed.body.url}`, { method: "PUT", headers: { apikey: ANON, "Content-Type": "text/xml" }, body: SVG });
    check("Storage: an XML PUT to that signed URL is refused, nothing stored", r.status >= 400 && (await stored(path)) === 0, `${r.status}`);
  }
  const okPath = pathFor(student, "signed-ok.pdf");
  const okSigned = await rest(student.token, "POST", `/storage/v1/object/upload/sign/student-documents/${okPath}`, {});
  const okPut = await fetch(`${SB}/storage/v1${okSigned.body?.url}`, { method: "PUT", headers: { apikey: ANON, "Content-Type": "application/pdf" }, body: PDF });
  check("Storage: a PDF PUT to a signed URL still works", okPut.status === 200 && (await stored(okPath)) === 1, `${okPut.status}`);
}

// ---- The legitimate upload still works --------------------------------------------------------------------------
const goodPath = pathFor(student, "resume.pdf");
const up = await put(student, goodPath, PDF, "application/pdf");
check("Storage: the student's real PDF uploads (200)", up.status === 200, `${up.status} ${JSON.stringify(up.body).slice(0, 120)}`);

// ---- Through the API: registration refuses an XML type or name -------------------------------------------------
for (const [filename, mimeType] of [["resume.pdf", "text/xml"], ["resume.pdf", "application/atom+xml"], ["notes.xml", "application/pdf"], ["resume.pdf", "application/pdf,text/xml"]]) {
  const r = await call(student.token, "POST", "/files/documents", { storagePath: pathFor(student, "reg.pdf"), filename, mimeType, kind: "resume" });
  check(`API: registering ${filename} as ${mimeType} is refused (400)`, r.status === 400, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}
const ok = await call(student.token, "POST", "/files/documents", { storagePath: goodPath, filename: "resume.pdf", mimeType: "application/pdf", kind: "resume" });
check("API: the student's real PDF registers (201)", ok.status === 201 && ok.body?.id, `${ok.status} ${JSON.stringify(ok.body).slice(0, 160)}`);
const docId = ok.body?.id;

// ---- Straight through PostgREST: the documents guard refuses the same ---------------------------------------------
for (const [filename, mime] of [["resume.pdf", "application/xml"], ["feed.rss", "application/pdf"]]) {
  const r = await rest(student.token, "POST", "/rest/v1/documents", {
    student_id: student.id, owner_id: student.id, bucket: "student-documents", storage_path: pathFor(student, "direct.pdf"),
    filename, mime_type: mime,
  }, { Prefer: "return=representation" });
  check(`PostgREST: inserting a row ${filename} / ${mime} is refused`, r.status >= 400, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
}
for (const [col, value] of [["mime_type", "text/xml"], ["mime_type", "application/pdf, image/svg+xml"], ["filename", "resume.xml"]]) {
  const r = await rest(student.token, "PATCH", `/rest/v1/documents?id=eq.${docId}`, { [col]: value }, { Prefer: "return=representation" });
  const now = await sql(`select filename || ' ' || coalesce(mime_type, '') from public.documents where id = '${docId}'`);
  check(`PostgREST: changing the row's ${col} to "${value}" is refused`, r.status >= 400 && now === "resume.pdf application/pdf", `${r.status} ${now}`);
}

// ---- The counselor still opens the real file -------------------------------------------------------------------
const sign = await rest(counselor.token, "POST", `/storage/v1/object/sign/student-documents/${goodPath}`, { expiresIn: 60 });
check("the counselor still gets a signed link for the student's real PDF", sign.status === 200 && !!sign.body?.signedURL, `${sign.status}`);
const list = await call(counselor.token, "GET", `/files/documents?studentId=${student.id}`);
check("...and sees it in the student's files", list.status === 200 && Array.isArray(list.body) && list.body.some((d) => d.id === docId), `${list.status}`);
// A counselor's own XML upload is refused the same way (the rule is about the file, not who sends it).
const cPath = pathFor(student, "letter.pdf");
const cUp = await put(counselor, cPath, SVG, "application/xml");
check("Storage: a counselor's XML upload into the student's folder is refused too", cUp.status >= 400 && (await stored(cPath)) === 0, `${cUp.status}`);
