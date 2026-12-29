/**
 * The hand-collected CDS links (scripts/ingest/data/cds-links.csv), keyed by IPEDS unitid, never by name.
 *
 *   unitid       IPEDS id (required)
 *   name         for people reading the file only; never used to match
 *   cds_year     e.g. 2024-2025, the edition the link points at (blank when no link yet)
 *   url          the CDS file itself (PDF or XLSX), https, on the college's own site; blank = not found yet
 *   source_page  the college's page that lists its CDS editions (where the link was found)
 *   checked_on   YYYY-MM-DD, the day someone saw the link there
 *   notes        free text
 *
 * Pure.
 */

import { parse } from "csv-parse/sync";
import { cdsYearToFall } from "./cdsFields.js";

export type CdsLink = { unitid: number; name: string; cdsYear: string; url: string; sourcePage: string; checkedOn: string; notes: string };

export function parseCdsLinks(text: string): { links: CdsLink[]; errors: string[] } {
  const errors: string[] = [];
  const links: CdsLink[] = [];
  const records = parse(text, { columns: true, bom: true, skip_empty_lines: true, trim: true }) as Record<string, string>[];
  const seen = new Set<number>();
  records.forEach((r, i) => {
    const line = i + 2;
    const unitid = Number(r.unitid);
    if (!Number.isInteger(unitid) || unitid <= 0) return void errors.push(`line ${line}: unitid must be a positive whole number`);
    if (seen.has(unitid)) return void errors.push(`line ${line}: unitid ${unitid} appears twice`);
    seen.add(unitid);
    const url = r.url ?? "";
    const cdsYear = r.cds_year ?? "";
    if (url) {
      if (!/^https:\/\/[^\s]+$/.test(url)) return void errors.push(`line ${line}: url must be https`);
      if (cdsYearToFall(cdsYear) == null) return void errors.push(`line ${line}: a link needs cds_year like 2024-2025`);
    }
    if (r.checked_on && !/^\d{4}-\d{2}-\d{2}$/.test(r.checked_on)) return void errors.push(`line ${line}: checked_on must be YYYY-MM-DD`);
    links.push({ unitid, name: r.name ?? "", cdsYear, url, sourcePage: r.source_page ?? "", checkedOn: r.checked_on ?? "", notes: r.notes ?? "" });
  });
  return { links, errors };
}

/** What a downloaded CDS file is, from its first bytes. */
export function sniffCdsFile(bytes: Uint8Array): "pdf" | "xlsx" | "unknown" {
  if (bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-") return "pdf";
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return "xlsx";
  return "unknown";
}
