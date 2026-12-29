import assert from "node:assert/strict";
import { test } from "node:test";
import { PERSONAS } from "../../evals/list/personas.js";
import { INCOME_OPTIONS, SUPPORT_OPTIONS } from "../../src/lib/listV2Form.js";
import { parseArgs } from "../../scripts/compare/list-v1-v2.js";
import { offlineStudents } from "../../scripts/compare/offline.js";
import {
  alignedRows,
  answerKeyCsv,
  answerKeyJson,
  assignAB,
  blind,
  displayName,
  pickShown,
  sheetCsv,
  sheetHtml,
  type ShownSchool,
  type StudentLists,
} from "../../scripts/compare/sheet.js";
import { checkTarget } from "../../scripts/compare/target.js";

// The blind old-vs-new comparison sheet (scripts/compare, `npm run compare:lists`).

const lists = (prefix: string, n = 3): ShownSchool[] =>
  (["reach", "target", "likely"] as const).flatMap((fit) => Array.from({ length: n }, (_, i) => ({ name: `${prefix} ${fit} ${i + 1}`, fit })));
const student = (key: string): StudentLists => ({ studentKey: key, displayName: `Kid ${key.slice(-2)}`, v1: lists(`Old-${key.slice(-2)}`), v2: lists(`New-${key.slice(-2)}`) });
const info = { salt: "s", source: "offline-personas" as const, sizes: "matched" as const, v1Mode: "plain" as const, createdAt: "2026-12-29T00:00:00.000Z" };

test("assignAB is deterministic per salt and student, always one of each, and both orders occur", () => {
  for (let i = 0; i < 50; i++) {
    const a = assignAB("salt-1", `student-${i}`);
    assert.deepEqual(a, assignAB("salt-1", `student-${i}`));
    assert.notEqual(a.A, a.B);
    assert.deepEqual(new Set([a.A, a.B]), new Set(["v1", "v2"]));
  }
  const firsts = Array.from({ length: 50 }, (_, i) => assignAB("salt-1", `student-${i}`).A);
  assert.ok(firsts.includes("v1") && firsts.includes("v2"), "not every student gets the same order");
  // A different salt reshuffles (some student flips).
  assert.ok(Array.from({ length: 50 }, (_, i) => i).some((i) => assignAB("salt-1", `student-${i}`).A !== assignAB("salt-2", `student-${i}`).A));
});

test("blind: List A / B are exactly the version the answer key names, and the sheet never carries the key", () => {
  const input = Array.from({ length: 12 }, (_, i) => student(`00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`));
  const { sheet, key } = blind(input, "pepper");
  assert.equal(sheet.length, 12);
  assert.equal(key.length, 12);
  sheet.forEach((st, i) => {
    const k = key[i]!;
    assert.equal(st.code, k.code);
    assert.equal(k.studentKey, input[i]!.studentKey);
    assert.deepEqual(st.A, input[i]![k.A]);
    assert.deepEqual(st.B, input[i]![k.B]);
    assert.notEqual(k.A, k.B);
  });
  assert.deepEqual(sheet.map((s) => s.code).slice(0, 3), ["S01", "S02", "S03"]);
  for (const text of [sheetCsv(sheet), sheetHtml(sheet), JSON.stringify(sheet)]) {
    for (const s of input) assert.ok(!text.includes(s.studentKey), "no student key on the sheet");
    assert.ok(!/\bv[12]\b/i.test(text), "no version name on the sheet");
  }
  // The key files carry the mapping, the salt and the keys.
  const json = JSON.parse(answerKeyJson(key, { ...info, salt: "pepper" }));
  assert.equal(json.salt, "pepper");
  assert.deepEqual(json.students.map((s: { A: string }) => s.A), key.map((k) => k.A));
  assert.ok(answerKeyCsv(key).includes(input[0]!.studentKey));
  // The same salt reproduces it; a blank salt is refused.
  assert.deepEqual(blind(input, "pepper").key, key);
  assert.throws(() => blind(input, ""));
});

