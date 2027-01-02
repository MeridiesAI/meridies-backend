// test/unit/document-student.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { guessStudent, type StudentOnRoster } from "../../src/lib/documentStudent.js";
import { sortForFiling } from "../../src/lib/documentSort.js";

const on = (...names: string[]): StudentOnRoster[] => names.map((name) => ({ id: name, name, active: true }));
const ROSTER = on("Maya Chen", "Noah Park", "Elizabeth O'Connor", "José Núñez", "Maria De La Cruz", "Ana Smith-Jones", "Robert Hall Jr.", "Jean-Luc Moreau", "Sofia Rose Patel");
const who = (filename: string, text: string | null = null, roster = ROSTER, kind: string | null = null) => guessStudent({ filename, text, kind, roster });
const byName = (filename: string, roster = ROSTER) => who(filename, null, roster)?.id ?? null;
const byText = (text: string, roster = ROSTER, kind: string | null = null) => who("scan001.pdf", text, roster, kind)?.id ?? null;

test("the matcher never imports anything that can call a model", () => {
  const src = readFileSync(new URL("../../src/lib/documentStudent.ts", import.meta.url), "utf8");
  assert.deepEqual([...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]), ["./imports/names.js"]);
});

test("a full name in the filename, however it is written", () => {
  for (const f of [
    "Maya Chen transcript.pdf", "Maya_Chen_Transcript.pdf", "MayaChen-Resume.docx", "maya-chen.pdf", "MAYA CHEN.PDF", "Chen, Maya - transcript.pdf",
    "Chen_Maya_Transcript.pdf", "2027 Maya Chen SAT scores.pdf", "Transcript - Maya Chen (final).pdf", "Maya R. Chen resume.pdf", "Maya Chen's resume.pdf",
    "Maya Chen - Why Cornell.docx",
  ]) assert.deepEqual(who(f), { id: "Maya Chen", basis: "filename" }, f);
  assert.equal(byName("Liz OConnor essay.docx"), "Elizabeth O'Connor");
  assert.equal(byName("Beth_O'Connor_essay.docx"), "Elizabeth O'Connor");
  assert.equal(byName("Jose Nunez transcript.pdf"), "José Núñez");
  assert.equal(byName("José Núñez transcript.pdf".normalize("NFD")), "José Núñez");
  assert.equal(byName("MariaDeLaCruz_Resume.pdf"), "Maria De La Cruz");
  assert.equal(byName("Ana Smith Jones resume.pdf"), "Ana Smith-Jones");
  assert.equal(byName("Jean Luc Moreau resume.pdf"), "Jean-Luc Moreau");
  assert.equal(byName("Sofia Patel resume.pdf"), "Sofia Rose Patel");
  assert.equal(byName("Maya McDonald resume.pdf", on("Maya McDonald")), "Maya McDonald");
  assert.equal(byName("李明_transcript.pdf", on("李明")), "李明");
  assert.equal(byName("May Lin resume.pdf", on("Meiling (May) Lin")), "Meiling (May) Lin");
});

test("less than a full name is never enough", () => {
  for (const f of ["Maya transcript.pdf", "Chen transcript.pdf", "M Chen.pdf", "Maya C.pdf", "transcript.pdf", "Mayan Chenille.pdf", "Ana Smith.pdf", "Chen family taxes.pdf", "Maya.pdf"]) {
    assert.equal(byName(f), null, f);
  }
  assert.equal(byName("Maya transcript.pdf", on("Maya")), null);
  assert.equal(byText("Student: Maya\nCumulative GPA 3.9"), null);
});

