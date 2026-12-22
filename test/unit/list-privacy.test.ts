import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoSensitive, findSensitive, reasonMentionsSensitive, SENSITIVE_KEYS, SensitiveDataError } from "../../src/lib/listPrivacy.js";

// The privacy guard for the list form's sensitive answers (lib/listPrivacy.ts; spec must-fix 6).

test("the four sensitive keys, exactly", () => {
  assert.deepEqual([...SENSITIVE_KEYS].sort(), ["incomeBand", "income_band", "supportServices", "support_services"]);
});

test("findSensitive finds a key at any depth and gives its path", () => {
  assert.equal(findSensitive({ a: { b: [{ incomeBand: "0-30k" }] } }), "a.b.0.incomeBand");
  assert.equal(findSensitive(new Map([["x", { support_services: [] }]])), "x.support_services");
  assert.equal(findSensitive({ criteria: { majors: ["Biology"] } }), null);
  assert.equal(findSensitive(null), null);
  assert.equal(findSensitive("incomeBand"), null, "a value that spells a key is not a key");
  assert.equal(findSensitive(["incomeBand"]), null);
});

test("a key named like a sensitive answer is refused even as a weight", () => {
  assert.notEqual(findSensitive({ weights: { netCost: 1, supportServices: 0.5 } }), null);
  assert.equal(findSensitive({ weights: { net_cost: 1, support: 0.5 } }), null, "parameter names are fine");
});

test("a cyclic object doesn't hang", () => {
  const a: Record<string, unknown> = { x: 1 };
  a.self = a;
  assert.equal(findSensitive(a), null);
  a.deep = { income_band: "x" };
  assert.equal(findSensitive(a), "deep.income_band");
});

test("assertNoSensitive throws sensitive_data and never echoes the value", () => {
  assert.doesNotThrow(() => assertNoSensitive({ weights: { size: 1 } }, "test"));
  try {
    assertNoSensitive({ row: { incomeBand: "75-110k" } }, "list_builder_impressions");
    assert.fail("should throw");
  } catch (err) {
    assert.ok(err instanceof SensitiveDataError);
    assert.equal(err.code, "sensitive_data");
    assert.match(err.message, /list_builder_impressions/);
    assert.match(err.message, /row\.incomeBand/);
    assert.doesNotMatch(err.message, /75-110k/);
  }
});

test("reasonMentionsSensitive catches income and support talk, and leaves program reasons alone", () => {
  for (const t of [
    "Strong disability services fit her needs",
    "affordable for your income",
    "Great for first-generation students",
    "Their mental health center is excellent",
    "Offers ADHD coaching",
    "You can't afford to miss this",
    "Known for accommodations on exams",
  ]) assert.ok(reasonMentionsSensitive(t), t);
  for (const t of [
    "Strong marine biology program with first-year research",
    "Co-op program places most engineers with paid employers",
    "Small classes and an open curriculum",
    "Strong physical therapy and occupational therapy programs",
  ]) assert.ok(!reasonMentionsSensitive(t), t);
  assert.ok(reasonMentionsSensitive("Free therapy sessions on campus"));
});
