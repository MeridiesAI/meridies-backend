/**
 * The blind old-vs-new comparison sheet (scripts/compare/list-v1-v2.ts): pure functions, no database, no network.
 *
 * For each student the v1 list and the v2 list are labelled "List A" / "List B" by a coin flip seeded with the run's
 * salt and the student's key, so the same salt always gives the same labels (a re-run reproduces the sheet) and the
 * counselor can't tell which list is which. The sheet carries ONLY a short code (S01...), the student's first name and
 * last initial, and per list each school's name and band. The answer key (A/B -> v1/v2) is a separate file.
 *
 * Private data: nothing here reads an income range, support services, net price, scores or reasons. The writers copy
 * exactly two fields of each school (name, band), whatever else the objects passed in carry, so a richer object can
 * never leak a field into the sheet (test/unit/list-compare.test.ts).
 */

import { createHash, randomBytes } from "node:crypto";
import { toCsv } from "../../src/lib/csv.js";

export type Band = "reach" | "target" | "likely";
export const BANDS: readonly Band[] = ["reach", "target", "likely"];
/** What a counselor sees as the band heading (the route's headings). */
export const BAND_LABEL: Record<Band, string> = { reach: "Reach", target: "Target", likely: "Safety" };

export type Version = "v1" | "v2";
/** One school as the sheet shows it. */
export type ShownSchool = { name: string; fit: Band };
/** One student's two lists, in display order (reaches, targets, likelies). */
export type StudentLists = {
  /** Stable key that seeds the A/B flip (a profile id, or a persona id offline). Written to the answer key only. */
  studentKey: string;
  /** First name and last initial (displayName()). */
  displayName: string;
  v1: readonly ShownSchool[];
  v2: readonly ShownSchool[];
};

export type SheetStudent = { code: string; displayName: string; A: ShownSchool[]; B: ShownSchool[] };
export type AnswerKeyEntry = { code: string; displayName: string; studentKey: string; A: Version; B: Version };

/** A fresh random salt, for a run that names none (written into the answer key so it can be reproduced). */
export const newSalt = (): string => randomBytes(12).toString("hex");

/** The A/B labels for one student: sha256(salt, key), low bit of the first byte. Same inputs, same labels. */
export function assignAB(salt: string, studentKey: string): { A: Version; B: Version } {
  const bit = createHash("sha256").update(`${salt}\u0000${studentKey}`).digest()[0]! & 1;
  return bit === 0 ? { A: "v1", B: "v2" } : { A: "v2", B: "v1" };
}

/** "Maya Rodriguez" -> "Maya R."; one word stays as is; nothing -> the fallback. Never more than first + initial. */
export function displayName(fullName: string | null | undefined, fallback: string): string {
  const words = String(fullName ?? "")
    .normalize("NFC")
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{M}'-]/gu, ""))
    .filter(Boolean);
  if (!words.length) return fallback;
  const first = words[0]!.slice(0, 30);
  const last = words.length > 1 ? words[words.length - 1]! : "";
  return last ? `${first} ${[...last][0]!.toUpperCase()}.` : first;
}

/** Only name and band, re-typed, so nothing else an object carries reaches a file. */
const clean = (xs: readonly ShownSchool[]): ShownSchool[] =>
  xs.map((s) => ({ name: String(s.name), fit: BANDS.includes(s.fit) ? s.fit : "reach" }));

/** The sheet and the answer key. Codes follow the input order (S01, S02, ...). */
export function blind(students: readonly StudentLists[], salt: string): { sheet: SheetStudent[]; key: AnswerKeyEntry[] } {
  if (!salt) throw new Error("blind: a salt is required");
  const width = Math.max(2, String(students.length).length);
  const sheet: SheetStudent[] = [];
  const key: AnswerKeyEntry[] = [];
  students.forEach((s, i) => {
    const code = `S${String(i + 1).padStart(width, "0")}`;
    const ab = assignAB(salt, s.studentKey);
    const lists = { v1: clean(s.v1), v2: clean(s.v2) };
    sheet.push({ code, displayName: s.displayName, A: lists[ab.A], B: lists[ab.B] });
    key.push({ code, displayName: s.displayName, studentKey: s.studentKey, A: ab.A, B: ab.B });
  });
  return { sheet, key };
}

/** One row per band position: A's and B's i-th school of that band side by side. */
export function alignedRows(st: SheetStudent): { band: Band; n: number; a: string; b: string }[] {
  const rows: { band: Band; n: number; a: string; b: string }[] = [];
  for (const band of BANDS) {
    const a = st.A.filter((s) => s.fit === band);
    const b = st.B.filter((s) => s.fit === band);
    for (let i = 0; i < Math.max(a.length, b.length); i++) rows.push({ band, n: i + 1, a: a[i]?.name ?? "", b: b[i]?.name ?? "" });
  }
  return rows;
}

export const SHEET_COLUMNS = ["Student code", "Student", "Band", "#", "List A", "List B", "Which is better (A / B / Same)", "Why"] as const;