test("somebody else's longer name isn't the student's", () => {
  for (const f of ["Anna Maya Chen resume.pdf", "Chen Maya Park.pdf", "Jordan Chen Maya Lopez.pdf", "Park, Maya Chen.pdf", "Maya & Leo Chen taxes.pdf", "Maya Leo Chen.pdf"]) {
    assert.equal(byName(f), null, f);
  }
  assert.equal(byText("Student: Maya Chen-Ramirez"), null);
  assert.equal(byText("Student: Anna Maya Chen"), null);
  // A father and son: the suffix has to agree.
  assert.equal(byName("Robert Hall Jr transcript.pdf"), "Robert Hall Jr.");
  assert.equal(byName("Robert Hall 1040.pdf"), null);
  assert.equal(byName("Maya Chen Sr.pdf"), null);
});

test("two students who could be meant: the Consultant picks", () => {
  const twins = [{ id: "a", name: "Maya Chen", active: true }, { id: "b", name: "Maya Chen", active: true }];
  assert.equal(who("Maya Chen transcript.pdf", "Student: Maya Chen", twins), null);
  assert.equal(byName("Alex Kim.pdf", on("Alexander Kim", "Alexandra Kim")), null);
  assert.equal(byName("Ana Garcia.pdf", on("Ana Garcia", "Ana Garcia Lopez")), null);
  assert.equal(byName("Ana Garcia Lopez.pdf", on("Ana Garcia", "Ana Garcia Lopez")), "Ana Garcia Lopez");
  assert.equal(byName("Maya Chen and Noah Park.pdf"), null);
  assert.equal(byName("Maya Chen and Noah project.pdf"), null);
  assert.equal(byText("Student: Maya Chen\n\nStudent: Noah Park"), null);
  assert.equal(who("Maya Chen.pdf", "Student: Noah Park"), null);
  assert.equal(byText("Student: Maya Chen\nLab partner was Noah Park"), null);
  // An archived student is never suggested, and still makes the name unclear.
  const old = { id: "old", name: "Maya Chen", active: false };
  assert.equal(who("Maya Chen.pdf", null, [old]), null);
  assert.equal(who("Maya Chen.pdf", null, [old, { id: "new", name: "Maya Chen", active: true }]), null);
});

test("printed where a file says whose it is", () => {
  for (const t of [
    "OFFICIAL TRANSCRIPT\nStudent: Maya Chen   Grade: 11",
    "Westlake High School\nStudent Name: Chen, Maya Rose\nDate of Birth: 01/02/2009",
    "Student Name\nMaya Chen\nGrade 11",
    "Grade: 11 Name: MAYA CHEN",
    "Maya Chen\nmaya@example.com | (512) 555-0100\nEducation",
    "Maya Chen | Austin, TX\nEducation",
    "Maya Rose Chen\nEnglish 11\n\nThe first time I failed",
    "Maya Chen Resume\nEducation",
    "Parent/Guardian: Wei Chen\nStudent: Maya Chen",
  ]) assert.deepEqual(who("scan001.pdf", t), { id: "Maya Chen", basis: "text" }, t);
  assert.equal(byText("Letter of Recommendation for Maya Chen\n\nDear committee,", ROSTER, "recommendation-letter"), "Maya Chen");
  assert.equal(byText("Re: Maya Chen\n\nTo whom it may concern,", ROSTER, "recommendation-letter"), "Maya Chen");
});

test("a name that is somebody around the student is not evidence", () => {
  for (const t of [
    "Common App\nApplicant: Leo Chen\nSibling: Maya Chen",
    "Siblings\nName: Maya Chen\nAge: 17",
    "Parent name: Maya Chen",
    "Emergency contact\nName: Maya Chen",
    "Counselor: Maya Chen",
    "Form 1040\nDependents: Maya Chen",
    "We went to the lake with Maya Chen and her dog.",
    "Student teacher: Maya Chen",
  ]) assert.equal(byText(t), null, t);
  for (const f of ["Letter by Maya Chen.pdf", "From Maya Chen.pdf", "Maya Chen brother essay.pdf", "Maya Chen's mom 1040.pdf", "Rec letter Ms. Maya Chen.pdf", "Maya Chen parent taxes.pdf"]) {
    assert.equal(byName(f), null, f);
  }
});

