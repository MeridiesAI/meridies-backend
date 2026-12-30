import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTRIBUTES,
  ATTRIBUTE_KEYS,
  CIP_CREDIT,
  composite,
  DEFAULT_WEIGHTS,
  existenceOf,
  IMPORTANCE_WEIGHT,
  PARAM_FEATURE_KEYS,
  PARAM_KEYS,
  PARAMS,
  paramValue,
  PRIVATE_ATTRIBUTES,
  PRIVATE_PARAMS,
  scoreCloser,
  scoreExistence,
  scoreLower,
  scoreMore,
  scoreOrdinal,
} from "../../src/lib/listV2Params.js";
import { SENSITIVE_KEYS } from "../../src/lib/listPrivacy.js";

// The 17-parameter contract (lib/listV2Params.ts; spec "Parameters and attributes", review defaults).

test("17 parameters, at most 2 attributes each, every attribute defined and used once", () => {
  assert.equal(PARAM_KEYS.length, 17);
  const used = PARAM_KEYS.flatMap((k) => [...PARAMS[k].attributes]);
  for (const k of PARAM_KEYS) assert.ok(PARAMS[k].attributes.length >= 1 && PARAMS[k].attributes.length <= 2, k);
  assert.equal(new Set(used).size, used.length, "no attribute under two parameters");
  assert.deepEqual([...used].sort(), [...ATTRIBUTE_KEYS].sort());
  for (const a of ATTRIBUTE_KEYS) assert.ok(ATTRIBUTES[a].factors.length >= 1 && ATTRIBUTES[a].factors.length <= 5, a);
});

test("review defaults: universal 0.5, taste 0; importance weights; CIP credits 1.0 / 0.4", () => {
  assert.deepEqual(DEFAULT_WEIGHTS, { universal: 0.5, taste: 0 });
  assert.deepEqual(IMPORTANCE_WEIGHT, { dealbreaker: 1, very: 1, somewhat: 0.5, dont_care: 0 });
  assert.equal(CIP_CREDIT.group, 1);
  assert.equal(CIP_CREDIT.family, 0.4);
  const dealbreakers = PARAM_KEYS.filter((k) => PARAMS[k].dealbreakerAllowed).sort();
  assert.deepEqual(dealbreakers, ["location", "net_cost", "program_availability", "setting"]);
});

test("the private parameters and attributes; no parameter or attribute is named like a sensitive answer", () => {
  assert.deepEqual([...PRIVATE_PARAMS].sort(), ["net_cost", "support"]);
  assert.deepEqual([...PRIVATE_ATTRIBUTES].sort(), ["net_price", "support_programs"]);
  for (const k of [...PARAM_KEYS, ...ATTRIBUTE_KEYS, ...PARAM_FEATURE_KEYS]) assert.ok(!SENSITIVE_KEYS.has(k), k);
});

test("composite: equal weights over the known factors, rescaled; none known is null", () => {
  assert.equal(composite([0.2, 0.8]), 0.5);
  assert.equal(composite([0.2, null, undefined]), 0.2);
  assert.equal(composite([null, null]), null);
  assert.equal(composite([1, 0], [3, 1]), 0.75);
});

test("more and lower: the value, or its opposite; unknown is null, never 0", () => {
  assert.equal(scoreMore(0.7), 0.7);
  assert.equal(scoreLower(0.7)!.toFixed(2), "0.30");
  assert.equal(scoreMore(null), null);
  assert.equal(scoreLower(undefined), null);
});

test("closer to target: 1 at a target, falling with distance to the NEAREST pick; no pick or unknown is null", () => {
  assert.equal(scoreCloser(0.6, [0.6]), 1);
  assert.equal(scoreCloser(0.5, [0, 0.6])!.toFixed(2), "0.80");
  assert.equal(scoreCloser(0, [1]), 0);
  assert.equal(scoreCloser(0.5, []), null);
  assert.equal(scoreCloser(null, [1]), null);
});

test("ordinal closer: 1 in a picked option, 0.6 one step away, 0.2 two, then 0", () => {
  assert.equal(scoreOrdinal(2, [2]), 1);
  assert.equal(scoreOrdinal(3, [1, 2]), 0.6);
  assert.equal(scoreOrdinal(4, [2]), 0.2);
  assert.equal(scoreOrdinal(4, [0]), 0);
  assert.equal(scoreOrdinal(null, [0]), null);
  assert.equal(scoreOrdinal(1, []), null);
});

test("existence + strength: no = 0, unknown skipped, yes = strength or 0.5", () => {
  assert.equal(scoreExistence(false, 0.9), 0);
  assert.equal(scoreExistence(null), null);
  assert.equal(scoreExistence(true), 0.5);
  assert.equal(scoreExistence(true, 0.8), 0.8);
  assert.equal(existenceOf(0), 0);
  assert.equal(existenceOf(0.7), 0.7);
  assert.equal(existenceOf(null), null);
});

test("a parameter is the mean of its known attribute scores", () => {
  assert.equal(paramValue([0.4, null, 0.8])!.toFixed(2), "0.60");
  assert.equal(paramValue([null, undefined]), null);
});

test("the feature keys read include the CDS and official ingests' keys", () => {
  for (const k of ["pct_need_met", "merit_share", "merit_avg_award", "athletics_division", "campus_safety", "small_classes", "residential", "greek_life"])
    assert.ok(PARAM_FEATURE_KEYS.includes(k), k);
  assert.ok(!PARAM_FEATURE_KEYS.includes("airport_access"), "airport distance is a fact to show, never scored");
  assert.ok(PARAM_FEATURE_KEYS.every((k) => /^[a-z][a-z0-9_]{0,62}$/.test(k)), "fits college_feature_values.feature_key");
});
