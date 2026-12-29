/**
 * List builder v2: load the official attributes `college_stats` doesn't hold into college_feature_values (rules and
 * sources in src/lib/ingest/officialFeatures.ts; keys in src/lib/listContract.ts OFFICIAL_ATTRIBUTES).
 *
 *   npx tsx --env-file=<env> scripts/ingest/official-features.ts eada [--source-file EADA_2024-2025.zip] [--file <instLevel.xlsx|.csv|.zip>] [--dry-run]
 *   npx tsx --env-file=<env> scripts/ingest/official-features.ts clery <Oncampuscrime222324.csv> --source-file Crime2025EXCEL.zip [--dry-run]
 *   npx tsx --env-file=<env> scripts/ingest/official-features.ts airports [--dry-run]
 *
 * eada      Equity in Athletics. Without --file it downloads <EADA_FILE_URL><source-file> (default EADA_2024-2025.zip;
 *           the list of files is https://ope.ed.gov/athletics/api/dataFiles/fileList) and reads instLevel.xlsx in it.
 * clery     Campus Safety and Security. Download https://ope.ed.gov/campussafety/api/dataFiles/file?fileName=Crime2025EXCEL.zip
 *           (list: https://ope.ed.gov/campussafety/api/dataFiles/fileList), unzip, open Oncampuscrime222324.xls (the
 *           old Excel format, which this script can't read) and save it as CSV (Excel: File > Save As > CSV UTF-8; or
 *           `soffice --headless --convert-to csv Oncampuscrime222324.xls`). --source-file names the zip, for the
 *           stored source URL.
 * airports  Nearest commercial airport for every college with coordinates in college_stats, from the committed
 *           scripts/ingest/data/us-commercial-airports.csv (refresh it with scripts/ingest/airports-refresh.ts).
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY and migration 20261229300001 applied (eada and computed rows are
 * refused before it). Only catalog colleges (colleges.unitid) are written. Idempotent: a second run rewrites the same
 * rows, and only this source's row per college and attribute (official data from other sources is never touched).
 * --dry-run reads the catalog and prints what it would write, writing nothing.
 */

import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readXlsxFile from "read-excel-file/node";
import { readZipEntry } from "../../src/lib/ingest/ipeds.js";
import {
  AIRPORT_LIST_YEAR,
  OURAIRPORTS_URL,
  CLERY_FILE_URL,
  EADA_FILE_URL,
  airportFeatureRows,
  catalogByUnitid,
  cleryFeatureRows,
  cleryRates,
  eadaFeatureRows,
  eadaYearFromName,
  parseCsv,
  readAirportFile,
  readAll,
  rowsFromSheet,
  uniqueFeatureValues,
  writeFeatureValues,
  type FeatureValueRow,
  type Row,
} from "../../src/lib/ingest/officialFeatures.js";
import { serviceClient } from "../../src/lib/supabase.js";

const args = process.argv.slice(2);
const usage =
  "Usage: official-features.ts eada [--source-file EADA_2024-2025.zip] [--file <path>] [--dry-run]\n" +
  "       official-features.ts clery <Oncampuscrime.csv> --source-file Crime2025EXCEL.zip [--dry-run]\n" +
  "       official-features.ts airports [--dry-run]";
function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const known = new Set(["--source-file", "--file", "--dry-run"]);
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a.startsWith("--")) {
    if (!known.has(a)) fail(`Unknown argument: ${a}\n${usage}`);
    if (a !== "--dry-run") i++;
  } else positional.push(a);
}
const [mode, file] = positional;
const dry = args.includes("--dry-run");
if (mode !== "eada" && mode !== "clery" && mode !== "airports") fail(usage);

