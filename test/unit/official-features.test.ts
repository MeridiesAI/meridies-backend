import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import readXlsxFile from "read-excel-file/node";
import { pickFeature, SOURCE_TYPES } from "../../src/lib/featurePrecedence.js";
import { readZipEntry } from "../../src/lib/ingest/ipeds.js";
import {
  AIRPORT_FAR_MILES,
  airportFeatureRows,
  airportFileText,
  airportValue,
  athleticsLevel,
  cleryFeatureRows,
  cleryRates,
  cleryYears,
  commercialAirports,
  eadaFeatureRows,
  eadaYearFromName,
  haversineMiles,
  parseCsv,
  readAirportFile,
  rowsFromSheet,
  writeFeatureValues,
  type FeatureValueRow,
} from "../../src/lib/ingest/officialFeatures.js";
import { CORE_FEATURE_KEYS, OFFICIAL_ATTRIBUTES } from "../../src/lib/listContract.js";

const fixture = (name: string) => new URL(`../fixtures/${name}`, import.meta.url);
const NOW = "2026-12-28T00:00:00.000Z";
// Synthetic unitids (the 900000 range is not an IPEDS id); 999999 is "not in the catalog".
const CATALOG = new Map([
  [900001, "c1"],
  [900002, "c2"],
  [900003, "c3"],
  [900004, "c4"],
]);

test("the new attributes are not core features, so v1 and the phase-2 v2 scorer never read them", () => {
  for (const k of Object.keys(OFFICIAL_ATTRIBUTES)) assert.equal((CORE_FEATURE_KEYS as readonly string[]).includes(k), false, k);
  assert.equal(OFFICIAL_ATTRIBUTES.campus_safety.confidence, "low");
});

test("eada and computed rank with the official sources, above a counselor note and a scrape", () => {
  assert.ok(SOURCE_TYPES.includes("eada") && SOURCE_TYPES.includes("computed"));
  const row = (sourceType: (typeof SOURCE_TYPES)[number], value: number) => ({ collegeId: "c", featureKey: "k", sourceType, sourceYear: 2025, value, extractedAt: NOW });
  assert.deepEqual(pickFeature([row("scraped", 0.9), row("eada", 0.3)], 0.6), { value: 0.3, sourceType: "eada" });
  assert.deepEqual(pickFeature([row("licensed", 0.9), row("computed", 0.4)], 0.6), { value: 0.4, sourceType: "computed" });
});

// ---- Clery ----

test("Clery: offenses summed across campuses, averaged over reported years, per 1,000 students", () => {
  const rows = parseCsv(readFileSync(fixture("clery-oncampus-sample.csv"), "utf8"));
  assert.deepEqual(cleryYears(Object.keys(rows[0]!)), ["22", "23", "24"]);
  const r = cleryRates(rows);
  assert.equal(r.newestYear, 2024);
  assert.equal(r.noEnrollment, 1);
  const by = new Map(r.rates.map((x) => [x.unitid, x]));
  // Two campus rows: (30 + 10 + 20) / 3 years = 20 a year, over the repeated 10,000 enrollment.
  assert.equal(by.get(900001)?.ratePer1000, 2);
  assert.deepEqual(by.get(900001)?.years, [2022, 2023, 2024]);
  // 2022 is FILTER22 = 0 (blank cells): not a zero year, left out of the mean.
  assert.equal(by.get(900002)?.ratePer1000, 1.5);
  assert.deepEqual(by.get(900002)?.years, [2023, 2024]);
  assert.equal(by.get(900004)?.ratePer1000, 0);
  assert.equal(by.has(900003), false);
});

