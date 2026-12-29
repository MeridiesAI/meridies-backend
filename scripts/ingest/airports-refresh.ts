/**
 * Rewrite scripts/ingest/data/us-commercial-airports.csv from OurAirports (public domain,
 * https://davidmegginson.github.io/ourairports-data/airports.csv): US and territory airports of type large or medium
 * with scheduled passenger service and an IATA code (rules: commercialAirports in src/lib/ingest/officialFeatures.ts).
 * No database, no key. Then set AIRPORT_LIST_YEAR in that file to this year if it changed, commit the CSV, and run
 * `official-features.ts airports`.
 *
 *   npx tsx scripts/ingest/airports-refresh.ts [--file <airports.csv you downloaded>]
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AIRPORT_LIST_YEAR, OURAIRPORTS_URL, airportFileText, commercialAirports, parseCsv } from "../../src/lib/ingest/officialFeatures.js";

const i = process.argv.indexOf("--file");
let text: string;
if (i > 0 && process.argv[i + 1]) text = readFileSync(process.argv[i + 1]!, "utf8");
else {
  const res = await fetch(OURAIRPORTS_URL, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    console.error(`OurAirports answered ${res.status} for ${OURAIRPORTS_URL}`);
    process.exit(1);
  }
  text = await res.text();
}
const airports = commercialAirports(parseCsv(text));
if (airports.length < 300) {
  console.error(`Only ${airports.length} airports matched; the source's columns may have changed. Nothing written.`);
  process.exit(1);
}
const out = join(dirname(fileURLToPath(import.meta.url)), "data", "us-commercial-airports.csv");
writeFileSync(out, airportFileText(airports));
console.log(`Wrote ${airports.length} airports to ${out}.`);
if (new Date().getUTCFullYear() !== AIRPORT_LIST_YEAR) console.log(`Set AIRPORT_LIST_YEAR in src/lib/ingest/officialFeatures.ts to ${new Date().getUTCFullYear()}.`);
