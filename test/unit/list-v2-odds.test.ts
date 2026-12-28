import assert from "node:assert/strict";
import { test } from "node:test";
import { fitV2, oddsV2, ODDS_V2 } from "../../src/lib/listV2Odds.js";

// List builder v2 odds (lib/listV2Odds.ts; spec "Scoring and ranking" step 1, must-fix 7 and 8).

const student = (sat: number | null, gpa: number | null = null) => ({ sat, gpaUnweighted: gpa });

test("at the school's middle, odds equal the admit rate", () => {
  assert.equal(oddsV2(student(1400), { admit: 40, satMid: 1400, gpaMid: null }, true), 40);
});

test("the odds ratio never passes the cap, and 0 % and 100 % admit rates work", () => {
  assert.equal(oddsV2(student(1600), { admit: 100, satMid: 1000, gpaMid: null }, true), ODDS_V2.cap);
  const zero = oddsV2(student(1200), { admit: 0, satMid: 1200, gpaMid: null }, true)!;
  assert.ok(zero > 0 && zero <= 1.01, `${zero}`);
  const full = oddsV2(student(1200), { admit: 100, satMid: 1200, gpaMid: null }, true)!;
  assert.equal(full, ODDS_V2.cap);
});

test("the review's example: two steps below on SAT and GPA at an 80 % school is about 50 % (target)", () => {
  const school = { admit: 80, satMid: 1200, gpaMid: 3.6 };
  const odds = oddsV2(student(1040, 3.2), school, true)!;
  assert.ok(Math.abs(odds - 49.7) < 0.5, `${odds}`);
  assert.equal(fitV2(school, odds).fit, "target");
});

test("GPA counts like v1 for a middle of 4.0 or lower, so a test-optional student's GPA moves the odds", () => {
  assert.ok(oddsV2(student(null, 3.2), { admit: 50, satMid: null, gpaMid: 3.6 }, true)! < 50, "below the middle: lower");
  assert.ok(oddsV2(student(null, 3.9), { admit: 50, satMid: null, gpaMid: 3.6 }, false)! > 50, "test-optional, above the middle: higher");
  assert.equal(oddsV2(student(null, 3.2), { admit: 50, satMid: null, gpaMid: 4.3 }, true), 50, "over 4.0 (weighted): no GPA term");
  assert.equal(oddsV2(student(null, null), { admit: 50, satMid: null, gpaMid: 3.6 }, true), 50, "no student GPA: no GPA term");
});

test("a test-optional list leaves the SAT out", () => {
  assert.equal(oddsV2(student(1000), { admit: 50, satMid: 1400, gpaMid: null }, false), 50);
});

test("no admit rate: no odds, a reach labelled no admit data", () => {
  const school = { admit: null, satMid: 1300, gpaMid: null };
  assert.equal(oddsV2(student(1500), school, true), null);
  assert.deepEqual(fitV2(school, null), { fit: "reach", noAdmitData: true });
});

test("bands: under 25 % admitted is a reach whatever the odds; then 35 and 70", () => {
  assert.equal(fitV2({ admit: 20, satMid: null, gpaMid: null }, 80).fit, "reach");
  assert.equal(fitV2({ admit: 30, satMid: null, gpaMid: null }, 34.9).fit, "reach");
  assert.equal(fitV2({ admit: 30, satMid: null, gpaMid: null }, 35).fit, "target");
  assert.equal(fitV2({ admit: 60, satMid: null, gpaMid: null }, 69.9).fit, "target");
  assert.equal(fitV2({ admit: 60, satMid: null, gpaMid: null }, 70).fit, "likely");
});