test("Clery: campus_safety is 1 - percentile among catalog schools, the rate kept in raw, a source year and URL", () => {
  const r = cleryRates(parseCsv(readFileSync(fixture("clery-oncampus-sample.csv"), "utf8")));
  const out = cleryFeatureRows(r, CATALOG, "https://ope.ed.gov/campussafety/api/dataFiles/file?fileName=Crime2025EXCEL.zip", NOW);
  const by = new Map(out.map((x) => [x.college_id, x]));
  assert.equal(out.length, 3, "only catalog schools with a rate");
  assert.equal(by.get("c4")?.value, 1);
  assert.equal(by.get("c2")?.value, 0.5);
  assert.equal(by.get("c1")?.value, 0);
  assert.equal(by.get("c1")?.raw, 2);
  for (const x of out) {
    assert.equal(x.feature_key, "campus_safety");
    assert.equal(x.source_type, "clery");
    assert.equal(x.source_year, 2024);
    assert.ok(x.value >= 0 && x.value <= 1);
  }
});

test("Clery: a campus-year with no FILTER column counts only when a cell is filled", () => {
  const r = cleryRates([
    { UNITID_P: "900001001", Total: "1000", MURD24: "", BURGLA24: "" },
    { UNITID_P: "900002001", Total: "1000", MURD24: "0", BURGLA24: "3" },
  ]);
  assert.deepEqual(r.rates.map((x) => [x.unitid, x.ratePer1000]), [[900002, 3]]);
  assert.equal(r.noYears, 1);
});

// ---- EADA ----

test("EADA: each classification maps to its level", () => {
  assert.deepEqual(athleticsLevel("NCAA Division I-FBS"), { raw: 1, value: 1 });
  assert.deepEqual(athleticsLevel("NCAA Division I-FCS"), { raw: 2, value: 0.85 });
  assert.deepEqual(athleticsLevel("NCAA Division I without football"), { raw: 3, value: 0.75 });
  assert.deepEqual(athleticsLevel("NCAA Division II with football"), { raw: 4, value: 0.5 });
  assert.deepEqual(athleticsLevel("NCAA Division II without football"), { raw: 4, value: 0.5 });
  assert.deepEqual(athleticsLevel("NCAA Division III with football"), { raw: 5, value: 0.3 });
  for (const other of ["NAIA Division I", "NJCAA Division III", "NCCAA Division II", "CCCAA", "NWAC", "USCAA", "Independent", "Other"]) {
    assert.deepEqual(athleticsLevel(other), { raw: 6, value: 0.2 }, other);
  }
  assert.equal(athleticsLevel(""), null);
  assert.equal(eadaYearFromName("EADA_2024-2025.zip"), 2025);
  assert.equal(eadaYearFromName("instLevel.xlsx"), null);
});

test("EADA: the instLevel sheet inside the downloaded zip becomes athletics_division rows for catalog schools", async () => {
  const xlsx = readZipEntry(readFileSync(fixture("eada-sample.zip")), (n) => /(^|\/)instlevel\.xlsx$/i.test(n));
  assert.ok(xlsx);
  const sheets = (await readXlsxFile(xlsx)) as unknown as { sheet: string; data: unknown[][] }[];
  const rows = rowsFromSheet(sheets[0]!.data);
  const out = eadaFeatureRows(rows, CATALOG, 2025, "https://ope.ed.gov/athletics/api/dataFiles/file?fileName=EADA_2024-2025.zip", NOW);
  assert.equal(out.unmatched, 1);
  assert.equal(out.unclassified, 1);
  assert.deepEqual(
    out.rows.map((r) => [r.college_id, r.raw, r.value, r.quote]),
    [
      ["c1", 1, 1, "NCAA Division I-FBS"],
      ["c2", 5, 0.3, "NCAA Division III without football"],
      ["c3", 6, 0.2, "NAIA Division I"],
    ]
  );
  for (const r of out.rows) assert.equal(r.source_type, "eada");
  assert.equal(out.repeated, 0);
});

test("EADA: a repeated unitid keeps one row per college (the first) and is counted", () => {
  const rows = [
    { unitid: "900001", classification_name: "NCAA Division I-FBS" },
    { unitid: "900001", classification_name: "NCAA Division II with football" },
  ];
  const out = eadaFeatureRows(rows, CATALOG, 2025, "https://example.org", NOW);
  assert.deepEqual(out.rows.map((r) => [r.college_id, r.raw]), [["c1", 1]]);
  assert.equal(out.repeated, 1);
});

// ---- Airports ----