test("private data never reaches the sheet or the key, even when the objects passed in carry it", () => {
  const leaky = {
    studentKey: "k1",
    displayName: "Maya R.",
    incomeBand: "0-30k",
    supportServices: ["first_gen", "mental_health"],
    v1: [{ name: "Alpha College", fit: "reach", netPrice: 12345, incomeBand: "0-30k", reason: "cheap for 0-30k" }],
    v2: [{ name: "Beta College", fit: "likely", supportServices: ["disability"], score: 0.987654 }],
  } as unknown as StudentLists;
  const { sheet, key } = blind([leaky], "x");
  const outputs = [sheetCsv(sheet), sheetHtml(sheet), answerKeyJson(key, info), answerKeyCsv(key), JSON.stringify(sheet)];
  for (const text of outputs) {
    for (const bad of ["0-30k", "12345", "first_gen", "mental_health", "disability", "netPrice", "incomeBand", "support", "0.987654", "cheap"]) {
      assert.ok(!text.includes(bad), `${bad} leaked`);
    }
  }
  assert.deepEqual(Object.keys(sheet[0]!.A[0]!).sort(), ["fit", "name"]);
});

test("offline personas: private answers set, none of them in any output; every persona has two lists", () => {
  const withPrivate = PERSONAS.filter((p) => p.incomeBand || p.supportServices?.length);
  assert.ok(withPrivate.length >= 5, "the fixture personas include income ranges and support picks");
  const students = offlineStudents("matched");
  assert.equal(students.length, PERSONAS.length);
  for (const s of students) assert.ok(s.v1.length > 0 || s.v2.length > 0);
  const { sheet, key } = blind(students, "demo");
  const outputs = [sheetCsv(sheet), sheetHtml(sheet), answerKeyJson(key, info), answerKeyCsv(key)];
  for (const text of outputs) {
    for (const band of INCOME_OPTIONS) assert.ok(!text.includes(band), `income range ${band} leaked`);
    for (const opt of SUPPORT_OPTIONS) assert.ok(!text.includes(opt), `support pick ${opt} leaked`);
    // Persona ids (the offline stand-in for a name, e.g. "low-income-first-gen") are labels, not answers.
    const withoutNames = students.reduce((t, s) => t.split(s.displayName).join(""), text);
    assert.ok(!/income|net price|net_cost|support/i.test(withoutNames));
  }
  // Deterministic: the same run twice is the same sheet.
  assert.deepEqual(blind(offlineStudents("matched"), "demo"), { sheet, key });
});

test("matched sizes: both lists show min(v1, v2) schools per band (each from its own top of that band); as-shown keeps 4 a band", () => {
  const v1All = lists("old", 7);
  const v2Shown = [...lists("new", 4).filter((s) => s.fit !== "target"), ...lists("new", 5).filter((s) => s.fit === "target")];
  const m = pickShown(v1All, v2Shown, "matched");
  for (const f of ["reach", "target", "likely"] as const) assert.equal(m.v1.filter((s) => s.fit === f).length, m.v2.filter((s) => s.fit === f).length);
  assert.deepEqual(m.v1.filter((s) => s.fit === "target").map((s) => s.name), v1All.filter((s) => s.fit === "target").slice(0, 5).map((s) => s.name));
  const a = pickShown(v1All, v2Shown, "as-shown");
  assert.equal(a.v1.length, 12);
  assert.equal(a.v2.length, 13);
  // v1 short in a band: v2 is cut to v1's count there too (its own first ones), so the longer list never means v2.
  const v1Short = v1All.filter((s) => s.fit !== "target" || s.name.endsWith("1") || s.name.endsWith("2"));
  const ms = pickShown(v1Short, v2Shown, "matched");
  for (const f of ["reach", "target", "likely"] as const) assert.equal(ms.v1.filter((s) => s.fit === f).length, ms.v2.filter((s) => s.fit === f).length, f);
  assert.deepEqual(ms.v2.filter((s) => s.fit === "target").map((s) => s.name), v2Shown.filter((s) => s.fit === "target").slice(0, ms.v1.filter((s) => s.fit === "target").length).map((s) => s.name));
  // as-shown leaves v2 alone even when v1 is short.
  assert.equal(pickShown(v1Short, v2Shown, "as-shown").v2.length, 13);
  // In the offline run every persona's two lists are exactly the same length per band (and so in all).
  for (const s of offlineStudents("matched")) {
    for (const f of ["reach", "target", "likely"] as const) assert.equal(s.v1.filter((x) => x.fit === f).length, s.v2.filter((x) => x.fit === f).length, `${s.displayName} ${f}`);
  }
});

