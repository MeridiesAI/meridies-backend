import assert from "node:assert/strict";
import { test } from "node:test";
import { CORE_FEATURE_KEYS } from "../../src/lib/listContract.js";
import { studentWeights } from "../../src/lib/listMatch.js";
import { findSensitive } from "../../src/lib/listPrivacy.js";
import {
  loggedAttributes,
  netPriceFor,
  parameterScore,
  percentileRank,
  scoreV2,
  SCORING_VERSION_V2,
  SCORING_VERSION_V2_PRIVATE,
  usesPrivateIncome,
  isLearnableScoringVersion,
  v2Values,
  v2Weights,
  type V2School,
  type V2Student,
} from "../../src/lib/listV2Score.js";

// List builder v2 scoring (lib/listV2Score.ts; spec steps 2-4, must-fix 3 and 7).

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

test("thin data can't win: one perfect parameter scores below ten good ones", () => {
  const one = parameterScore({ a: 1 }, { a: 1 })!;
  const keys = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const ten = parameterScore(Object.fromEntries(keys.map((k) => [k, 1])), Object.fromEntries(keys.map((k) => [k, 0.8])))!;
  assert.ok(one < ten, `${one} < ${ten}`);
  assert.equal(Math.round(one * 1000) / 1000, 0.667);
  assert.equal(ten, 0.75);
});

test("unknown parameters are skipped, never 0; nothing known is null", () => {
  assert.equal(parameterScore({ a: 1, b: 1 }, { a: 0.5 }), 0.5);
  assert.equal(parameterScore({ a: 1 }, {}), null);
  assert.equal(parameterScore({ a: 0 }, { a: 1 }), null, "a zero weight says nothing");
});

test("a negative (taste) weight prefers the absence", () => {
  assert.ok(parameterScore({ greek_life: -1 }, { greek_life: 0 })! > parameterScore({ greek_life: -1 }, { greek_life: 1 })!);
});

test("percentile rank: mid-ranks, ties shared, a lone value 0.5, unknowns left out", () => {
  const p = percentileRank(new Map<string, number | null>([["a", 10], ["b", 20], ["c", 20], ["d", 30], ["e", null]]));
  assert.deepEqual([p.get("a"), p.get("b"), p.get("c"), p.get("d")], [0, 0.5, 0.5, 1]);
  assert.equal(p.has("e"), false);
  assert.equal(percentileRank(new Map([["x", 5]])).get("x"), 0.5);
});

test("net cost: the student's income range, else the average; publics only in state", () => {
  const priv = school("p", { netPriceByIncome: { "0-30000": 9000 }, avgNetPrice: 30000 });
  assert.equal(netPriceFor(student({ incomeBand: "0-30k" }), priv), 9000);
  assert.equal(netPriceFor(student({ incomeBand: "prefer_not" }), priv), 30000);
  assert.equal(netPriceFor(student(), priv), 30000);
  const pub = school("u", { control: "public", state: "CA", avgNetPrice: 15000 });
  assert.equal(netPriceFor(student({ homeState: "CA" }), pub), 15000);
  assert.equal(netPriceFor(student({ homeState: "NY" }), pub), null, "out of state: unknown");
  assert.equal(netPriceFor(student(), pub), null, "home state unknown: unknown");
});

test("values: cheaper is better, graduation as published, program quality by the major's share", () => {
  const s = student({ majors: [["1107"]], homeState: "MA" });
  const a = school("a", { avgNetPrice: 10000, gradRate: 0.9, retention: 0.96, programs: new Map([["1107", { awards: 300, earnings: 90000 }], ["2601", { awards: 700, earnings: 50000 }]]) });
  const b = school("b", { avgNetPrice: 40000, gradRate: 0.6, retention: null, programs: new Map([["1107", { awards: 50, earnings: 70000 }], ["2601", { awards: 50, earnings: 45000 }]]) });
  const c = school("c", { avgNetPrice: 20000, programs: new Map([["2601", { awards: 500, earnings: null }]]) });
  const v = v2Values(s, [a, b, c]);
  assert.equal(v.get("a")!.net_cost, 1);
  assert.equal(v.get("b")!.net_cost, 0);
  assert.ok(Math.abs(v.get("a")!.graduation! - 0.93) < 1e-9);
  assert.equal(v.get("b")!.graduation, 0.6);
  assert.equal(v.get("c")!.graduation, undefined);
  // CS share: a 0.3, b 0.5, c 0 → b best.
  assert.ok(v.get("b")!.program_quality! > v.get("a")!.program_quality!);
  assert.equal(v.get("c")!.program_quality, 0);
  assert.equal(v.get("a")!.career_outcomes, 1);
  assert.equal(v.get("c")!.career_outcomes, undefined, "hidden earnings are skipped");
});

