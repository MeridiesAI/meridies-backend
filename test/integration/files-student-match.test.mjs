// POST /files/documents/guess suggests a student only from the caller's own active students, and files nothing.
import { API, CLIENT, call, check, sql, user } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const mine = await user("file-match-a");
const colleague = await user("file-match-b");
const stranger = await user("file-match-c");
await firmWith(mine, [colleague]);

const named = async (counselor, name) => {
  const s = await studentOf(counselor, "file-match-student");
  await sql(`update public.profiles set full_name = '${name.replace(/'/g, "''")}' where id = '${s.id}'`);
  return s;
};
const maya = await named(mine, "Maya Testchen");
const liz = await named(mine, "Elizabeth O'Testor");
const theirs = await named(colleague, "Noah Testpark");
const elsewhere = await named(stranger, "Priya Testrao");

async function guess(token, filename, text = "") {
  const r = await fetch(`${API}/files/documents/guess?${new URLSearchParams({ filename, mimeType: "text/plain" })}`, {
    method: "POST",
    headers: { ...CLIENT, Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: new TextEncoder().encode(text),
  });
  return { status: r.status, body: await r.json() };
}

const byName = await guess(mine.token, "Maya_Testchen_Transcript.txt");
check("a full name in the filename suggests the student", byName.status === 200 && byName.body.student?.id === maya.id && byName.body.student.basis === "filename", JSON.stringify(byName.body));
check("the category is still sorted", byName.body.kind === "transcript", String(byName.body.kind));
const byText = await guess(mine.token, "scan-04.txt", "Official Transcript\nStudent: O'Testor, Elizabeth\nCumulative GPA 3.9\n");
check("a printed Student line suggests the student", byText.body.student?.id === liz.id && byText.body.student.basis === "text", JSON.stringify(byText.body));
check("the answer carries no name or text", !/testor|elizabeth/i.test(JSON.stringify(byText.body)), JSON.stringify(byText.body));
check("only a first name suggests nobody", (await guess(mine.token, "Maya transcript.txt")).body.student === null);

// Somebody else's students: a colleague's in the same firm, and a stranger's.
check("a colleague's student is never suggested", (await guess(mine.token, "Noah Testpark transcript.txt", "Student: Noah Testpark\nGrade 11\n")).body.student === null);
check("another practice's student is never suggested", (await guess(mine.token, "Priya Testrao transcript.txt", "Student: Priya Testrao\nGrade 11\n")).body.student === null);
check("their own Consultant does get them", (await guess(colleague.token, "Noah Testpark transcript.txt")).body.student?.id === theirs.id);
check("so does the other practice", (await guess(stranger.token, "Priya Testrao transcript.txt")).body.student?.id === elsewhere.id);

// A student may sort their own file, and is told nothing about anyone.
const asStudent = await guess(maya.token, "Maya_Testchen_Transcript.txt");
check("a student gets the category and no student", asStudent.status === 200 && asStudent.body.kind === "transcript" && !("student" in asStudent.body), JSON.stringify(asStudent.body));

// Same name twice, then one of them archived.
const twin = await named(mine, "Maya Testchen");
check("two students of one name suggest nobody", (await guess(mine.token, "Maya_Testchen_Transcript.txt")).body.student === null);
await sql(`update public.profiles set archived_at = now() where id = '${twin.id}'`);
check("an archived student of that name still makes it unclear", (await guess(mine.token, "Maya_Testchen_Transcript.txt")).body.student === null);
await sql(`update public.profiles set archived_at = now() where id = '${liz.id}'`);
check("an archived student is never suggested", (await guess(mine.token, "Elizabeth O'Testor resume.txt")).body.student === null);

// Moved to a colleague: theirs from then on.
await sql(`update public.profiles set counselor_id = '${colleague.id}' where id = '${liz.id}'`);
await sql(`update public.profiles set archived_at = null where id = '${liz.id}'`);
check("a student who moved is suggested to the new Consultant only", (await guess(mine.token, "Elizabeth O'Testor resume.txt")).body.student === null && (await guess(colleague.token, "Elizabeth O'Testor resume.txt")).body.student?.id === liz.id);

check("nothing was filed by asking", (await sql(`select count(*) from public.documents where owner_id in ('${mine.id}','${colleague.id}','${stranger.id}')`)) === "0");

// Filing stays guarded whatever a screen sends: a colleague's student is refused.
const forced = await call(mine.token, "POST", "/files/documents", { studentId: theirs.id, storagePath: `${mine.id}/x-${Date.now()}.txt`, filename: "x.txt", kind: "transcript" });
check("filing to a colleague's student is refused", forced.status >= 400, `status ${forced.status}`);
