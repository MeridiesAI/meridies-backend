/**
 * List builder v2: official attribute values that were not loaded anywhere yet, written to `college_feature_values`
 * (one row per college, attribute and source; lib/featurePrecedence.ts picks the winner on read). Pure parts plus the
 * one writer; the scripts are scripts/ingest/official-features.ts (load) and scripts/ingest/airports-refresh.ts (the
 * committed airport list).
 *
 * What was already loaded before this (spec's 17-parameter table, checked 2026-12-28) and is NOT loaded again here:
 * 4-year graduation rate (`college_stats.grad_rate_on_time`), retention (`retention_rate`), student-faculty ratio
 * (`student_faculty_ratio`), undergraduate enrollment (`undergrad_enrollment`), setting (`locale`, the IPEDS 11-43
 * code) and the campus coordinates (`latitude`, `longitude`) all come from the College Scorecard ingest
 * (lib/ingest/scorecard.ts), which republishes IPEDS. The v2 scorer reads them from `college_stats` already.
 *
 * What this adds (keys in lib/listContract.ts OFFICIAL_ATTRIBUTES; none is a core feature, so neither v1 nor v2
 * scoring reads them until the form's scorer does, and nothing ever scores airport_access):
 *
 *   athletics_division  source `eada`. The Equity in Athletics (EADA) institution file's `classification_name`
 *                       (Department of Education, Office of Postsecondary Education). IPEDS itself only says whether a
 *                       school is an NCAA member, not its division.
 *   campus_safety       source `clery`. Campus Safety and Security (Clery Act) on-campus criminal offenses, all 11
 *                       offense columns, summed over every campus of the institution, averaged over the years the
 *                       file reports, per 1,000 students (the file's `Total` enrollment). value = 1 - percentile rank
 *                       across the catalog schools in the file, so 1 = fewest reported. Reported crimes, so a school
 *                       that reports well can look less safe: LOW confidence (spec, "Known limits").
 *   airport_access      source `computed`. Great-circle miles from the college's Scorecard coordinates to the
 *                       nearest US airport with scheduled passenger service (large or medium, with an IATA code) in
 *                       scripts/ingest/data/us-commercial-airports.csv (OurAirports, public domain). value = 1 at the
 *                       airport, 0.5 at 60 miles, 0 at AIRPORT_FAR_MILES (120) or more.
 *
 * Every row keeps the number before scaling in `raw`, so scaling can change by recomputing, never re-downloading.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { percentileRank } from "../listV2Score.js";

// ---- Where the files are (public, no key) ----

/** Clery Act data files. `fileName` like Crime2025EXCEL.zip; list: CLERY_FILE_LIST_URL. */
export const CLERY_FILE_URL = "https://ope.ed.gov/campussafety/api/dataFiles/file?fileName=";
export const CLERY_FILE_LIST_URL = "https://ope.ed.gov/campussafety/api/dataFiles/fileList";
/** EADA data files. `fileName` like EADA_2024-2025.zip; list: EADA_FILE_LIST_URL. */
export const EADA_FILE_URL = "https://ope.ed.gov/athletics/api/dataFiles/file?fileName=";
export const EADA_FILE_LIST_URL = "https://ope.ed.gov/athletics/api/dataFiles/fileList";
/** OurAirports, public domain, refreshed nightly. Only scripts/ingest/airports-refresh.ts downloads it. */
export const OURAIRPORTS_URL = "https://davidmegginson.github.io/ourairports-data/airports.csv";

export type Row = Record<string, string>;

export type FeatureValueRow = {
  college_id: string;
  feature_key: string;
  source_type: "clery" | "eada" | "computed";
  source_year: number;
  value: number;
  raw: number;
  quote: string | null;
  source_url: string;
  extracted_at: string;
};

const round = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places;
const numOrNull = (v: string | undefined): number | null => {
  const t = (v ?? "").trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/** A header-keyed CSV (BOM, quotes, CRLF), header names kept as written. Small and linear. */
export function parseCsv(text: string): Row[] {
  const src = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    if (row.some((f) => f !== "")) rows.push(row);
  }
  const [head, ...body] = rows;
  if (!head) return [];
  const names = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(names.map((h, i) => [h, (r[i] ?? "").trim()])));
}

/** Cells of a sheet (header row first) as header-keyed rows. */
export function rowsFromSheet(cells: readonly (readonly unknown[])[]): Row[] {
  const [head, ...body] = cells;
  if (!head) return [];
  const names = head.map((h) => String(h ?? "").trim());
  return body.map((r) => Object.fromEntries(names.map((h, i) => [h, r[i] == null ? "" : String(r[i]).trim()])));
}