test("weights: the card sort's core weights, the official parameters universal, majors only when mapped", () => {
  const core = studentWeights([]);
  const w = v2Weights(core, student());
  assert.equal(w.net_cost, 0.5);
  assert.equal(w.graduation, 0.5);
  assert.equal(w.program_quality, 0);
  assert.equal(v2Weights(core, student({ majors: [["1107"]] })).program_quality, 0.5);
  for (const k of CORE_FEATURE_KEYS) assert.equal(w[k], core[k]);
  assert.equal(findSensitive(w), null, "the weights carry no answer names");
});

test("scores: both halves percentile-ranked, then 50/50; one missing uses the other", () => {
  const values = new Map([
    ["a", { graduation: 0.9 }],
    ["b", { graduation: 0.5 }],
    ["c", {}],
  ]);
  const opps = new Map([
    ["a", { raw: 0.1, top: [] }],
    ["b", { raw: 0.9, top: [] }],
    ["c", { raw: 0.5, top: [] }],
  ]);
  const s = scoreV2({ graduation: 1 }, values, opps, ["a", "b", "c"]);
  assert.equal(s.get("a")!.matchScore, 0.5, "best parameters (1), worst programs (0)");
  assert.equal(s.get("b")!.matchScore, 0.5);
  assert.equal(s.get("c")!.matchScore, 0.5, "no parameters: the opportunity percentile alone");
  assert.equal(s.get("c")!.coreScore, null);
});

test("logged attributes leave out net cost", () => {
  assert.deepEqual(loggedAttributes({ net_cost: 0.2, graduation: 0.81234, small_classes: undefined }), { graduation: 0.8123 });
});

test("program strength uses the school's total degrees when the loader gives it (only the student's groups are read)", () => {
  const st: V2Student = { majors: [["1107"]], incomeBand: null, homeState: null };
  const a = school("a", { programs: new Map([["1107", { awards: 300, earnings: null }]]), totalAwards: 1000 });
  const b = school("b", { programs: new Map(), totalAwards: 500 });
  const c = school("c", { programs: new Map(), totalAwards: null });
  const v = v2Values(st, [a, b, c]);
  assert.ok(v.get("a")!.program_quality! > v.get("b")!.program_quality!, "30% of degrees beats 0%");
  assert.notEqual(v.get("b")!.program_quality, undefined, "has data, not the major: known (lowest)");
  assert.equal(v.get("c")!.program_quality, undefined, "no program data: unknown");
});

test("a run priced by the student's private income range is logged under a version learning skips", () => {
  assert.equal(usesPrivateIncome({ incomeBand: "0-30k" }), true);
  assert.equal(usesPrivateIncome({ incomeBand: "prefer_not" }), false, "the published average priced it");
  assert.equal(usesPrivateIncome({ incomeBand: null }), false);
  assert.equal(usesPrivateIncome({ incomeBand: "toString" }), false);
  assert.ok(SCORING_VERSION_V2_PRIVATE.endsWith("+private") && SCORING_VERSION_V2_PRIVATE.startsWith(SCORING_VERSION_V2));
  assert.ok(SCORING_VERSION_V2_PRIVATE.length <= 40, "fits the scoring_version check");
  assert.equal(isLearnableScoringVersion(SCORING_VERSION_V2), true);
  assert.equal(isLearnableScoringVersion(SCORING_VERSION_V2_PRIVATE), false);
  assert.equal(isLearnableScoringVersion(null), false);
});
