import assert from "node:assert/strict";
import { test } from "node:test";
import { studentWeights } from "../../src/lib/listMatch.js";
import { findSensitive } from "../../src/lib/listPrivacy.js";
import { formAnswersToPreferences, type ListFormAnswers } from "../../src/lib/listV2Form.js";
import { planV2Scoring } from "../../src/lib/listV2Plan.js";
import {
  homeDistanceScore,
  isLearnableScoringVersion,
  majorMatchOf,
  regionScore,
  SCORING_VERSION_V2,
  SCORING_VERSION_V2_FORM,
  SCORING_VERSION_V2_FORM_PRIVATE,
  settingIndex,
  sizeIndex,
  v2FormValues,
  v2Values,
  type V2School,
  type V2Student,
} from "../../src/lib/listV2Score.js";

// The 17-parameter path's values (lib/listV2Score.ts v2FormValues) and the shared wiring (lib/listV2Plan.ts).

const school = (id: string, over: Partial<V2School> = {}): V2School => ({
  collegeId: id,
  control: "private",
  state: "MA",
  netPriceByIncome: {},
  avgNetPrice: null,
  gradRate: null,
  retention: null,
  programs: new Map(),
  core: {},
  ...over,
});
const student = (over: Partial<V2Student> = {}): V2Student => ({ majors: [], incomeBand: null, homeState: null, ...over });
const prefsOf = (f: Partial<ListFormAnswers>, support: string[] = [], hasMajor = false) =>
  formAnswersToPreferences({ version: 1, importance: {}, ...f }, { incomeBand: null, supportServices: support as never }, { hasMajor });

test("program availability: exact 4-digit group 1.0, same 2-digit family 0.4, times the major's rank; no data null", () => {
  const s = student({ majors: [["1409"], ["2601"]] });
  const exact = school("e", { programs: new Map([["1409", { awards: 10, earnings: null }]]), totalAwards: 100, families: new Set(["14"]) });
  const family = school("f", { programs: new Map(), totalAwards: 100, families: new Set(["14", "52"]) });
  const second = school("b", { programs: new Map([["2601", { awards: 10, earnings: null }]]), totalAwards: 100, families: new Set(["26"]) });
  const none = school("n", { programs: new Map(), totalAwards: 100, families: new Set(["52"]) });
  const unknownFamilies = school("u", { programs: new Map(), totalAwards: 100 });
  assert.equal(majorMatchOf(s, exact), 1);
  assert.equal(majorMatchOf(s, family), 0.4);
  assert.equal(majorMatchOf(s, second), 0.7);
  assert.equal(majorMatchOf(s, none), 0);
  assert.equal(majorMatchOf(s, unknownFamilies), 0, "before the families migration: no family credit");
  assert.equal(majorMatchOf(s, school("x", { totalAwards: null })), null, "no program data: unknown");
  assert.equal(majorMatchOf(student(), exact), null, "no mapped major");
  // The card path carries it too.
  assert.equal(v2Values(s, [exact, family]).get("f")!.program_availability, 0.4);
});

test("region: picked state or region 1, a bordering region 0.5, else 0; nothing picked is unknown", () => {
  assert.equal(regionScore("VT", ["northeast"]), 1);
  assert.equal(regionScore("TX", ["TX"]), 1);
  assert.equal(regionScore("OH", ["northeast"]), 0.5);
  assert.equal(regionScore("CA", ["northeast"]), 0);
  assert.equal(regionScore("CA", ["NY"]), 0);
  assert.equal(regionScore("CA", []), null);
  assert.equal(regionScore(null, ["west"]), null);
});

test("size bins, settings and distance from home", () => {
  assert.deepEqual([1999, 2000, 4999, 14999, 29999, 30000].map(sizeIndex), [0, 1, 1, 2, 3, 4]);
  assert.equal(sizeIndex(null), null);
  assert.deepEqual(["Major city", "Small city", "Suburban", "College town", "Rural", "Elsewhere"].map(settingIndex), [0, 1, 2, 3, 4, null]);
  const home = student({ origin: { lat: 41.88, lng: -87.63 } });
  assert.equal(homeDistanceScore(home, school("a", { lat: 41.9, lng: -87.6 }), 100), 1);
  assert.equal(homeDistanceScore(home, school("b", { lat: 34.05, lng: -118.24 }), 100), 0);
  assert.equal(homeDistanceScore(student(), school("a", { lat: 41.9, lng: -87.6 }), 100), null, "no home: unknown");
  assert.equal(homeDistanceScore(home, school("a", { lat: 41.9, lng: -87.6 }), null), null, "no limit: unknown");
});