// ---- Clery: campus_safety ----

/** The 11 Clery criminal-offense columns, as prefixes before the two-digit year (e.g. MURD24). */
export const CLERY_OFFENSES = ["MURD", "NEG_M", "RAPE", "FONDL", "INCES", "STATR", "ROBBE", "AGG_A", "BURGLA", "VEHIC", "ARSON"] as const;

export type CleryRate = {
  unitid: number;
  /** Mean reported on-campus offenses per year per 1,000 students. */
  ratePer1000: number;
  enrollment: number;
  /** Four-digit calendar years that had data for this institution. */
  years: number[];
};

export type CleryResult = { rates: CleryRate[]; newestYear: number | null; noEnrollment: number; noYears: number };

/** Two-digit years the file has offense columns for (from MURDyy), ascending. */
export function cleryYears(header: readonly string[]): string[] {
  return [...new Set(header.map((h) => /^MURD(\d{2})$/i.exec(h.trim())?.[1]).filter((y): y is string => !!y))].sort();
}

const col = (row: Row, name: string): string | undefined => {
  if (name in row) return row[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(row)) if (k.toLowerCase() === lower) return row[k];
  return undefined;
};

/**
 * One rate per institution from an on-campus crime file (Oncampuscrime<yy><yy><yy>.xls saved as CSV). UNITID_P is the
 * IPEDS unitid followed by a 3-digit campus number; every campus row repeats the institution's `Total` enrollment, so
 * offenses are summed across campuses and divided by that total. A campus-year counts when FILTERyy is 1 (or, without
 * that column, when any offense cell for the year is filled). Institutions with no enrollment or no year are skipped.
 */
export function cleryRates(rows: readonly Row[]): CleryResult {
  const years = rows.length ? cleryYears(Object.keys(rows[0]!)) : [];
  type Acc = { enrollment: number; perYear: Map<string, number> };
  const acc = new Map<number, Acc>();
  for (const r of rows) {
    const plus = numOrNull(col(r, "UNITID_P"));
    if (plus == null || !Number.isInteger(plus) || plus < 1000) continue;
    const unitid = Math.floor(plus / 1000);
    const a = acc.get(unitid) ?? { enrollment: 0, perYear: new Map<string, number>() };
    a.enrollment = Math.max(a.enrollment, numOrNull(col(r, "Total")) ?? 0);
    for (const y of years) {
      const cells = CLERY_OFFENSES.map((o) => numOrNull(col(r, `${o}${y}`)));
      const filter = col(r, `FILTER${y}`);
      const reported = filter !== undefined && filter !== "" ? Number(filter) === 1 : cells.some((c) => c != null);
      if (!reported) continue;
      const sum = cells.reduce<number>((s, c) => s + (c != null && c > 0 ? c : 0), 0);
      a.perYear.set(y, (a.perYear.get(y) ?? 0) + sum);
    }
    acc.set(unitid, a);
  }
  const rates: CleryRate[] = [];
  let noEnrollment = 0;
  let noYears = 0;
  for (const [unitid, a] of acc) {
    if (!(a.enrollment > 0)) {
      noEnrollment++;
      continue;
    }
    if (a.perYear.size === 0) {
      noYears++;
      continue;
    }
    const mean = [...a.perYear.values()].reduce((s, v) => s + v, 0) / a.perYear.size;
    rates.push({
      unitid,
      ratePer1000: round((mean / a.enrollment) * 1000, 4),
      enrollment: a.enrollment,
      years: [...a.perYear.keys()].map((y) => 2000 + Number(y)).sort(),
    });
  }
  const newestYear = years.length ? 2000 + Number(years[years.length - 1]) : null;
  return { rates, newestYear, noEnrollment, noYears };
}

/** campus_safety rows for the catalog schools in the file: 1 - percentile of the rate among them (1 = fewest). */
export function cleryFeatureRows(result: CleryResult, byUnitid: ReadonlyMap<number, string>, sourceUrl: string, now: string): FeatureValueRow[] {
  if (result.newestYear == null) return [];
  const matched = result.rates.filter((r) => byUnitid.has(r.unitid));
  const pct = percentileRank(new Map(matched.map((r) => [String(r.unitid), r.ratePer1000])));
  return matched.map((r) => ({
    college_id: byUnitid.get(r.unitid)!,
    feature_key: "campus_safety",
    source_type: "clery",
    source_year: result.newestYear!,
    value: round(1 - (pct.get(String(r.unitid)) ?? 0.5), 4),
    raw: r.ratePer1000,
    quote: `Reported on-campus criminal offenses, ${r.years.join(", ")}: ${r.ratePer1000} a year per 1,000 students (enrollment ${r.enrollment})`,
    source_url: sourceUrl,
    extracted_at: now,
  }));
}