test("airports: only US and territory large/medium airports with scheduled service and an IATA code are kept", () => {
  const kept = commercialAirports(parseCsv(readFileSync(fixture("ourairports-sample.csv"), "utf8")));
  assert.deepEqual(kept.map((a) => a.iata), ["AAA", "BBB", "FFF"]);
  // The committed file round-trips (a name with a comma is quoted).
  const back = readAirportFile(airportFileText(kept));
  assert.deepEqual(back.map((a) => [a.iata, a.name, a.latitude, a.longitude]), [
    ["AAA", "Sample International Airport", 40, -75],
    ["BBB", "Sample Regional Airport", 41, -75],
    ["FFF", "Island Airport, Main", 18.4, -66],
  ]);
});

test("airports: the committed list reads back with hundreds of airports", () => {
  const list = readAirportFile(readFileSync(new URL("../../scripts/ingest/data/us-commercial-airports.csv", import.meta.url), "utf8"));
  assert.ok(list.length > 400, `${list.length}`);
  assert.ok(list.some((a) => a.iata === "JFK"));
});

test("airports: nearest airport by great-circle miles; value falls to 0 at the far limit; no coordinates is unknown", () => {
  assert.ok(Math.abs(haversineMiles(40, -75, 41, -75) - 69.1) < 0.2);
  assert.equal(airportValue(0), 1);
  assert.equal(airportValue(AIRPORT_FAR_MILES / 2), 0.5);
  assert.equal(airportValue(AIRPORT_FAR_MILES * 3), 0);
  const airports = readAirportFile(airportFileText(commercialAirports(parseCsv(readFileSync(fixture("ourairports-sample.csv"), "utf8")))));
  const out = airportFeatureRows(
    [
      { collegeId: "near-a", latitude: 40.2, longitude: -75 },
      { collegeId: "near-b", latitude: 40.9, longitude: -75 },
      { collegeId: "none", latitude: null, longitude: null },
    ],
    airports,
    2026,
    "https://davidmegginson.github.io/ourairports-data/airports.csv",
    NOW
  );
  assert.equal(out.noCoordinates, 1);
  const by = new Map(out.rows.map((r) => [r.college_id, r]));
  assert.match(by.get("near-a")!.quote!, /\(AAA\)/);
  assert.match(by.get("near-b")!.quote!, /\(BBB\)/);
  assert.equal(by.get("near-a")!.raw, 13.8);
  assert.equal(by.get("near-a")!.value, airportValue(13.8));
  assert.equal(by.get("near-a")!.source_type, "computed");
});

// ---- Writing ----

test("the writer upserts on (college, attribute, source) in chunks and stops on an error", async () => {
  const calls: { rows: number; onConflict: string }[] = [];
  const db = {
    from(table: string) {
      assert.equal(table, "college_feature_values");
      return {
        upsert(rows: unknown[], opts: { onConflict: string }) {
          calls.push({ rows: rows.length, onConflict: opts.onConflict });
          return Promise.resolve({ error: calls.length === 3 ? { message: "boom" } : null });
        },
      };
    },
  };
  const row = (i: number): FeatureValueRow => ({
    college_id: `c${i}`,
    feature_key: "airport_access",
    source_type: "computed",
    source_year: 2026,
    value: 1,
    raw: 0,
    quote: null,
    source_url: "https://example.org",
    extracted_at: NOW,
  });
  assert.equal(await writeFeatureValues(db as never, [row(1), row(2), row(3)], 2), 3);
  assert.deepEqual(calls, [
    { rows: 2, onConflict: "college_id,feature_key,source_type" },
    { rows: 1, onConflict: "college_id,feature_key,source_type" },
  ]);
  await assert.rejects(writeFeatureValues(db as never, [row(1)], 2), /boom/);
  // A repeated (college, attribute, source) is dropped before the upsert, so one batch never names a key twice.
  calls.length = 0;
  assert.equal(await writeFeatureValues(db as never, [row(1), row(1), row(2)], 500), 2);
  assert.deepEqual(calls, [{ rows: 2, onConflict: "college_id,feature_key,source_type" }]);
});
