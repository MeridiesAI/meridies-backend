import assert from "node:assert/strict";
import { test } from "node:test";
import type { ListCriteria, ListSchool } from "../../src/lib/collegesV10.js";
import { listPickDto } from "../../src/lib/collegesV10.js";
import type { MatchScore } from "../../src/lib/listMatch.js";
import { bandCounts, buildListV2, RELAX_ORDER_V2 } from "../../src/lib/listV2.js";

// The v2 list (lib/listV2.ts): unknown data never removes a school, majors on CIP groups, region relaxable, quotas.

const school = (id: string, over: Partial<ListSchool> = {}): ListSchool => ({
  collegeId: id,
  slug: id,
  name: id.toUpperCase(),
  initials: null,
  brandColor: null,
  city: null,
  state: "MA",
  website: null,
  lat: 42.36,
  lng: -71.06,
  undergrads: 6000,
  setting: "Major city",
  testPolicy: "required",
  admit: 50,
  satMid: 1300,
  gpaMid: null,
  needRating: 7,
  largestGroupPct: 40,
  fields: ["Sciences"],
  regularDeadline: null,
  ...over,
});
const criteria = (over: Partial<ListCriteria> = {}): ListCriteria => ({
  majors: [],
  sizes: [],
  settings: [],
  testOptional: null,
  miles: 3000,
  origin: null,
  aid: "No preference",
  diversity: "No preference",
  ...over,
});
const noScores = () => new Map<string, MatchScore>();
const ctx = (cips: string[] = [], schoolCips: Record<string, string[]> = {}) => ({
  cips,
  schoolCips: new Map(Object.entries(schoolCips).map(([k, v]) => [k, new Set(v)])),
});
const student = { sat: 1300, gpaUnweighted: null };
const ids = (picks: { school: ListSchool }[]) => picks.map((p) => p.school.collegeId).sort();

test("unknown data keeps the school, marked not verified; a real fail removes it", () => {
  const { picks } = buildListV2(student, [school("known", { setting: "Rural" }), school("unknown", { setting: null }), school("ok")], criteria({ settings: ["Major city"] }), ctx(), noScores);
  assert.deepEqual(ids(picks), ["ok", "unknown"]);
  assert.deepEqual(picks.find((p) => p.school.collegeId === "unknown")!.notVerified, ["Location type"]);
  assert.deepEqual(picks.find((p) => p.school.collegeId === "ok")!.notVerified, []);
});

test("majors pass only on the same 4-digit group; a school with no program data is not verified", () => {
  const schools = [school("cs"), school("family"), school("none")];
  const { picks } = buildListV2(student, schools, criteria({ majors: ["Computer Science"] }), ctx(["1107"], { cs: ["1107"], family: ["1101"] }), noScores);
  assert.deepEqual(ids(picks), ["cs", "none"]);
  assert.deepEqual(picks.find((p) => p.school.collegeId === "none")!.notVerified, ["Majors"]);
});

test("a major that maps to no group keeps the v1 field test", () => {
  const { picks } = buildListV2(student, [school("sci"), school("arts", { fields: ["Arts"] })], criteria({ majors: ["Biology"] }), ctx(), noScores);
  assert.deepEqual(ids(picks), ["sci"]);
});

test("region is relaxed after majors, and only when nothing else is left", () => {
  // The review's order: Majors, then Region just before Budget, Budget last.
  assert.deepEqual(RELAX_ORDER_V2.slice(-3), ["Majors", "Region", "Budget"]);
  const far = school("far", { lat: 34.05, lng: -118.24 });
  const near = { lat: 42.36, lng: -71.06, label: "Boston" };
  const r1 = buildListV2(student, [far], criteria({ origin: near, miles: 100 }), ctx(), noScores);
  assert.deepEqual(r1.relaxed, ["Region"]);
  assert.equal(r1.picks.length, 1);
  const r2 = buildListV2(student, [far, school("close")], criteria({ origin: near, miles: 100 }), ctx(), noScores);
  assert.deepEqual(ids(r2.picks), ["close"]);
  assert.deepEqual(r2.relaxed, []);
});

test("v2 odds band the schools; no admit data is a labelled reach", () => {
  const { picks } = buildListV2(student, [school("easy", { admit: 85 }), school("hard", { admit: 10 }), school("blank", { admit: null })], criteria(), ctx(), noScores);
  const by = Object.fromEntries(picks.map((p) => [p.school.collegeId, p]));
  assert.equal(by.easy!.fit, "likely");
  assert.equal(by.hard!.fit, "reach");
  assert.equal(by.blank!.fit, "reach");
  assert.equal(by.blank!.noAdmitData, true);
  assert.equal(listPickDto(by.blank!).oddsLabel, "no admit data");
  assert.equal(listPickDto(by.easy!).oddsLabel, null);
});

test("scores order each band, computed over exactly the list's schools", () => {
  let asked: string[] = [];
  const score = (list: string[]) => {
    asked = list;
    return new Map(list.map((id) => [id, { matchScore: id === "b" ? 0.9 : 0.1, coreScore: null, opportunityScore: null, topOpportunities: [] }]));
  };
  const { picks } = buildListV2(student, [school("a", { admit: 50 }), school("b", { admit: 50, satMid: 1350 }), school("x", { setting: "Rural" })], criteria({ settings: ["Major city"] }), ctx(), score);
  assert.deepEqual(asked.sort(), ["a", "b"]);
  assert.deepEqual(picks.map((p) => p.school.collegeId), ["b", "a"]);
});