// ---- EADA: athletics_division ----

/**
 * The level a classification name stands for: `raw` an ordinal (1 NCAA Division I-FBS, 2 I-FCS, 3 I without football,
 * 4 Division II, 5 Division III, 6 any other association: NAIA, NJCAA, NCCAA, CCCAA, NWAC, USCAA, independent, other)
 * and `value` how big-time the sport is (1, 0.85, 0.75, 0.5, 0.3, 0.2). Null for a blank name.
 */
export function athleticsLevel(name: string | null | undefined): { raw: number; value: number } | null {
  const n = (name ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  if (!n) return null;
  if (n.startsWith("NCAA DIVISION I-FBS")) return { raw: 1, value: 1 };
  if (n.startsWith("NCAA DIVISION I-FCS")) return { raw: 2, value: 0.85 };
  if (/^NCAA DIVISION I( |$)/.test(n)) return { raw: 3, value: 0.75 };
  if (/^NCAA DIVISION II( |$)/.test(n)) return { raw: 4, value: 0.5 };
  if (/^NCAA DIVISION III( |$)/.test(n)) return { raw: 5, value: 0.3 };
  return { raw: 6, value: 0.2 };
}

/** The EADA year from a file name like EADA_2024-2025.zip: the academic year's end (2025). */
export function eadaYearFromName(name: string): number | null {
  const m = /(\d{4})\s*-\s*(\d{4})/.exec(name);
  return m ? Number(m[2]) : null;
}

/**
 * athletics_division rows from the EADA institution-level file (instLevel.xlsx; `unitid`, `classification_name`).
 * One row per college: the first file row wins and later rows for the same college are counted in `repeated`
 * (one upsert batch can't hold the same key twice).
 */
export function eadaFeatureRows(rows: readonly Row[], byUnitid: ReadonlyMap<number, string>, year: number, sourceUrl: string, now: string): { rows: FeatureValueRow[]; unmatched: number; unclassified: number; repeated: number } {
  const out: FeatureValueRow[] = [];
  const seen = new Set<string>();
  let unmatched = 0;
  let unclassified = 0;
  let repeated = 0;
  for (const r of rows) {
    const unitid = numOrNull(col(r, "unitid"));
    if (unitid == null || !Number.isInteger(unitid)) continue;
    const name = col(r, "classification_name") ?? "";
    const level = athleticsLevel(name);
    if (!level) {
      unclassified++;
      continue;
    }
    const collegeId = byUnitid.get(unitid);
    if (!collegeId) {
      unmatched++;
      continue;
    }
    if (seen.has(collegeId)) {
      repeated++;
      continue;
    }
    seen.add(collegeId);
    out.push({
      college_id: collegeId,
      feature_key: "athletics_division",
      source_type: "eada",
      source_year: year,
      value: level.value,
      raw: level.raw,
      quote: name.trim().slice(0, 200),
      source_url: sourceUrl,
      extracted_at: now,
    });
  }
  return { rows: out, unmatched, unclassified, repeated };
}

// ---- Airports: airport_access ----

export type Airport = { iata: string; name: string; latitude: number; longitude: number };

/** US states and territories whose airports count. */
const AIRPORT_COUNTRIES = new Set(["US", "PR", "GU", "VI", "AS", "MP"]);

/** The committed list's columns, in order. */
export const AIRPORT_FILE_COLUMNS = ["iata", "name", "municipality", "region", "type", "latitude", "longitude"] as const;

/**
 * From OurAirports' airports.csv: US (and territory) large or medium airports with scheduled passenger service and an
 * IATA code, as the committed file's rows (sorted by IATA, so a refresh diff shows only real changes).
 */
export function commercialAirports(rows: readonly Row[]): Record<(typeof AIRPORT_FILE_COLUMNS)[number], string>[] {
  return rows
    .filter((r) => AIRPORT_COUNTRIES.has(r.iso_country ?? "") && r.scheduled_service === "yes" && /^[A-Z0-9]{3}$/.test(r.iata_code ?? "") && (r.type === "large_airport" || r.type === "medium_airport"))
    .filter((r) => numOrNull(r.latitude_deg) != null && numOrNull(r.longitude_deg) != null)
    .map((r) => ({
      iata: r.iata_code!,
      name: r.name ?? "",
      municipality: r.municipality ?? "",
      region: r.iso_region ?? "",
      type: r.type!,
      latitude: String(round(Number(r.latitude_deg), 5)),
      longitude: String(round(Number(r.longitude_deg), 5)),
    }))
    .sort((a, b) => a.iata.localeCompare(b.iata));
}

/** The committed file's text: header, then one line per airport, a field quoted only when it needs it. LF endings. */
export function airportFileText(airports: readonly Record<(typeof AIRPORT_FILE_COLUMNS)[number], string>[]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [AIRPORT_FILE_COLUMNS.join(","), ...airports.map((a) => AIRPORT_FILE_COLUMNS.map((c) => cell(a[c])).join(","))].join("\n") + "\n";
}

/** The committed list read back. */
export function readAirportFile(text: string): Airport[] {
  return parseCsv(text)
    .map((r) => ({ iata: r.iata ?? "", name: r.name ?? "", latitude: Number(r.latitude), longitude: Number(r.longitude) }))
    .filter((a) => a.iata && Number.isFinite(a.latitude) && Number.isFinite(a.longitude));
}

const EARTH_RADIUS_MILES = 3958.8;

/** Great-circle distance in miles. */
export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function nearestAirport(lat: number, lon: number, airports: readonly Airport[]): { airport: Airport; miles: number } | null {
  let best: { airport: Airport; miles: number } | null = null;
  for (const a of airports) {
    const miles = haversineMiles(lat, lon, a.latitude, a.longitude);
    if (!best || miles < best.miles) best = { airport: a, miles };
  }
  return best;
}

/**
 * The year the committed airport list was taken (its rows' `source_year`). scripts/ingest/airports-refresh.ts prints a
 * reminder: change this when the list is refreshed.
 */
export const AIRPORT_LIST_YEAR = 2026;

/** Miles at and past which airport access is 0. */
export const AIRPORT_FAR_MILES = 120;

export const airportValue = (miles: number): number => round(Math.min(1, Math.max(0, 1 - miles / AIRPORT_FAR_MILES)), 4);

export type CollegePoint = { collegeId: string; latitude: number | null; longitude: number | null };

/** airport_access rows for every college with coordinates. */
export function airportFeatureRows(colleges: readonly CollegePoint[], airports: readonly Airport[], year: number, sourceUrl: string, now: string): { rows: FeatureValueRow[]; noCoordinates: number } {
  const out: FeatureValueRow[] = [];
  let noCoordinates = 0;
  for (const c of colleges) {
    if (c.latitude == null || c.longitude == null || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) {
      noCoordinates++;
      continue;
    }
    const near = nearestAirport(c.latitude, c.longitude, airports);
    if (!near) continue;
    const miles = round(near.miles, 1);
    out.push({
      college_id: c.collegeId,
      feature_key: "airport_access",
      source_type: "computed",
      source_year: year,
      value: airportValue(miles),
      raw: miles,
      quote: `${miles} miles to ${near.airport.name} (${near.airport.iata}), straight line`,
      source_url: sourceUrl,
      extracted_at: now,
    });
  }
  return { rows: out, noCoordinates };
}

// ---- Reading and writing (service role) ----

type Db = Pick<SupabaseClient, "from">;

/** Every row of a table, 1,000 at a time. */
export async function readAll<T>(db: Db, table: string, cols: string, orderBy: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).order(orderBy).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message ?? error.code}`);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/** The catalog's unitid -> college id. */
export async function catalogByUnitid(db: Db): Promise<Map<number, string>> {
  const rows = await readAll<{ id: string; unitid: number | null }>(db, "colleges", "id, unitid", "id");
  return new Map(rows.filter((c) => c.unitid != null).map((c) => [Number(c.unitid), c.id]));
}

/** Keeps the first row for each (college, attribute, source); Postgres rejects an upsert that names one key twice. */
export function uniqueFeatureValues(rows: readonly FeatureValueRow[]): FeatureValueRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${r.college_id}|${r.feature_key}|${r.source_type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Upsert on (college, attribute, source): a re-run replaces this source's row and touches no other source's.
 * Repeated keys are dropped first (first row wins), so a batch never holds the same key twice.
 */
export async function writeFeatureValues(db: Db, input: readonly FeatureValueRow[], chunk = 500): Promise<number> {
  const rows = uniqueFeatureValues(input);
  let written = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const { error } = await db.from("college_feature_values").upsert(part, { onConflict: "college_id,feature_key,source_type" });
    if (error) throw new Error(`college_feature_values: ${error.message ?? error.code}`);
    written += part.length;
  }
  return written;
}
