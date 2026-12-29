/**
 * IPEDS Completions (survey file C<year>_A): bachelor's degrees awarded per 6-digit CIP program, for list builder v2's
 * 6-digit major matching (spec "Majors"). Published once a year by NCES as a zipped CSV:
 *
 *   https://nces.ed.gov/ipeds/datacenter/data/C2024_A.zip   award year July 2023 - June 2024 (final), the newest on
 *                                                            2026-12-28 (C2025_A answered 404). NCES names a file by
 *                                                            the year the award year ENDS; data_year stores the same.
 *
 * Columns used: UNITID, CIPCODE ("11.0701"; "99" is the school's grand total, skipped), MAJORNUM (1 first major,
 * 2 second major), AWLEVEL (5 = bachelor's; every other level is skipped), CTOTALT (degrees, all students).
 * Loaded by scripts/ingest/ipeds-completions.ts into college_completions, only for schools already in the catalog (by
 * unitid), like ipeds.ts. Pure apart from `writeCompletions`, which takes its client.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { IPEDS_DATA_URL } from "./ipeds.js";

export const BACHELORS_AWLEVEL = "5";
export const completionsUrl = (year: string) => `${IPEDS_DATA_URL}/C${year}_A.zip`;
/** The entry inside the zip: c2024_a.csv, or the revised c2024_a_rv.csv. */
export const COMPLETIONS_ENTRY = /^c\d{4}_a(_rv)?\.csv$/i;

export type CompletionRow = { unitid: number; cip6: string; awards: number; secondMajorAwards: number | null };

/** "11.0701" -> "110701"; anything that isn't a 6-digit code (the "99" total, a 2- or 4-digit summary) -> null. */
export function cip6Of(code: string | undefined): string | null {
  const m = /^(\d{2})\.(\d{4})$/.exec((code ?? "").trim());
  return m ? `${m[1]}${m[2]}` : null;
}

const count = (v: string | undefined): number | null => {
  const t = (v ?? "").trim();
  if (!/^\d+$/.test(t)) return null;
  return Number(t);
};

/**
 * One school-program per (unitid, cip6) from the file's rows: first-major degrees as `awards`, second-major degrees as
 * `secondMajorAwards`. A program reported only as a second major still gets a row (awards 0): the school offers it.
 */
export function mapCompletions(rows: readonly Record<string, string>[]): CompletionRow[] {
  const out = new Map<string, CompletionRow>();
  for (const r of rows) {
    if ((r.AWLEVEL ?? "").trim() !== BACHELORS_AWLEVEL) continue;
    const unitid = Number(r.UNITID);
    if (!Number.isInteger(unitid) || unitid <= 0) continue;
    const cip6 = cip6Of(r.CIPCODE);
    if (!cip6) continue;
    const n = count(r.CTOTALT);
    if (n === null) continue;
    const major = (r.MAJORNUM ?? "").trim();
    if (major !== "1" && major !== "2") continue;
    const key = `${unitid}:${cip6}`;
    const row = out.get(key) ?? { unitid, cip6, awards: 0, secondMajorAwards: null };
    if (major === "1") row.awards += n;
    else row.secondMajorAwards = (row.secondMajorAwards ?? 0) + n;
    out.set(key, row);
  }
  return [...out.values()];
}

type Db = Pick<SupabaseClient, "from">;

export type CompletionsPlan = {
  /** Rows to upsert, keyed to college ids. */
  rows: Record<string, unknown>[];
  matchedSchools: number;
  unmatchedSchools: number;
};

/** Map unitids to the catalog's college ids (only schools already in the catalog are written). */
export async function planCompletions(db: Db, rows: readonly CompletionRow[], year: string, verifiedAt: string): Promise<CompletionsPlan> {
  const unitids = [...new Set(rows.map((r) => r.unitid))];
  const byUnitid = new Map<number, string>();
  for (let i = 0; i < unitids.length; i += 200) {
    const part = unitids.slice(i, i + 200);
    const { data, error } = await db.from("colleges").select("id, unitid").in("unitid", part);
    if (error) throw new Error(`read colleges: ${(error as { code?: string }).code ?? "unknown"}`);
    for (const c of (data ?? []) as { id: string; unitid: number | null }[]) if (c.unitid != null) byUnitid.set(Number(c.unitid), String(c.id));
  }
  const source = completionsUrl(year);
  const out = rows
    .filter((r) => byUnitid.has(r.unitid))
    .map((r) => ({
      college_id: byUnitid.get(r.unitid)!,
      cip6: r.cip6,
      data_year: Number(year),
      awards: r.awards,
      second_major_awards: r.secondMajorAwards,
      source_url: source,
      source_verified_at: verifiedAt,
    }));
  const matched = unitids.filter((u) => byUnitid.has(u)).length;
  return { rows: out, matchedSchools: matched, unmatchedSchools: unitids.length - matched };
}

/** Upsert on (college_id, cip6, data_year): a second run of the same file rewrites the same rows (idempotent). */
export async function writeCompletions(db: Db, rows: readonly Record<string, unknown>[], chunk = 1000): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const { error } = await db.from("college_completions").upsert(part, { onConflict: "college_id,cip6,data_year" });
    if (error) throw new Error(`upsert college_completions: ${(error as { code?: string }).code ?? "unknown"}`);
    written += part.length;
  }
  return written;
}
