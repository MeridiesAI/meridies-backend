/**
 * Reading a Common Data Set spreadsheet directly, without a model (spec: "Excel files read directly"). Most colleges
 * publish the CDS as the standard template filled in, so each field is found by its row label (lib/cds/cdsFields.ts
 * `xlsx` rules) and the numbers in that row. A field whose row isn't found, or whose row has too few numbers to tell
 * the columns apart, is left out: the review file lists it as missing and the reviewer fills it by hand.
 *
 * The workbook is checked by the import pipeline's zip guard first (lib/imports/zipGuard.ts): a college's file is
 * outside input like any upload.
 */

import { zipSync } from "fflate";
import readXlsxFile from "read-excel-file/universal";
import { inspectXlsx } from "../imports/zipGuard.js";
import { CDS_FIELDS, CDS_FIELD_KEYS, type CdsFieldKey, type XlsxRule } from "./cdsFields.js";

export type Extracted = { field: CdsFieldKey; value: number; quote: string; method: "xlsx" | "pdf-ai" };

export type SheetRows = { name: string; rows: unknown[][] };

const NUMERIC = /^\(?\$?\s*\d[\d,]*(\.\d+)?\s*%?\)?$/;

/** A cell's number (1,520 / $12,345 / 45% / 0.45), or null when the cell isn't a plain number. */
export function cellNumber(v: unknown): { n: number; percentSign: boolean } | null {
  if (typeof v === "number") return Number.isFinite(v) ? { n: v, percentSign: false } : null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || !NUMERIC.test(t) || t.startsWith("(")) return null;
  const n = Number(t.replace(/[$,%\s]/g, ""));
  return Number.isFinite(n) ? { n, percentSign: t.includes("%") } : null;
}

const cellString = (v: unknown): string => (v == null ? "" : v instanceof Date ? "" : String(v)).replace(/\s+/g, " ").trim();

type ParsedRow = { sheet: string; rowNumber: number; label: string; numbers: { n: number; percentSign: boolean }[] };

function parseRows(sheets: readonly SheetRows[]): ParsedRow[] {
  const out: ParsedRow[] = [];
  for (const s of sheets) {
    s.rows.forEach((row, i) => {
      const numbers: { n: number; percentSign: boolean }[] = [];
      const words: string[] = [];
      for (const c of row) {
        const num = cellNumber(c);
        if (num) numbers.push(num);
        else {
          const t = cellString(c);
          if (t) words.push(t);
        }
      }
      const label = words.join(" ");
      if (label) out.push({ sheet: s.name, rowNumber: i + 1, label, numbers });
    });
  }
  return out;
}

const matches = (rule: XlsxRule, label: string) => rule.match.every((re) => re.test(label)) && !(rule.not ?? []).some((re) => re.test(label));

/** Every template field found in these sheets' rows. Pure (the workbook reading is `readCdsWorkbook`). */
export function extractFromSheets(sheets: readonly SheetRows[]): Extracted[] {
  const rows = parseRows(sheets);
  const out: Extracted[] = [];
  for (const field of CDS_FIELD_KEYS) {
    const def = CDS_FIELDS[field] as { kind: string; xlsx?: XlsxRule };
    const rule = def.xlsx;
    if (!rule) continue;
    const row = rows.find((r) => matches(rule, r.label) && r.numbers.length >= (rule.minNumbers ?? 1));
    if (!row) continue;
    const cell = row.numbers.at(rule.index);
    if (!cell) continue;
    let value = cell.n;
    // A percent typed into a %-formatted cell is stored as a fraction (45% -> 0.45). 1 itself stays 1 (the reviewer
    // checks it): it could be 100% or 1%.
    if (def.kind === "pct" && !cell.percentSign && value > 0 && value < 1) value = Math.round(value * 10000) / 100;
    const quote = `${row.sheet} row ${row.rowNumber}: ${row.label.slice(0, 300)} | ${row.numbers.map((x) => x.n).join(" | ")}`.slice(0, 500);
    out.push({ field, value, quote, method: "xlsx" });
  }
  return out;
}

/** The sheets of a CDS workbook (bytes of an .xlsx), after the zip guard; throws with a short reason when unreadable. */
export async function readCdsWorkbook(bytes: Uint8Array): Promise<SheetRows[]> {
  const verdict = inspectXlsx(bytes);
  if (!verdict.ok) throw new Error(`The workbook was refused: ${verdict.reason}`);
  const vetted = zipSync(verdict.parts, { level: 0 });
  const workbook = await readXlsxFile(vetted.buffer.slice(vetted.byteOffset, vetted.byteOffset + vetted.byteLength) as ArrayBuffer);
  return workbook.map((s) => ({ name: String(s.sheet), rows: s.data as unknown[][] }));
}
