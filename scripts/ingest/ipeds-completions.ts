/**
 * Yearly IPEDS Completions load: bachelor's degrees awarded per 6-digit CIP program, into college_completions
 * (list builder v2, 6-digit majors; rules in src/lib/ingest/ipedsCompletions.ts). Run the Scorecard ingest first so the
 * catalog has every school; only schools already in it (by unitid) are written.
 *
 *   npm run ingest:completions -- --year 2024 --dry-run
 *   npm run ingest:completions -- --year 2024
 *   npm run ingest:completions -- --year 2024 --csv ./c2024_a.csv [--dry-run]
 *
 * Downloads https://nces.ed.gov/ipeds/datacenter/data/C<year>_A.zip (C2024_A = award year 2023-24, the newest on
 * 2026-12-28) or reads a CSV you downloaded. Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (from .env) and
 * migration 20261229400001 applied. --dry-run writes nothing: with the two variables it also reads the catalog and
 * says how many rows it would write; without them it only reads the file. Idempotent: a second run of the same year
 * rewrites the same rows. Check afterwards:
 *   select data_year, count(*), count(distinct college_id), sum(awards) from public.college_completions group by 1;
 */

import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { parseCsv, readZipEntry } from "../../src/lib/ingest/ipeds.js";
import { COMPLETIONS_ENTRY, completionsUrl, mapCompletions, planCompletions, writeCompletions } from "../../src/lib/ingest/ipedsCompletions.js";

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}
const known = new Set(["--year", "--csv", "--dry-run"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) fail(`Unknown argument: ${a}`);

const year = arg("year");
if (!year || !/^\d{4}$/.test(year)) fail("Pass --year, e.g. --year 2024 (the newest C<year>_A file NCES has published).");
const dry = args.includes("--dry-run");

let csv: string;
const local = arg("csv");
if (local) {
  csv = readFileSync(local, "utf8");
} else {
  const url = completionsUrl(year);
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) fail(`NCES returned ${res.status} for ${url}. Has C${year}_A been published yet?`);
  const entry = readZipEntry(Buffer.from(await res.arrayBuffer()), (n) => COMPLETIONS_ENTRY.test(n));
  if (!entry) fail("The zip had no C_A CSV in it.");
  csv = entry.toString("utf8");
}

const fileRows = parseCsv(csv);
if (!fileRows.length || !("CIPCODE" in fileRows[0]!) || !("AWLEVEL" in fileRows[0]!)) fail("The file has no rows, or no CIPCODE / AWLEVEL columns: is it a C_A file?");
const rows = mapCompletions(fileRows);
const schools = new Set(rows.map((r) => r.unitid)).size;
console.log(`file rows ${fileRows.length}; bachelor's school-programs ${rows.length} at ${schools} schools`);

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  if (dry) {
    console.log("DRY RUN, file only (no SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY): nothing read from or written to the database.");
    process.exit(0);
  }
  fail("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
}
const db = createClient(url, key, { auth: { persistSession: false } });

const started = Date.now();
const plan = await planCompletions(db, rows, year, new Date().toISOString());
console.log(`schools in the catalog ${plan.matchedSchools}; not in the catalog ${plan.unmatchedSchools}; rows to write ${plan.rows.length}`);
if (dry) {
  console.log("DRY RUN: nothing written.");
  process.exit(0);
}

const { data: run } = await db.from("ingest_runs").insert({ source: "ipeds", trigger: "script" }).select("id").single();
try {
  const written = await writeCompletions(db, plan.rows);
  if (run) {
    await db
      .from("ingest_runs")
      .update({ status: "succeeded", rows_upserted: written, rows_skipped: rows.length - plan.rows.length, finished_at: new Date().toISOString(), duration_ms: Date.now() - started })
      .eq("id", run.id);
  }
  console.log(JSON.stringify({ year, written }));
} catch (err) {
  const message = err instanceof Error ? err.message : "unknown error";
  if (run) {
    await db.from("ingest_runs").update({ status: "failed", errors: [message], finished_at: new Date().toISOString(), duration_ms: Date.now() - started }).eq("id", run.id);
  }
  fail(message);
}
process.exit(0);
