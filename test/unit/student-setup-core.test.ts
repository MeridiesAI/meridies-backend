import assert from "node:assert/strict";
import { test } from "node:test";
import { PROFILE_CORE_KEYS, PROFILE_CORE_MIN, coreAnswered } from "../../src/lib/studentSetup.js";

test("nothing, a non-object and an empty object are not a profile", () => {
  assert.equal(coreAnswered(null), false);
  assert.equal(coreAnswered("x"), false);
  assert.equal(coreAnswered({}), false);
});

test("one or a few stray answers leave the profile open", () => {
  assert.equal(coreAnswered({ gpaType: "weighted" }), false);
  assert.equal(coreAnswered({ gpaType: "weighted", rigorCount: "3-5", testStatus: "sat", activityCount: "4" }), false);
});

test("the core minimum closes it", () => {
  const a: Record<string, string> = {};
  PROFILE_CORE_KEYS.slice(0, PROFILE_CORE_MIN).forEach((k) => (a[k] = "x"));
  assert.equal(coreAnswered(a), true);
});

test("blank strings and empty lists do not count", () => {
  const a: Record<string, unknown> = {};
  PROFILE_CORE_KEYS.forEach((k, i) => (a[k] = i % 2 ? "  " : []));
  assert.equal(coreAnswered(a), false);
});

test("answers outside the core do not count", () => {
  assert.equal(coreAnswered({ firstGen: "yes", citizenship: "us", oneSentence: "a", throughLine: "b", platforms: ["x"], location: "NY" }), false);
});
