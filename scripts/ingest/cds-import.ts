/**
 * Common Data Set, step 3 of 3: import a REVIEWED file (from cds-extract.ts, every row marked ok or drop) into
 * college_cds and the derived college_feature_values rows (source_type 'cds'). Idempotent: the same file twice changes
 * nothing the second time. Never writes college_core_features. (List builder v2 phase 4; src/lib/cds/cdsImport.ts.)
 *
 *   npx tsx scripts/ingest/cds-import.ts --file ~/cds-review.csv --dry-run    print every change, write nothing
 *   npx tsx scripts/ingest/cds-import.ts --file ~/cds-review.csv              write them (a local database)
 *   add --confirm-remote to write to any database that isn't 127.0.0.1 / localhost
 *
 * Refuses a file with any `pending` row, any row error (an unknown field, a value out of range, a non-https link), or
 * any unitid not in the catalog; nothing is written then. Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the
 * database you mean (local first; production only when the person running it decides to) and migrations
 * 20261222000001 and 20261229840001 applied.
 */

import { readFileSync } from "node:fs";
import { applyCdsPlan, describePlan, loadImportState, planCdsImport, planIsEmpty } from "../../src/lib/cds/cdsImport.js";
import { parseReviewCsv } from "../../src/lib/cds/cdsReview.js";
import { serviceClient } from "../../src/lib/supabase.js";

const args = process.argv.slice(2);
const usage = "Usage: npx tsx scripts/ingest/cds-import.ts --file <reviewed.csv> [--dry-run] [--confirm-remote]";
const known = new Set(["--file", "--dry-run", "--confirm-remote"]);
for (let i = 0; i < args.length; i++) {
  if (!known.has(args[i]!)) {
    console.error(`Unknown argument: ${args[i]}\n${usage}`);
    process.exit(1);
  }
  if (args[i] === "--file") i++;
}
const fi = args.indexOf("--file");
const file = fi >= 0 ? args[fi + 1] : undefined;
if (!file) {
  console.error(usage);
  process.exit(1);
}
const dryRun = args.includes("--dry-run");

const { rows, errors } = parseReviewCsv(readFileSync(file, "utf8"));
if (errors.length) {
  console.error(`${file} can't be imported:\n${errors.join("\n")}`);
  process.exit(1);
}
const svc = serviceClient();
if (!svc) {
  console.error("SUPABASE_SERVICE_ROLE_KEY is required.");
  process.exit(1);
}
const dbUrl = process.env.SUPABASE_URL ?? "";
console.log(`Database: ${dbUrl}`);
const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(dbUrl);
if (!dryRun && !local && !args.includes("--confirm-remote")) {
  console.error("That is not a local database. Run with --dry-run first; to write to it, add --confirm-remote.");
  process.exit(1);
}

const state = await loadImportState(svc, rows);
const plan = planCdsImport(rows, state);
if (plan.errors.length) {
  console.error(`Nothing imported:\n${plan.errors.join("\n")}`);
  process.exit(1);
}
const unitidOf = new Map([...state.collegeByUnitid].map(([u, id]) => [id, u]));
for (const line of describePlan(plan, (id) => unitidOf.get(id) ?? id)) console.log(line);
for (const n of plan.notes) console.log(`note: ${n}`);
for (const w of plan.warnings) console.log(`check: ${w}`);
const summary = {
  cds: { insert: plan.cdsInserts.length, update: plan.cdsUpdates.length, delete: plan.cdsDeletes.length },
  featureValues: { upsert: plan.featureUpserts.length, delete: plan.featureDeletes.length },
};
if (planIsEmpty(plan)) {
  console.log("No changes: the database already matches this file.");
  process.exit(0);
}
if (dryRun) {
  console.log(`Dry run, nothing written: ${JSON.stringify(summary)}`);
  process.exit(0);
}
await applyCdsPlan(svc, plan);
console.log(`Imported: ${JSON.stringify(summary)}`);
process.exit(0);