test("band quotas: 4 / 5 / 4, a short band topped up from the nearest", () => {
  assert.deepEqual(bandCounts({ reach: 10, target: 10, likely: 10 }), { reach: 4, target: 5, likely: 4 });
  assert.deepEqual(bandCounts({ reach: 10, target: 10, likely: 1 }), { reach: 4, target: 8, likely: 1 });
  assert.deepEqual(bandCounts({ reach: 1, target: 2, likely: 20 }), { reach: 1, target: 2, likely: 10 });
  assert.deepEqual(bandCounts({ reach: 0, target: 0, likely: 0 }), { reach: 0, target: 0, likely: 0 });
});

test("a v1 pick's DTO has no v2 keys", () => {
  const dto = listPickDto({ school: school("a"), miles: null, odds: 50, fit: "target" });
  assert.equal("oddsLabel" in dto, false);
  assert.equal("notVerified" in dto, false);
});

test("a mix of mapped and unmapped majors: either test passing keeps the school", () => {
  const schools = [school("cs"), school("arts", { fields: ["Arts"] }), school("neither", { fields: ["Business"] })];
  const c = { cips: ["1107"], unmapped: ["Studio Art"], schoolCips: new Map([["cs", new Set(["1107"])], ["arts", new Set(["5007"])], ["neither", new Set(["5202"])]]) };
  const { picks } = buildListV2(student, schools, criteria({ majors: ["Computer Science", "Studio Art"] }), c, noScores);
  assert.deepEqual(ids(picks), ["arts", "cs"]);
});

test("a school with program data but none of the student's groups fails Majors (the loader reads only those groups)", () => {
  const schools = [school("cs"), school("other"), school("none")];
  const { picks } = buildListV2(student, schools, criteria({ majors: ["Computer Science"] }), ctx(["1107"], { cs: ["1107"], other: [] }), noScores);
  assert.deepEqual(ids(picks), ["cs", "none"], "other has data (an empty set) and fails; none has no data and is kept");
  assert.deepEqual(picks.find((p) => p.school.collegeId === "none")!.notVerified, ["Majors"]);
});

test("the form's Budget dealbreaker: over the ceiling fails, unknown price is not verified, relaxed last", () => {
  const prices: Record<string, number | null> = { cheap: 12000, dear: 30000, unknown: null };
  const budget = { max: 15000, priceOf: (id: string) => prices[id] ?? null };
  const r = buildListV2(student, [school("cheap"), school("dear"), school("unknown")], criteria(), { ...ctx(), budget }, noScores);
  assert.deepEqual(ids(r.picks).sort(), ["cheap", "unknown"]);
  assert.deepEqual(r.picks.find((p) => p.school.collegeId === "unknown")!.notVerified, ["Budget"]);
  // Nothing under the ceiling: Budget is relaxed, and only after Region.
  const far = school("dear", { lat: 34.05, lng: -118.24 });
  const r2 = buildListV2(student, [far], criteria({ origin: { lat: 42.36, lng: -71.06, label: "Boston" }, miles: 100 }), { ...ctx(), budget }, noScores);
  assert.deepEqual(r2.relaxed, ["Region", "Budget"]);
});

test("the form's Location dealbreaker joins Region: a school outside the places fails, unknown state is not verified", () => {
  const r = buildListV2(student, [school("ma", { state: "MA" }), school("ca", { state: "CA" }), school("nostate", { state: null })], criteria(), { ...ctx(), places: ["northeast"] }, noScores);
  assert.deepEqual(ids(r.picks).sort(), ["ma", "nostate"]);
  assert.deepEqual(r.picks.find((p) => p.school.collegeId === "nostate")!.notVerified, ["Region"]);
});

test("applyFormDealbreakers fills only what the request leaves open", async () => {
  const { applyFormDealbreakers } = await import("../../src/lib/listV2.js");
  const params = (on: string[]) => Object.fromEntries(["program_availability", "setting", "location", "net_cost"].map((k) => [k, { dealbreaker: on.includes(k) }]));
  const form = { majors: ["Nursing"], settings: ["rural", "college_town"], testOptional: true, diversity: true };
  const prefs = { params: params(["program_availability", "setting", "location", "net_cost"]), budgetMax: 20000, places: ["west"] };
  const a = applyFormDealbreakers(criteria(), form, prefs);
  assert.deepEqual(a.criteria.majors, ["Nursing"]);
  assert.deepEqual(a.criteria.settings, ["Rural", "College town"]);
  assert.equal(a.criteria.testOptional, "Yes");
  assert.equal(a.criteria.diversity, "Yes");
  assert.equal(a.budgetMax, 20000);
  assert.deepEqual(a.places, ["west"]);
  // The request's own answers win; a form without dealbreakers adds nothing.
  const b = applyFormDealbreakers(criteria({ majors: ["History"], settings: ["Suburban"] }), form, prefs);
  assert.deepEqual(b.criteria.majors, ["History"]);
  assert.deepEqual(b.criteria.settings, ["Suburban"]);
  const c = applyFormDealbreakers(criteria(), { majors: ["Nursing"] }, { params: params([]), budgetMax: null, places: ["west"] });
  assert.deepEqual(c.criteria.majors, []);
  assert.deepEqual(c.places, []);
  assert.equal(applyFormDealbreakers(criteria(), null, null).budgetMax, null);
});