const db = serviceClient();
if (!db) fail("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
const now = new Date().toISOString();

async function sheetRows(buf: Buffer): Promise<Row[]> {
  const sheets = (await readXlsxFile(buf)) as unknown as { sheet: string; data: unknown[][] }[];
  const sheet = sheets.find((s) => /instlevel/i.test(String(s.sheet))) ?? sheets[0];
  return sheet ? rowsFromSheet(sheet.data) : [];
}

let rows: FeatureValueRow[] = [];
const notes: string[] = [];

if (mode === "eada") {
  const sourceFile = value("source-file") ?? "EADA_2024-2025.zip";
  const year = eadaYearFromName(sourceFile);
  if (!year) fail(`--source-file ${sourceFile} has no academic year in its name (like EADA_2024-2025.zip).`);
  const sourceUrl = `${EADA_FILE_URL}${encodeURIComponent(sourceFile)}`;
  const local = value("file");
  let fileRows: Row[];
  if (local && /\.csv$/i.test(local)) fileRows = parseCsv(readFileSync(local, "utf8"));
  else if (local && /\.xlsx$/i.test(local)) fileRows = await sheetRows(readFileSync(local));
  else {
    let zip: Buffer;
    if (local) zip = readFileSync(local);
    else {
      const res = await fetch(sourceUrl, { signal: AbortSignal.timeout(180_000) });
      if (!res.ok) fail(`The EADA site answered ${res.status} for ${sourceUrl}. Check the name in https://ope.ed.gov/athletics/api/dataFiles/fileList.`);
      zip = Buffer.from(await res.arrayBuffer());
    }
    const entry = readZipEntry(zip, (n) => /(^|\/)instlevel\.xlsx$/i.test(n));
    if (!entry) fail("The zip has no instLevel.xlsx.");
    fileRows = await sheetRows(entry);
  }
  if (!fileRows.length || !("classification_name" in fileRows[0]!) || !("unitid" in fileRows[0]!)) {
    fail(`The file has no unitid / classification_name columns. Columns: ${Object.keys(fileRows[0] ?? {}).slice(0, 20).join(", ")}`);
  }
  const byUnitid = await catalogByUnitid(db);
  const out = eadaFeatureRows(fileRows, byUnitid, year, sourceUrl, now);
  rows = out.rows;
  notes.push(`file rows ${fileRows.length}; not in the catalog ${out.unmatched}; no classification ${out.unclassified}; repeated college (first kept) ${out.repeated}; year ${year}`);
} else if (mode === "clery") {
  if (!file) fail(usage);
  const sourceFile = value("source-file");
  if (!sourceFile || !/^Crime\d{4}EXCEL\.zip$/i.test(sourceFile)) fail("--source-file must name the zip the CSV came from, like Crime2025EXCEL.zip.");
  const fileRows = parseCsv(readFileSync(file, "utf8"));
  if (!fileRows.length || !("UNITID_P" in fileRows[0]!)) fail(`${basename(file)} has no UNITID_P column: save the on-campus crime sheet (Oncampuscrime*.xls) as CSV.`);
  const result = cleryRates(fileRows);
  if (result.newestYear == null) fail("No MURDyy columns: this isn't a Clery criminal offenses file.");
  const byUnitid = await catalogByUnitid(db);
  rows = cleryFeatureRows(result, byUnitid, `${CLERY_FILE_URL}${encodeURIComponent(sourceFile)}`, now);
  notes.push(
    `campus rows ${fileRows.length}; institutions with a rate ${result.rates.length}; in the catalog ${rows.length}; no enrollment ${result.noEnrollment}; no reported year ${result.noYears}; newest year ${result.newestYear}`
  );
} else {
  const here = dirname(fileURLToPath(import.meta.url));
  const airports = readAirportFile(readFileSync(join(here, "data", "us-commercial-airports.csv"), "utf8"));
  if (airports.length < 100) fail(`Only ${airports.length} airports in the committed list; refresh it with scripts/ingest/airports-refresh.ts.`);
  const stats = await readAll<{ college_id: string; latitude: number | null; longitude: number | null }>(db, "college_stats", "college_id, latitude, longitude", "college_id");
  const out = airportFeatureRows(
    stats.map((s) => ({ collegeId: s.college_id, latitude: s.latitude == null ? null : Number(s.latitude), longitude: s.longitude == null ? null : Number(s.longitude) })),
    airports,
    AIRPORT_LIST_YEAR,
    OURAIRPORTS_URL,
    now
  );
  rows = out.rows;
  notes.push(`airports ${airports.length}; colleges ${stats.length}; without coordinates ${out.noCoordinates}; list year ${AIRPORT_LIST_YEAR}`);
}

rows = uniqueFeatureValues(rows);
const written = dry ? 0 : await writeFeatureValues(db, rows);
console.log(`${dry ? "DRY RUN. " : ""}${mode}: ${notes.join("; ")}`);
console.log(`${dry ? "would write" : "wrote"} ${dry ? rows.length : written} college_feature_values rows`);
for (const r of rows.slice(0, 5)) console.log(`  ${r.college_id} ${r.feature_key} value ${r.value} raw ${r.raw} :: ${r.quote ?? ""}`);
process.exit(0);
