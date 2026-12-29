/**
 * List builder v2 learning, the offline job (lib/listLearnedWeights.ts): reads every usable choice (list_builder_choices
 * linked to a learnable list_builder_impressions row), learns the global and per-counselor weights whose gates are met
 * (LEARNING_CONFIG in lib/listContract.ts), and prints a summary.
 *
 *   npm run learn:list-weights              dry run: reads and prints, writes nothing (the default)
 *   npm run learn:list-weights -- --write   also replaces what list_learned_weights holds (a gate no longer met loses
 *                                           its row; nothing met stores nothing)
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment and migration 20261229500001 applied (for
 * --write). No model calls. Lists use what is stored only with LIST_LEARNED_WEIGHTS=true on the API.
 * The summary prints counts and parameter names only, never a profile id.
 */

import { LEARNING_CONFIG } from "../../src/lib/listContract.js";
import { computeLearnedWeights, storeLearnedWeights } from "../../src/lib/listLearnedWeights.js";
import { serviceClient } from "../../src/lib/supabase.js";

const args = process.argv.slice(2);
for (const a of args) {
  if (a !== "--write") {
    console.error(`Unknown argument: ${a}\nUsage: npm run learn:list-weights -- [--write]`);
    process.exit(1);
  }
}
const write = args.includes("--write");

const svc = serviceClient();
if (!svc) {
  console.error("SUPABASE_SERVICE_ROLE_KEY is not set.");
  process.exit(1);
}

const result = await computeLearnedWeights(svc);
const g = LEARNING_CONFIG.globalGate;
console.log(`Usable choices: ${result.samples}`);
console.log(`Counselors with at least ${g.minChoicesPerCounselor}: ${result.qualifying} (global gate: ${g.minCounselors})`);
if (result.global) {
  console.log(`Global: met. Learned share ${result.global.share}. Moved:`, result.global.weights);
} else {
  console.log("Global: gate not met; everyone keeps the priors.");
}
console.log(`Per-counselor weights: ${result.counselors.size} counselor(s) with at least ${LEARNING_CONFIG.perCounselor.minChoices} usable choices.`);
if (write) {
  const stored = await storeLearnedWeights(svc, result);
  console.log(`Stored ${stored.rows} row(s) (batch ${stored.batchId}); older batches deleted.`);
} else {
  console.log("Dry run: nothing written. Add --write to store.");
}