/** The counselor's CSV (formula-safe, lib/csv.ts). The last two columns are blank: fill them on a student's first row. */
export function sheetCsv(sheet: readonly SheetStudent[]): string {
  const rows: Record<string, unknown>[] = [];
  for (const st of sheet) {
    for (const r of alignedRows(st)) {
      rows.push({ "Student code": st.code, Student: st.displayName, Band: BAND_LABEL[r.band], "#": r.n, "List A": r.a, "List B": r.b, "Which is better (A / B / Same)": "", Why: "" });
    }
    if (!st.A.length && !st.B.length) rows.push({ "Student code": st.code, Student: st.displayName, Band: "", "#": "", "List A": "(no schools)", "List B": "(no schools)" });
  }
  return toCsv(rows, SHEET_COLUMNS);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The counselor's printable HTML: one block per student, the two lists side by side, blank answer lines. No scripts. */
export function sheetHtml(sheet: readonly SheetStudent[], title = "College list comparison"): string {
  const blocks = sheet.map((st) => {
    const rows = alignedRows(st)
      .map((r) => `<tr><td class="band">${r.n === 1 ? esc(BAND_LABEL[r.band]) : ""}</td><td>${esc(r.a)}</td><td>${esc(r.b)}</td></tr>`)
      .join("\n");
    return `<section>
<h2>${esc(st.code)} &middot; ${esc(st.displayName)}</h2>
<table>
<thead><tr><th>Band</th><th>List A</th><th>List B</th></tr></thead>
<tbody>
${rows || `<tr><td></td><td>(no schools)</td><td>(no schools)</td></tr>`}
</tbody>
</table>
<p class="ask">Which list is better for this student? &nbsp; &#9744; List A &nbsp; &#9744; List B &nbsp; &#9744; About the same</p>
<p class="ask">Why?</p>
<div class="lines"></div>
</section>`;
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(title)}</title>
<style>
body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem; color: #1a1a1a; }
h1 { font-size: 1.4rem; }
.intro { max-width: 46rem; color: #444; }
section { break-inside: avoid; margin: 2rem 0; padding-top: 1rem; border-top: 1px solid #ccc; }
h2 { font-size: 1.1rem; margin: 0 0 .5rem; }
table { border-collapse: collapse; width: 100%; max-width: 46rem; }
th, td { text-align: left; padding: .3rem .6rem; border-bottom: 1px solid #eee; vertical-align: top; }
th { background: #f4f4f4; }
td.band { font-weight: 600; width: 6rem; }
.ask { margin: .8rem 0 .2rem; }
.lines { height: 4.5rem; max-width: 46rem; background: repeating-linear-gradient(transparent, transparent 1.45rem, #bbb 1.45rem, #bbb 1.5rem); }
</style>
</head>
<body>
<h1>${esc(title)}</h1>
<p class="intro">Each student below has two college lists, List A and List B, built from the same information. Which list is which changes from student to student. For each student, tick the list you would rather start from and say why in a sentence or two (missing schools, wrong bands, poor fit, too many reaches...).</p>
${blocks.join("\n")}
</body>
</html>
`;
}

export type RunInfo = {
  salt: string;
  source: "offline-personas" | "database";
  /** The database host for a database run. */
  host?: string;
  sizes: "matched" | "as-shown";
  v1Mode: "plain" | "match";
  createdAt: string;
};

/** The answer key, JSON: the run's salt and settings, then A/B -> v1/v2 per student. */
export function answerKeyJson(key: readonly AnswerKeyEntry[], info: RunInfo): string {
  return JSON.stringify({ note: "ANSWER KEY. Do not share with the counselor until they have filled in the sheet.", ...info, students: key }, null, 2) + "\n";
}

/** The answer key, CSV, for pasting next to the counselor's answers. */
export function answerKeyCsv(key: readonly AnswerKeyEntry[]): string {
  return toCsv(
    key.map((k) => ({ "Student code": k.code, Student: k.displayName, "List A is": k.A, "List B is": k.B, "Student key": k.studentKey })),
    ["Student code", "Student", "List A is", "List B is", "Student key"]
  );
}

/**
 * Which schools each version shows. "as-shown": exactly what the route shows (v1 4 a band, v2 the 4/5/4 quotas).
 * "matched" (the default): in each band both lists show min(v1's count, v2's count) schools, each its own first ones in
 * that band (what a smaller page would show), so neither the band counts nor the list length give away which is which.
 */
export function pickShown<T extends { fit: Band }>(v1All: readonly T[], v2Shown: readonly T[], sizes: RunInfo["sizes"], v1PerTier = 4): { v1: T[]; v2: T[] } {
  const v1: T[] = [];
  const v2: T[] = [];
  for (const f of BANDS) {
    const v2Band = v2Shown.filter((p) => p.fit === f);
    const v1Band = v1All.filter((p) => p.fit === f);
    if (sizes === "matched") {
      const n = Math.min(v1Band.length, v2Band.length);
      v1.push(...v1Band.slice(0, n));
      v2.push(...v2Band.slice(0, n));
    } else {
      v1.push(...v1Band.slice(0, v1PerTier));
      v2.push(...v2Band);
    }
  }
  return { v1, v2 };
}
