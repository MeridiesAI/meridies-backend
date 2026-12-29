import assert from "node:assert/strict";
import { test } from "node:test";
import { learningCriteria } from "../../src/lib/listLearning.js";
import { hideLabels, studentsSeeLabels } from "../../src/lib/listV2Labels.js";
import { AVG_NET_PRICE_KEY, planV2Scoring } from "../../src/lib/listV2Plan.js";
import type { V2School } from "../../src/lib/listV2Score.js";
import { counselorNoteBody, listFormBody, privateAnswersBody } from "../../src/routes/listForm.js";

// List builder v2, phase 3: the labels switch, the logged per-band counts and average net cost, the route bodies.

const criteria = { majors: ["Computer Science"], sizes: [], settings: [], testOptional: null, miles: 500, origin: null, aid: "No preference", diversity: "No preference" } as never;

test("hideLabels: one list, best match first, no fit or odds label", () => {
  const tiers = [
    { fit: "reach", heading: "Reach", total: 9, schools: [{ name: "B", matchScore: 0.4, fit: "reach", oddsLabel: null, collegeId: "b" }] },
    { fit: "likely", heading: "Safety", total: 7, schools: [{ name: "A", matchScore: 0.9, fit: "likely", oddsLabel: null, collegeId: "a" }, { name: "C", fit: "likely", collegeId: "c" }] },
  ];
  const out = hideLabels(tiers);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.fit, null);
  assert.equal(out[0]!.total, 3, "the band totals are not told");
  assert.deepEqual(out[0]!.schools.map((s) => s.name), ["A", "B", "C"]);
  for (const s of out[0]!.schools) {
    assert.ok(!("fit" in s));
    assert.ok(!("oddsLabel" in s));
  }
});

test("studentsSeeLabels: the student's counselor's switch; hidden on anything else", async () => {
  const svc = (rows: Record<string, unknown>, fail = false) =>
    ({
      from: () => ({
        select: () => ({
          eq: (_c: string, id: string) => ({
            maybeSingle: async () => (fail ? { data: null, error: { code: "42703" } } : { data: rows[id] ?? null, error: null }),
          }),
        }),
      }),
    }) as never;
  const log = { warn: () => {} };
  assert.equal(await studentsSeeLabels(svc({ s: { counselor_id: "c" }, c: { list_labels_for_students: true } }), "s", log), true);
  assert.equal(await studentsSeeLabels(svc({ s: { counselor_id: "c" }, c: { list_labels_for_students: false } }), "s", log), false);
  assert.equal(await studentsSeeLabels(svc({ s: { counselor_id: null } }), "s", log), false);
  assert.equal(await studentsSeeLabels(svc({}, true), "s", log), false, "a missing column: hidden");
  assert.equal(await studentsSeeLabels(null, "s", log), false);
});

test("v2's quotas log the real per-band counts; v1 keeps perTier", () => {
  const v2 = learningCriteria(criteria, [], { offset: 4, perTier: 4, excluded: [], perBand: { reach: 4, target: 5, likely: 4 } });
  assert.deepEqual(v2.perBand, { reach: 4, target: 5, likely: 4 });
  assert.equal(v2.perTier, null);
  const v1 = learningCriteria(criteria, [], { offset: 0, perTier: 4, excluded: [] });
  assert.equal(v1.perTier, 4);
  assert.ok(!("perBand" in v1));
});

test("the published-average net cost is logged, the same with or without the private income range", () => {
  const school = (id: string, avg: number, low: number): V2School => ({
    collegeId: id, control: "private", state: "MA", netPriceByIncome: { "0-30000": low }, avgNetPrice: avg, gradRate: 0.8, retention: 0.9,
    programs: new Map(), core: {},
  });
  const schools = new Map([["a", school("a", 30000, 5000)], ["b", school("b", 20000, 25000)]]);
  const run = (incomeBand: string | null) => {
    const plan = planV2Scoring({ student: { majors: [], incomeBand, homeState: "MA" }, schools, cardWeights: {}, prefs: null, opportunities: new Map() });
    plan.score(["a", "b"]);
    return plan.loggedAttributes();
  };
  const withRange = run("0-30k");
  const without = run(null);
  assert.equal(withRange.get("b")![AVG_NET_PRICE_KEY], 1, "b has the lower published average");
  assert.equal(withRange.get("a")![AVG_NET_PRICE_KEY], 0);
  assert.deepEqual(withRange, without);
  for (const a of withRange.values()) assert.ok(!("net_price" in a) && !("net_cost" in a));
});

test("route bodies: the form refuses private answers; private answers are closed lists; a note's value needs its attribute", () => {
  assert.ok(listFormBody.safeParse({ answers: { version: 1, importance: { size: "very" } }, homeState: "CA" }).success);
  assert.ok(!listFormBody.safeParse({ answers: { version: 1, incomeBand: "0-30k" } }).success, "an income range is never an ordinary answer");
  assert.ok(!listFormBody.safeParse({ answers: { version: 1, supportServices: ["disability"] } }).success);
  assert.ok(!listFormBody.safeParse({ answers: { version: 1 }, homeState: "California" }).success);
  assert.ok(privateAnswersBody.safeParse({ incomeBand: "30-48k", supportServices: ["first_gen", "tutoring"] }).success);
  assert.ok(privateAnswersBody.safeParse({ incomeBand: null, supportServices: [] }).success);
  assert.ok(!privateAnswersBody.safeParse({ incomeBand: "52000", supportServices: [] }).success, "ranges only, never a figure");
  assert.ok(!privateAnswersBody.safeParse({ incomeBand: null, supportServices: ["therapy"] }).success);
  assert.ok(counselorNoteBody.safeParse({ tag: "great_aid", note: "Generous aid." }).success);
  assert.ok(counselorNoteBody.safeParse({ tag: "other", note: "Tiny classes.", featureKey: "small_classes", value: 0.9 }).success);
  assert.ok(!counselorNoteBody.safeParse({ tag: "other", note: "x", featureKey: "small_classes" }).success);
  assert.ok(!counselorNoteBody.safeParse({ tag: "other", note: "x", featureKey: "prestige", value: 1 }).success);
  assert.ok(!counselorNoteBody.safeParse({ tag: "other", note: "x".repeat(501) }).success);
  assert.ok(!counselorNoteBody.safeParse({ tag: "prestige", note: "x" }).success);
});
