/**
 * The CDS review file: what the extractor found, for a person to check before anything is imported (spec: "Output goes
 * to a review file first; a person checks it"). One CSV row per (college, CDS year, field), keyed by IPEDS unitid.
 *
 *   status  pending   the extractor's value, not yet checked (the import refuses a file with any)
 *           ok        checked: import it (a reviewer may also type a value in and mark it ok; method becomes manual)
 *           drop      wrong or doubtful: never imported
 *           missing   the extractor found nothing; ignored unless the reviewer fills `value` and marks it ok
 *
 * Pure: no I/O. Written by scripts/ingest/cds-extract.ts, read by scripts/ingest/cds-import.ts.
 */

import { parse } from "csv-parse/sync";
import { CDS_FIELDS, CDS_FIELD_KEYS, cdsYearToFall, fieldProblem, isCdsFieldKey, type CdsFieldKey, type CdsSection } from "./cdsFields.js";
import type { Extracted } from "./cdsXlsx.js";

export const REVIEW_COLUMNS = ["unitid", "cds_year", "section", "field", "value", "status", "method", "quote", "source_url", "label"] as const;
export const REVIEW_STATUSES = ["pending", "ok", "drop", "missing"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export type Method = "xlsx" | "pdf-ai" | "manual";

export type ReviewRow = {
  unitid: number;
  cdsYear: string;
  section: CdsSection;
  field: CdsFieldKey;
  value: number | null;
  status: ReviewStatus;
  method: Method;
  quote: string;
  sourceUrl: string;
};

/** One college's extraction as review rows: every template field, found ones `pending`, the rest `missing`. */
export function reviewRows(unitid: number, cdsYear: string, sourceUrl: string, found: readonly Extracted[]): ReviewRow[] {
  const by = new Map(found.map((f) => [f.field, f]));
  return CDS_FIELD_KEYS.map((field) => {
    const f = by.get(field);
    return {
      unitid,
      cdsYear,
      section: CDS_FIELDS[field].section,
      field,
      value: f ? f.value : null,
      status: f ? "pending" : "missing",
      method: f ? f.method : "manual",
      quote: f?.quote ?? "",
      sourceUrl,
    };
  });
}

/** A CSV cell: quoted when needed; a leading = + - @ gets an apostrophe so a spreadsheet never runs it. */
function cell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toReviewCsv(rows: readonly ReviewRow[]): string {
  const lines = [REVIEW_COLUMNS.join(",")];
  for (const r of rows) {
    lines.push(
      [String(r.unitid), r.cdsYear, r.section, r.field, r.value == null ? "" : String(r.value), r.status, r.method, r.quote, r.sourceUrl, CDS_FIELDS[r.field].label]
        .map(cell)
        .join(",")
    );
  }
  return lines.join("\n") + "\n";
}

export type ReviewParse = { rows: ReviewRow[]; errors: string[] };

/** A reviewed file back into rows; every problem is listed with its line (a file with any error imports nothing). */
export function parseReviewCsv(text: string): ReviewParse {
  const errors: string[] = [];
  const rows: ReviewRow[] = [];
  let records: Record<string, string>[];
  try {
    records = parse(text, { columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true }) as Record<string, string>[];
  } catch (err) {
    return { rows, errors: [`not a readable CSV: ${err instanceof Error ? err.message : "unknown"}`] };
  }
  const seen = new Set<string>();
  records.forEach((rec, i) => {
    const line = i + 2;
    const fail = (why: string) => errors.push(`line ${line}: ${why}`);
    const unitid = Number(rec.unitid);
    if (!Number.isInteger(unitid) || unitid <= 0) return fail("unitid must be a positive whole number");
    const cdsYear = (rec.cds_year ?? "").trim();
    if (cdsYearToFall(cdsYear) == null) return fail(`cds_year "${cdsYear}" must look like 2024-2025`);
    const field = (rec.field ?? "").trim();
    if (!isCdsFieldKey(field)) return fail(`unknown field "${field}"`);
    const status = (rec.status ?? "").trim().toLowerCase() as ReviewStatus;
    if (!(REVIEW_STATUSES as readonly string[]).includes(status)) return fail(`status must be one of ${REVIEW_STATUSES.join(", ")}`);
    const rawValue = (rec.value ?? "").trim().replace(/^'/, "");
    const value = rawValue === "" ? null : Number(rawValue.replace(/[$,%]/g, ""));
    if (status === "ok") {
      if (value == null) return fail(`${field} is marked ok with no value`);
      const problem = fieldProblem(field, value);
      if (problem) return fail(`${field}: ${problem}`);
    }
    const sourceUrl = (rec.source_url ?? "").trim();
    if (status === "ok" && !/^https:\/\/[^\s]+$/.test(sourceUrl)) return fail("source_url must be an https:// link to the college's CDS");
    const key = `${unitid}|${cdsYear}|${field}`;
    if (seen.has(key)) return fail(`${field} appears twice for ${unitid} ${cdsYear}`);
    seen.add(key);
    const method = (rec.method ?? "").trim();
    rows.push({
      unitid,
      cdsYear,
      section: CDS_FIELDS[field].section,
      field,
      value,
      status,
      // A missing field the reviewer filled in is typed by hand, whatever the column says.
      method: method === "xlsx" || method === "pdf-ai" ? (rec.quote ? method : "manual") : "manual",
      quote: (rec.quote ?? "").replace(/^'/, "").slice(0, 500),
      sourceUrl,
    });
  });
  const pending = rows.filter((r) => r.status === "pending").length;
  if (pending) errors.push(`${pending} row(s) are still pending: mark each ok or drop before importing`);
  return { rows, errors };
}
