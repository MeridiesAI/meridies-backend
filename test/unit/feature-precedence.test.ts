import assert from "node:assert/strict";
import { test } from "node:test";
import { pickAll, pickFeature, type FeatureRow, type SourceType } from "../../src/lib/featurePrecedence.js";

// Which source's value a college attribute takes (lib/featurePrecedence.ts; spec must-fix 2).

const row = (sourceType: SourceType, value: number | null, sourceYear: number | null = null, extractedAt = "2026-12-01T00:00:00Z", collegeId = "c1", featureKey = "small_classes"): FeatureRow => ({
  collegeId,
  featureKey,
  sourceType,
  sourceYear,
  value,
  extractedAt,
});

test("official beats scraped whatever the year", () => {
  assert.deepEqual(pickFeature([row("scraped", 0.9, 2026), row("ipeds", 0.3, 2019)]), { value: 0.3, sourceType: "ipeds" });
  // Order of the rows doesn't matter.
  assert.deepEqual(pickFeature([row("ipeds", 0.3, 2019), row("scraped", 0.9, 2026)]), { value: 0.3, sourceType: "ipeds" });
});

test("newest year wins inside the official tier", () => {
  assert.equal(pickFeature([row("ipeds", 0.4, 2022), row("cds", 0.6, 2024)])?.value, 0.6);
  // A row without a year loses to a dated one in its tier.
  assert.equal(pickFeature([row("cds", 0.6, null), row("scorecard", 0.2, 2020)])?.value, 0.2);
  // Same year: the later extraction wins.
  assert.equal(pickFeature([row("ipeds", 0.1, 2024, "2026-01-01T00:00:00Z"), row("cds", 0.7, 2024, "2026-06-01T00:00:00Z")])?.value, 0.7);
});

test("a full tie is broken the same way whatever the read order", () => {
  const a = row("ipeds", 0.2, 2024, "2026-06-01T00:00:00Z");
  const b = row("scorecard", 0.8, 2024, "2026-06-01T00:00:00Z");
  assert.deepEqual(pickFeature([a, b]), pickFeature([b, a]));
  assert.equal(pickFeature([b, a])?.sourceType, "ipeds");
});

test("counselor note beats licensed and scraped but not official", () => {
  assert.deepEqual(pickFeature([row("scraped", 0.9), row("licensed", 0.8)], 0.2), { value: 0.2, sourceType: "counselor" });
  assert.deepEqual(pickFeature([row("scraped", 0.9), row("licensed", 0.8), row("scorecard", 0.5)], 0.2), { value: 0.5, sourceType: "scorecard" });
  assert.equal(pickFeature([row("scraped", 0.9), row("licensed", 0.8)])?.value, 0.8);
  assert.deepEqual(pickFeature([], 0.4), { value: 0.4, sourceType: "counselor" });
});

test("null values are skipped, never 0", () => {
  assert.equal(pickFeature([row("ipeds", null), row("scraped", 0.7)])?.value, 0.7);
  assert.equal(pickFeature([row("ipeds", null), row("scraped", null)]), null);
  assert.equal(pickFeature([row("scraped", 0.5)], null)?.value, 0.5);
  assert.equal(pickFeature([row("scraped", Number.NaN)]), null);
  assert.equal(pickFeature([row("scraped", 0)])?.value, 0, "a real 0 is kept");
});

test("pickAll groups by college and attribute and leaves unknowns out", () => {
  const out = pickAll([
    row("scraped", 0.9, null, undefined, "a", "greek_life"),
    row("cds", 0.2, 2025, undefined, "a", "greek_life"),
    row("scraped", 0.6, null, undefined, "a", "study_abroad"),
    row("scraped", null, null, undefined, "b", "study_abroad"),
  ]);
  assert.deepEqual(out.get("a"), { greek_life: 0.2, study_abroad: 0.6 });
  assert.equal(out.has("b"), false);
});

test("crawl v2's scrape ranks just above v1's and below licensed, counselor and official data", () => {
  assert.deepEqual(pickFeature([row("scraped", 0.9), row("scraped_v2", 0.4)]), { value: 0.4, sourceType: "scraped_v2" });
  assert.deepEqual(pickFeature([row("scraped_v2", 0.4), row("scraped", 0.9)]), { value: 0.4, sourceType: "scraped_v2" });
  assert.equal(pickFeature([row("scraped_v2", 0.4), row("licensed", 0.7)])?.value, 0.7);
  assert.equal(pickFeature([row("scraped_v2", 0.4)], 0.1)?.value, 0.1);
  assert.equal(pickFeature([row("scraped_v2", 0.4), row("cds", 0.2, 2025)])?.value, 0.2);
});