test("rows line up by band, and the CSV and HTML are safe", () => {
  const st = { code: "S01", displayName: "Al <b>", A: [{ name: "=HYPERLINK(\"x\")", fit: "reach" as const }], B: [{ name: "<script>alert(1)</script>", fit: "reach" as const }, { name: "Gamma", fit: "likely" as const }] };
  assert.deepEqual(alignedRows(st), [
    { band: "reach", n: 1, a: "=HYPERLINK(\"x\")", b: "<script>alert(1)</script>" },
    { band: "likely", n: 1, a: "", b: "Gamma" },
  ]);
  const csv = sheetCsv([st]);
  assert.ok(csv.startsWith("Student code,Student,Band,#,List A,List B,Which is better (A / B / Same),Why\r\n"));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), "formula cells are neutralised");
  assert.ok(csv.includes("Safety"), "the route's heading for likely");
  const html = sheetHtml([st]);
  assert.ok(!html.includes("<script>") && html.includes("&lt;script&gt;") && html.includes("Al &lt;b&gt;"));
  assert.ok(html.includes("default-src 'none'"));
});

test("displayName keeps a first name and last initial only", () => {
  assert.equal(displayName("Maya Rodriguez", "Student 1"), "Maya R.");
  assert.equal(displayName("  maya  de la cruz ", "Student 1"), "maya C.");
  assert.equal(displayName("Cher", "Student 1"), "Cher");
  assert.equal(displayName("", "Student 4"), "Student 4");
  assert.equal(displayName(null, "Student 4"), "Student 4");
  assert.equal(displayName("José Ñúñez", "x"), "José Ñ.");
  assert.equal(displayName("evil@example.com Smith", "x"), "evilexamplecom S.");
});

test("target guard: local by default, anything else only when named exactly", () => {
  assert.deepEqual(checkTarget("http://127.0.0.1:54321", null), { ok: true, host: "127.0.0.1", local: true });
  assert.equal(checkTarget("http://localhost:54321", null).ok, true);
  const prod = checkTarget("https://abcdefgh.supabase.co", null);
  assert.equal(prod.ok, false);
  assert.match(!prod.ok ? prod.reason : "", /--i-know-target=abcdefgh\.supabase\.co/);
  assert.equal(checkTarget("https://abcdefgh.supabase.co", "other.supabase.co").ok, false);
  assert.equal(checkTarget("https://abcdefgh.supabase.co", "ABCDEFGH.supabase.co").ok, true);
  assert.equal(checkTarget("not a url", null).ok, false);
  assert.equal(checkTarget("postgres://127.0.0.1/db", null).ok, false);
});

test("arguments: one source, uuids only, offline refuses database-only flags", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  assert.equal(parseArgs(["--offline"]).offline, true);
  assert.deepEqual(parseArgs(["--student", id, "--student", id]).students, [id, id]);
  assert.equal(parseArgs(["--counselor", id, "--max", "10"]).max, 10);
  assert.equal(parseArgs(["--offline"], "h.example").named, "h.example");
  assert.equal(parseArgs(["--offline", "--i-know-target=x.example"]).named, "x.example");
  assert.equal(parseArgs(["--offline", "--sizes", "as-shown"]).sizes, "as-shown");
  assert.throws(() => parseArgs([]));
  assert.throws(() => parseArgs(["--offline", "--student", id]));
  assert.throws(() => parseArgs(["--student", "not-a-uuid"]));
  assert.throws(() => parseArgs(["--offline", "--v1-match"]));
  assert.throws(() => parseArgs(["--offline", "--sizes", "big"]));
  assert.throws(() => parseArgs(["--offline", "--bogus"]));
  assert.throws(() => parseArgs(["--offline", "--seed", " "]));
});