test("form values: closer / existence / composite by type; unknown skipped, never 0", () => {
  const prefs = prefsOf({
    importance: { size: "very", setting: "very", culture: "very", experiential_learning: "very", academic_environment: "very", financial_aid: "very" },
    sizes: ["under_2k"],
    settings: ["rural"],
    culture: { greek_life: "avoid" },
    classSize: ["mostly_under_20"],
    aidTypes: ["need"],
  });
  const small = school("s", {
    undergrads: 1500,
    setting: "Rural",
    core: { greek_life: 0, undergrad_research: 0.8, study_abroad: 0 },
    features: { small_classes: 0.9, pct_need_met: 1, merit_share: 0 },
    studentFacultyRatio: 5,
  });
  const big = school("b", { undergrads: 40000, setting: "Major city", core: { greek_life: 0.9 }, features: {}, studentFacultyRatio: 25 });
  const bare = school("x", {});
  const v = v2FormValues(student(), prefs, [small, big, bare]);
  const s = v.params.get("s")!;
  const b = v.params.get("b")!;
  assert.equal(s.size, 1);
  assert.equal(b.size, 0);
  assert.equal(s.setting, 1);
  assert.equal(b.setting, 0);
  assert.equal(s.culture, 1, "avoids Greek life: none is a perfect fit");
  assert.ok(Math.abs(b.culture! - 0) < 1e-9 || b.culture! < 0.2);
  assert.equal(s.experiential_learning, 0.4, "research 0.8 and study abroad 0 (no = 0) averaged");
  assert.equal(b.experiential_learning, undefined, "nothing known: skipped");
  assert.equal(s.financial_aid, 1, "need-based only: the merit factor is left out");
  assert.ok(Math.abs(s.academic_environment! - 0.9) < 1e-9 && b.academic_environment === 0, `${s.academic_environment} ${b.academic_environment}`);
  assert.deepEqual(v.params.get("x"), {}, "a school with no data has no values at all");
  assert.equal(v.attributes.get("s")!.size, 0);
});

test("plan: the form path's weights, the logged weights without net cost or support, the private version", () => {
  const prefs = prefsOf({ importance: { support: "very", net_cost: "very", size: "very" }, sizes: ["under_2k"] }, ["first_gen"]);
  const schools = new Map([
    ["a", school("a", { avgNetPrice: 10000, undergrads: 1500, features: { support_first_gen: 1 } })],
    ["b", school("b", { avgNetPrice: 30000, undergrads: 20000, features: { support_first_gen: 0 } })],
  ]);
  const plan = planV2Scoring({ student: student(), schools, cardWeights: studentWeights([]), prefs, opportunities: new Map() });
  assert.equal(plan.path, "form");
  assert.equal(plan.version, SCORING_VERSION_V2_FORM_PRIVATE);
  assert.equal(isLearnableScoringVersion(plan.version), false);
  assert.ok(plan.weights.support! > 0 && plan.weights.net_cost! > 0);
  assert.ok(!("support" in plan.loggedWeights) && !("net_cost" in plan.loggedWeights));
  const full = plan.score(["a", "b"]);
  assert.ok(full.get("a")!.matchScore! > full.get("b")!.matchScore!);
  const logged = plan.loggedAttributes();
  for (const a of logged.values()) assert.ok(!("support_programs" in a) && !("net_price" in a));
  assert.equal(findSensitive({ w: plan.loggedWeights, a: [...logged.values()] }), null);
  // The logged score ignores the private parameters: changing the support picks changes nothing logged.
  const other = planV2Scoring({ student: student(), schools, cardWeights: studentWeights([]), prefs: prefsOf({ importance: { support: "very", net_cost: "very", size: "very" }, sizes: ["under_2k"] }, []), opportunities: new Map() });
  other.score(["a", "b"]);
  plan.score(["a", "b"]);
  assert.deepEqual([...plan.loggedMatch()], [...other.loggedMatch()]);
  assert.equal(other.version, SCORING_VERSION_V2_FORM);
});

test("plan: no form = the card-sort path, its own version", () => {
  const plan = planV2Scoring({ student: student(), schools: new Map([["a", school("a")]]), cardWeights: studentWeights([]), prefs: null, opportunities: new Map() });
  assert.equal(plan.path, "cards");
  assert.equal(plan.version, SCORING_VERSION_V2);
  assert.ok(plan.version.length <= 40 && SCORING_VERSION_V2_FORM_PRIVATE.length + "+learned".length <= 40, "fits the scoring_version check");
});