test("the writer of a letter is not its student", () => {
  const letter = "Maya Chen\n12 Oak Street\n\nDear Admissions Committee,\nI highly recommend Jordan Lee.\n\nSincerely,\nMaya Chen";
  assert.equal(byText(letter), null);
  assert.equal(who("Maya Chen rec letter.pdf", letter), null);
  assert.equal(who("Jordan rec.pdf", "Dear committee,\nI recommend Jordan.\n\nSincerely,\nMaya Chen"), null);
  assert.equal(who("Maya Chen rec letter.pdf", "Dear committee,\nI highly recommend Maya.\n\nSincerely,\nDana Ruiz")?.id, "Maya Chen");
});

test("a file that says it is about somebody else beats its filename", () => {
  assert.equal(who("Maya Chen.pdf", "Student: Jordan Lee\nGrade 11"), null);
  assert.equal(who("Maya Chen.pdf", "Student Name:\nJordan Lee"), null);
  assert.equal(who("Maya Chen.pdf", "Student: Maya Lopez"), null);
  assert.equal(who("Maya Chen.pdf", "Name: Jordan Lee"), null);
  assert.equal(who("Maya Chen.pdf", "Parent\nName: Wei Chen")?.id, "Maya Chen");
  assert.equal(who("Maya Chen.pdf", "Student: Maya C.\nGrade 11")?.id, "Maya Chen");
  assert.equal(who("Maya Chen.pdf", "Student Name: Date of Birth: Grade:")?.id, "Maya Chen");
});

test("a second student past the first pages stops the suggestion", async () => {
  const pages = (last: string) => new TextEncoder().encode(`Student: Maya Chen\n${"Course line A 95\n".repeat(2_000)}${last}`);
  const roster = on("Maya Chen", "Noah Park");
  assert.deepEqual((await sortForFiling(pages("End"), "scan.txt", "text/plain", roster)).student, { id: "Maya Chen", basis: "text" });
  assert.equal((await sortForFiling(pages("Student: Noah Park"), "scan.txt", "text/plain", roster)).student, null);
});

test("a file that could be read but wasn't gets no student; an image has its name; no roster, no student", async () => {
  const junk = new TextEncoder().encode("not a pdf");
  const roster = on("Maya Chen");
  const locked = await sortForFiling(junk, "Maya Chen transcript.pdf", "application/pdf", roster);
  assert.equal(locked.student, null);
  assert.equal(locked.kind, "transcript"); // the category is sorted as before
  assert.deepEqual((await sortForFiling(junk, "Maya Chen transcript.png", "image/png", roster)).student, { id: "Maya Chen", basis: "filename" });
  assert.deepEqual((await sortForFiling(new Uint8Array(), "Maya Chen transcript.pdf", "application/pdf", roster)).student, { id: "Maya Chen", basis: "filename" });
  assert.equal((await sortForFiling(new Uint8Array(), "Maya Chen transcript.pdf", "application/pdf", null)).student, null);
});

test("hostile text and a big roster stay quick", () => {
  const roster = on("Maya Chen", ...Array.from({ length: 500 }, (_, i) => `Student${String.fromCharCode(97 + (i % 26))} Family${String.fromCharCode(97 + Math.floor(i / 26))}`));
  for (const t of [" ".repeat(200_000), "name".padEnd(200_000, " ") + "x", "Student: ".repeat(22_000), "Maya Chen ".repeat(20_000), "Name:\n".repeat(33_000), "a,".repeat(100_000), "Maya ".repeat(40_000), "-".repeat(200_000)]) {
    const start = performance.now();
    guessStudent({ filename: "scan.pdf", text: t, kind: null, roster });
    const ms = performance.now() - start;
    assert.ok(ms < 1_500, `${JSON.stringify(t.slice(0, 12))} took ${Math.round(ms)} ms`);
  }
});
