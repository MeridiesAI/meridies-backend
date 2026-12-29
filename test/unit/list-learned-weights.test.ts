import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { env } from "../../src/env.js";
import { LEARNING_CONFIG } from "../../src/lib/listContract.js";
import {
  applyLearned,
  clearedCounselors,
  fitLogistic,
  isLearnableVersion,
  learnAll,
  learnedFromFit,
  learnedRows,
  loadLearnedWeights,
  PRIOR_WEIGHTS,
  resetLearnedWeightsForTest,
  sampleWeights,
  samplesFrom,
  type ChoiceRow,
  type ImpressionRow,
  type Sample,
} from "../../src/lib/listLearnedWeights.js";
import { statedFeatures, studentWeights, type CardRating } from "../../src/lib/listMatch.js";
import { planV2Scoring } from "../../src/lib/listV2Plan.js";
import { isLearnableScoringVersion, scoreV2, scoringVersionV2, type V2Student } from "../../src/lib/listV2Score.js";

// List builder v2 learning (lib/listLearnedWeights.ts): every guard proved on synthetic choice logs. No database, no
// network; the reads use a fake service client. Ids here are made up.

const cfg = LEARNING_CONFIG;

/** Deterministic PRNG (mulberry32), so every run sees the same synthetic logs. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Gen = { counselor: string; n: number; seed: number; rule?: (a: Record<string, number>) => number; known?: string[]; ageDays?: number; position?: number | null };

/**
 * n samples for one counselor. Each sample knows `known` features (default: greek_life, small_classes, graduation), with
 * uniform 0-1 values, and is kept with probability rule(attributes) (default 0.5: no signal).
 */
function gen({ counselor, n, seed, rule = () => 0.5, known = ["greek_life", "small_classes", "graduation"], ageDays = 0, position = null }: Gen): Sample[] {
  const r = rng(seed);
  return Array.from({ length: n }, () => {
    const attributes: Record<string, number> = {};
    for (const k of known) attributes[k] = r();
    return { counselorId: counselor, attributes, kept: r() < rule(attributes), position, ageDays };
  });
}
const likesGreek = (a: Record<string, number>) => (a.greek_life! > 0.5 ? 0.9 : 0.1);
const hatesGreek = (a: Record<string, number>) => (a.greek_life! > 0.5 ? 0.1 : 0.9);
const counselors = (count: number, n: number, rule?: Gen["rule"], seed = 1) =>
  Array.from({ length: count }, (_, i) => gen({ counselor: `c${i}`, n, seed: seed + i, rule })).flat();

// ---- Config ----

test("the gate is 10 counselors with 50 choices each, no firm count, k = 50, per-counselor 50", () => {
  assert.equal(cfg.globalGate.minCounselors, 10);
  assert.equal(cfg.globalGate.minChoicesPerCounselor, 50);
  assert.equal("minFirms" in cfg.globalGate, false);
  assert.equal(cfg.shrinkageK, 50);
  assert.equal(cfg.perCounselor.minChoices, 50);
  assert.equal(cfg.maxDeltaFromPrior, 0.2);
});

test("priors: universal 0.5, taste 0; net cost is never learnable", () => {
  assert.equal(PRIOR_WEIGHTS.small_classes, 0.5);
  assert.equal(PRIOR_WEIGHTS.greek_life, 0);
  assert.equal(PRIOR_WEIGHTS.graduation, 0.5);
  assert.equal("net_cost" in PRIOR_WEIGHTS, false);
});

// ---- Levels and the gate ----

test("gate unmet: no global level, nothing stored, so nothing can change a list", () => {
  const nine = learnAll(counselors(9, 60, likesGreek));
  assert.equal(nine.global, null, "9 counselors is not enough");
  const thin = learnAll(counselors(12, 49, likesGreek));
  assert.equal(thin.global, null, "49 choices each is not enough");
  assert.equal(thin.counselors.size, 0, "and nobody has their own weights");
  assert.deepEqual(learnedRows(thin, "00000000-0000-4000-8000-000000000000"), []);
});

test("gate met: a global level, and per-counselor levels for those with 50 of their own", () => {
  const r = learnAll([...counselors(10, 60, likesGreek), ...gen({ counselor: "small", n: 20, seed: 99 })]);
  assert.ok(r.global);
  assert.equal(r.qualifying, 10);
  assert.ok(r.global!.weights.greek_life! > 0, "learned that kept schools have Greek life");
  assert.equal(r.counselors.has("small"), false, "20 choices: no own weights");
  assert.equal(r.counselors.size, 10);
  const rows = learnedRows(r, "00000000-0000-4000-8000-000000000000");
  assert.equal(rows.filter((x) => x.scope === "global").length, 1);
  assert.equal(rows.filter((x) => x.scope === "counselor").length, 10);
});

test("per-counselor weights follow that counselor, on top of the global ones", () => {
  const r = learnAll([...counselors(10, 60, likesGreek), ...gen({ counselor: "contrary", n: 400, seed: 7, rule: hatesGreek })]);
  assert.ok(r.global!.weights.greek_life! > 0);
  assert.ok(r.counselors.get("contrary")!.weights.greek_life! < r.global!.weights.greek_life!);
});

// ---- Guards ----

test("shrinkage: the learned share is n/(n+50), so more counselors move a weight further", () => {
  const strong = { intercept: 0, coef: { greek_life: 40 }, evidence: { greek_life: 10_000 } };
  const loose = { ...cfg, maxDeltaFromPrior: 1 };
  const at10 = learnedFromFit(strong, PRIOR_WEIGHTS, 10, loose).greek_life!;
  const at50 = learnedFromFit(strong, PRIOR_WEIGHTS, 50, loose).greek_life!;
  const at100 = learnedFromFit(strong, PRIOR_WEIGHTS, 100, loose).greek_life!;
  // tanh(10) ~ 1, so the target is 1 and the weight is the share itself.
  assert.ok(Math.abs(at10 - 10 / 60) < 1e-3, `${at10}`);
  assert.ok(Math.abs(at50 - 0.5) < 1e-3, `${at50}`);
  assert.ok(Math.abs(at100 - 100 / 150) < 1e-3, `${at100}`);
  const r = learnAll(counselors(10, 60, likesGreek));
  assert.equal(r.global!.share, Number((10 / 60).toFixed(4)));
});

test("cap: however strong the signal, no weight moves more than 0.2 from the prior", () => {
  const huge = { intercept: 0, coef: { greek_life: 400, small_classes: -400 }, evidence: { greek_life: 1e6, small_classes: 1e6 } };
  const w = learnedFromFit(huge, PRIOR_WEIGHTS, 1e6);
  assert.ok(Math.abs(w.greek_life! - 0.2) < 1e-9);
  assert.ok(Math.abs(w.small_classes! - 0.3) < 1e-9);
  const r = learnAll(counselors(40, 200, likesGreek));
  for (const [k, v] of Object.entries(r.global!.weights)) assert.ok(Math.abs(v - PRIOR_WEIGHTS[k]!) <= 0.2 + 1e-9, k);
  // A per-counselor level, fitted on the global weights, is still held to the HAND-SET prior.
  for (const l of r.counselors.values()) for (const [k, v] of Object.entries(l.weights)) assert.ok(Math.abs(v - PRIOR_WEIGHTS[k]!) <= 0.2 + 1e-9, k);
});

test("a universal weight never goes below 0 (it can only help a match)", () => {
  const w = learnedFromFit({ intercept: 0, coef: { graduation: -400 }, evidence: { graduation: 1e6 } }, { ...PRIOR_WEIGHTS, graduation: 0.05 }, 1e6, { ...cfg, maxDeltaFromPrior: 1 });
  assert.equal(w.graduation, 0);
});

test("one counselor, one vote: a heavy user can't outvote ten others", () => {
  const heavy = gen({ counselor: "heavy", n: 3000, seed: 5, rule: hatesGreek });
  const others = counselors(10, 60, likesGreek, 100);
  const samples = [...heavy, ...others];
  const w = sampleWeights(samples);
  const sumOf = (id: string) => samples.reduce((s, x, i) => (x.counselorId === id ? s + w[i]! : s), 0);
  assert.ok(Math.abs(sumOf("heavy") - 1) < 1e-9);
  assert.ok(Math.abs(sumOf("c0") - 1) < 1e-9);
  const voted = fitLogistic(samples, w).coef.greek_life!;
  const unweighted = fitLogistic(samples, samples.map(() => 1)).coef.greek_life!;
  assert.ok(unweighted < 0, "counted by volume, the heavy user wins");
  assert.ok(voted > 0, "counted by counselor, the ten win");
});

test("per-feature evidence: a weight moves only on its own evidence", () => {
  // Greek life drives every choice; study_abroad is known on only 20 samples; residential never.
  const pool = counselors(12, 80, likesGreek).map((s, i) => ({ ...s, attributes: { ...s.attributes, ...(i < 20 ? { study_abroad: 0.9 } : {}) } }));
  const r = learnAll(pool);
  assert.ok(r.global!.weights.greek_life! > 0);
  assert.equal(r.global!.evidence.study_abroad, 20);
  assert.equal(r.global!.weights.study_abroad, undefined, "under 30 choices: stays at its prior");
  assert.equal(r.global!.weights.residential, undefined, "never seen: stays at its prior");
  // small_classes is known everywhere but carries no signal: it barely moves.
  assert.ok(Math.abs((r.global!.weights.small_classes ?? 0.5) - 0.5) < 0.05, `${r.global!.weights.small_classes}`);
  // A fit gives a feature with no known value exactly no coefficient.
  const fit = fitLogistic(pool, sampleWeights(pool));
  assert.equal(fit.coef.residential, 0);
});

test("time decay: older choices count less, so early habits fade", () => {
  const old = gen({ counselor: "c", n: 200, seed: 3, rule: hatesGreek, ageDays: 720 });
  const recent = gen({ counselor: "c", n: 200, seed: 4, rule: likesGreek, ageDays: 0 });
  const samples = [...old, ...recent];
  const w = sampleWeights(samples);
  assert.ok(Math.abs(w[0]! / w[200]! - Math.pow(0.5, 720 / cfg.halfLifeDays)) < 1e-9);
  assert.ok(fitLogistic(samples, w).coef.greek_life! > 0, "the recent habit wins");
  assert.ok(fitLogistic(samples, samples.map(() => 1)).coef.greek_life! < 1, "undecayed, the two cancel out");
  // Past maxAgeDays a choice is not read at all.
  const tooOld = samplesFrom(
    [{ student_id: "s", college_id: "x", action: "added", run_id: "r", position: 1, created_at: "2020-01-01T00:00:00Z" }],
    [{ run_id: "r", college_id: "x", position: 1, scoring_version: "v2-cards-2026-12", attributes: { greek_life: 1 } }],
    new Map([["s", "c"]]),
    new Date("2026-12-28T00:00:00Z")
  );
  assert.equal(tooOld.length, 0);
});

test("position bias: a keep at the top counts less; a removal counts in full", () => {
  const base = { counselorId: "c", attributes: {}, ageDays: 0 };
  const samples: Sample[] = [
    { ...base, kept: true, position: 1 },
    { ...base, kept: true, position: 5 },
    { ...base, kept: false, position: 1 },
    { ...base, kept: true, position: null },
  ];
  const w = sampleWeights(samples);
  const unit = w[3]!; // no position: no discount
  assert.ok(Math.abs(w[0]! / unit - 0.5) < 1e-9);
  assert.ok(Math.abs(w[1]! / unit - 5 / 6) < 1e-9);
  assert.ok(Math.abs(w[2]! / unit - 1) < 1e-9);
});

test("student first: learned weights only replace weights the student left at the default", () => {
  const defaults = { ...PRIOR_WEIGHTS, career_outcomes: 0, program_quality: 0 };
  const student = { ...defaults, greek_life: -0.8, small_classes: 0.5 };
  const learned = { greek_life: 0.2, small_classes: 0.7, athletics_culture: 0.15, career_outcomes: 0.6, net_cost: 0.9 };
  const { weights, applied } = applyLearned(student, defaults, learned, new Set(["greek_life"]));
  assert.equal(weights.greek_life, -0.8, "the student's own taste stands");
  assert.equal(weights.small_classes, 0.7, "a default the student left alone takes the learned weight");
  assert.equal(weights.athletics_culture, 0.15, "a neutral taste parameter takes the learned weight");
  assert.equal(weights.career_outcomes, 0, "a universal parameter off by default (no major) stays off");
  assert.equal("net_cost" in weights, false, "never a key that isn't learnable");
  assert.deepEqual(applied.sort(), ["athletics_culture", "small_classes"]);
  const none = applyLearned(student, defaults, {}, new Set());
  assert.deepEqual(none.weights, student);
  assert.deepEqual(none.applied, []);
});

// A card the student rated can land exactly on the default (ratings are centred on the student's own average), and it
// is still the student's say: "left at the default" means no rated card maps to the parameter, never "equals it".
const DEFAULTS = { ...PRIOR_WEIGHTS, career_outcomes: 0, program_quality: 0 };
const LEARNED_ALL = { undergrad_research: 0.7, greek_life: 0.2, athletics_culture: 0.15, coop_internships: 0.65, residential: -0.1 };
const fromCards = (ratings: CardRating[]) => ({ ...DEFAULTS, ...studentWeights(ratings) });

test("student first: every card rated the same (all signals 0) is still the student's say", () => {
  const ratings: CardRating[] = [
    { cardKey: "research", rating: "good" },
    { cardKey: "greek", rating: "good" },
    { cardKey: "sports", rating: "good" },
  ];
  const own = fromCards(ratings);
  assert.equal(own.undergrad_research, DEFAULTS.undergrad_research, "lands exactly on the universal default");
  assert.equal(own.greek_life, 0, "lands exactly on the taste default");
  const { weights, applied } = applyLearned(own, DEFAULTS, LEARNED_ALL, statedFeatures(ratings));
  assert.equal(weights.undergrad_research, own.undergrad_research);
  assert.equal(weights.greek_life, 0);
  assert.equal(weights.athletics_culture, 0);
  assert.deepEqual(applied.sort(), ["coop_internships", "residential"], "only parameters no card mentions take a learned weight");
});

test("student first: a card rated at the student's own average is still the student's say", () => {
  const ratings: CardRating[] = [
    { cardKey: "research", rating: "love" },
    { cardKey: "greek", rating: "okay" },
    { cardKey: "sports", rating: "really-bad" },
  ];
  const own = fromCards(ratings);
  assert.equal(own.greek_life, 0, "okay is this student's average: signal 0");
  const { weights, applied } = applyLearned(own, DEFAULTS, LEARNED_ALL, statedFeatures(ratings));
  assert.equal(weights.greek_life, 0);
  assert.equal(applied.includes("greek_life"), false);
});

test("student first: cards that cancel out on one parameter are still the student's say", () => {
  // CARD_FEATURE_MAP maps one card per feature today, so two cards can't cancel yet; the guard is the stated set, so it
  // holds whatever value the cards net out to.
  const own = { ...DEFAULTS };
  const { weights, applied } = applyLearned(own, DEFAULTS, LEARNED_ALL, new Set(["athletics_culture", "undergrad_research"]));
  assert.equal(weights.athletics_culture, 0);
  assert.equal(weights.undergrad_research, DEFAULTS.undergrad_research);
  assert.deepEqual(applied.sort(), ["coop_internships", "greek_life", "residential"]);
  assert.deepEqual([...statedFeatures([{ cardKey: "unmapped-card", rating: "love" }])], [], "a card mapped to no feature states nothing");
});

// The route's wiring (POST /colleges/list-builder, v2 branch) is lib/listV2Plan.ts planV2Scoring (card path here; the
// form path is in list-v2-form-score.test.ts): learned weights reach the full score and the logged score, the logged
// weights hold them (never net cost), and the version says "+learned" only on change.
const v2RunWeights = (o: { match: { weights: ReturnType<typeof studentWeights>; stated: ReadonlySet<string> } | null; student: V2Student; learned: Parameters<typeof planV2Scoring>[0]["learned"] }) =>
  planV2Scoring({ student: o.student, schools: new Map(), cardWeights: o.match?.weights ?? studentWeights([]), cardStated: o.match?.stated ?? null, prefs: null, opportunities: new Map(), learned: o.learned });
const NO_FORM: V2Student = { majors: [], incomeBand: null, homeState: null };
const PRIVATE: V2Student = { ...NO_FORM, incomeBand: "0-30k" };
const NO_CARDS = { weights: studentWeights([]), stated: statedFeatures([]) };
const GLOBAL = { level: "global" as const, weights: { greek_life: 0.2, graduation: 0.6, career_outcomes: 0.6 } };

test("route wiring: a no-form v2 student gets the learned weights, logged as +learned", () => {
  const run = v2RunWeights({ match: NO_CARDS, student: NO_FORM, learned: GLOBAL });
  assert.equal(run.version, "v2-cards-2026-12+learned");
  assert.equal(run.weights.greek_life, 0.2);
  assert.equal(run.weights.graduation, 0.6);
  assert.equal(run.weights.career_outcomes, 0, "no major: career outcomes stays off");
  assert.equal(run.loggedWeights.greek_life, 0.2, "the logged weights are the learned ones");
  assert.equal(run.loggedWeights.graduation, 0.6);
  assert.equal("net_cost" in run.loggedWeights, false, "net cost is never logged");
  assert.equal(run.weights.net_cost, 0.5, "...but still scores the shown list");
  assert.deepEqual(run.applied.sort(), ["graduation", "greek_life"]);

  // Both the full score and the logged score move with the learned weight.
  const values = new Map([["a", { greek_life: 1, graduation: 0.5, net_cost: 0.5 }], ["b", { greek_life: 0, graduation: 0.5, net_cost: 0.5 }]]);
  const none = new Map();
  const plain = v2RunWeights({ match: NO_CARDS, student: NO_FORM, learned: null });
  const full = scoreV2(run.weights, values, none, ["a", "b"]);
  const logged = scoreV2(run.loggedWeights, values, none, ["a", "b"]);
  const fullPlain = scoreV2(plain.weights, values, none, ["a", "b"]);
  assert.ok(full.get("a")!.matchScore! > full.get("b")!.matchScore!, "full score: the learned taste ranks a first");
  assert.ok(logged.get("a")!.matchScore! > logged.get("b")!.matchScore!, "logged score too");
  assert.equal(fullPlain.get("a")!.matchScore, fullPlain.get("b")!.matchScore, "without learning the two tie");
});

test("route wiring: a +private student is logged +learned+private, so the run is still never learned from", () => {
  const run = v2RunWeights({ match: NO_CARDS, student: PRIVATE, learned: GLOBAL });
  assert.equal(run.version, "v2-cards-2026-12+learned+private");
  assert.equal(isLearnableScoringVersion(run.version), false);
});

test("route wiring: +learned only when something changed", () => {
  assert.equal(v2RunWeights({ match: NO_CARDS, student: NO_FORM, learned: null }).version, "v2-cards-2026-12", "flag off / no row");
  const ratings: CardRating[] = [{ cardKey: "greek", rating: "love" }, { cardKey: "research", rating: "bad" }];
  const stated = { weights: studentWeights(ratings), stated: statedFeatures(ratings) };
  const onlyStated = { level: "counselor" as const, weights: { greek_life: -0.2 } };
  const r = v2RunWeights({ match: stated, student: NO_FORM, learned: onlyStated });
  assert.equal(r.version, "v2-cards-2026-12", "the only learned weight is one the student stated: nothing changed");
  assert.deepEqual(r.applied, []);
  assert.equal(v2RunWeights({ match: null, student: NO_FORM, learned: GLOBAL }).version, "v2-cards-2026-12", "match unread: no learning");
  const same = { level: "global" as const, weights: { graduation: 0.5 } };
  assert.equal(v2RunWeights({ match: NO_CARDS, student: NO_FORM, learned: same }).version, "v2-cards-2026-12", "a learned value equal to the prior changes nothing");
});

// ---- What is learned from ----

const CHOICE = (over: Partial<ChoiceRow> = {}): ChoiceRow => ({ student_id: "s1", college_id: "x1", action: "added", run_id: "r1", position: 2, created_at: "2026-12-20T00:00:00Z", ...over });
const IMP = (over: Partial<ImpressionRow> = {}): ImpressionRow => ({ run_id: "r1", college_id: "x1", position: 2, scoring_version: "v2-cards-2026-12", attributes: { greek_life: 0.8, net_cost: 0.3 }, ...over });
const NOW = new Date("2026-12-28T00:00:00Z");
const MAP = new Map([["s1", "c1"]]);

test("samples: a learnable v2 run's choice becomes one sample; net cost is never read", () => {
  const s = samplesFrom([CHOICE()], [IMP()], MAP, NOW);
  assert.equal(s.length, 1);
  assert.equal(s[0]!.kept, true);
  assert.equal(s[0]!.counselorId, "c1");
  assert.equal(s[0]!.attributes.greek_life, 0.8);
  assert.equal("net_cost" in s[0]!.attributes, false);
});

test("samples skip +private runs, v1 runs, unlinked choices and excluded or unknown counselors", () => {
  assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: "v2-cards-2026-12+private" })], MAP, NOW).length, 0);
  assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: "v2-cards-2026-12+learned+private" })], MAP, NOW).length, 0);
  assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: "v1-cards-2026-12" })], MAP, NOW).length, 0);
  assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: null })], MAP, NOW).length, 0);
  assert.equal(samplesFrom([CHOICE({ run_id: null })], [IMP()], MAP, NOW).length, 0);
  assert.equal(samplesFrom([CHOICE()], [IMP()], new Map(), NOW).length, 0, "excluded counselor (cleared map leaves them out)");
  assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: "v2-cards-2026-12+learned" })], MAP, NOW).length, 1);
  assert.equal(isLearnableVersion("v2-cards-2026-12"), true);
  assert.equal(isLearnableVersion("v2-cards-2026-12+private"), false);
});

test("samples: only card-path runs are learned from; form runs (their weights mean something else) are not, yet", () => {
  for (const v of ["v2-form-2026-12", "v2-form-2026-12+learned", "v2-form-2026-12+private", "v2-form-2026-12+learned+private"]) {
    assert.equal(isLearnableVersion(v), false, v);
    assert.equal(samplesFrom([CHOICE()], [IMP({ scoring_version: v })], MAP, NOW).length, 0, v);
  }
  assert.equal(isLearnableVersion("v2-official-2026-12"), false, "phase 2's version (before program availability) is not read");
  assert.equal(isLearnableVersion("v2-cards-2026-12+learned"), true);
});

test("samples: the newest choice per run and school wins (added then removed counts once, as removed)", () => {
  const s = samplesFrom([CHOICE(), CHOICE({ action: "removed", created_at: "2026-12-21T00:00:00Z" })], [IMP()], MAP, NOW);
  assert.equal(s.length, 1);
  assert.equal(s[0]!.kept, false);
  const rec = samplesFrom([CHOICE({ action: "recommended" })], [IMP()], MAP, NOW);
  assert.equal(rec[0]!.kept, true, "a counselor's Recommend counts as kept");
});

test("scoring versions: +learned before +private, which stays last and unlearnable", () => {
  assert.equal(scoringVersionV2({ learned: false, privateIncome: false }), "v2-cards-2026-12");
  assert.equal(scoringVersionV2({ learned: true, privateIncome: true }), "v2-cards-2026-12+learned+private");
  assert.equal(isLearnableScoringVersion(scoringVersionV2({ learned: true, privateIncome: true })), false);
  assert.ok(scoringVersionV2({ learned: true, privateIncome: true }).length <= 40, "fits the column check");
  assert.equal(scoringVersionV2({ path: "form", learned: true, privateIncome: false, privateSupport: true }), "v2-form-2026-12+learned+private");
  assert.equal(scoringVersionV2({ path: "form", learned: false, privateIncome: false }), "v2-form-2026-12");
  assert.ok(scoringVersionV2({ path: "form", learned: true, privateIncome: true }).length <= 40, "fits the column check");
});

test("stored rows carry no sensitive key", () => {
  const rows = learnedRows(learnAll(counselors(10, 60, likesGreek)), "00000000-0000-4000-8000-000000000000");
  const text = JSON.stringify(rows);
  for (const k of ["income", "support_services", "supportServices", "net_cost"]) assert.equal(text.includes(k), false, k);
});

// ---- Reads (fake service client) ----

type Answer = { data: unknown; error: unknown };

/** A chainable stand-in for the supabase-js builder: every call returns itself, and awaiting it gives `answer(table)`. */
function fakeSvc(answer: (table: string, calls: string[]) => Answer) {
  let reads = 0;
  const client = {
    from(table: string) {
      const calls: string[] = [];
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "or", "order", "limit", "not", "gte", "range", "neq", "delete", "insert"]) {
        q[m] = (...args: unknown[]) => {
          calls.push(`${m}:${JSON.stringify(args)}`);
          return q;
        };
      }
      q.maybeSingle = () => {
        reads++;
        return Promise.resolve(answer(table, calls));
      };
      q.then = (ok: (v: Answer) => unknown, bad: (e: unknown) => unknown) => {
        reads++;
        return Promise.resolve(answer(table, calls)).then(ok, bad);
      };
      return q;
    },
  };
  return { client: client as never, reads: () => reads };
}

const log = { warn: () => {} };
const setLearned = (v: "true" | "false") => ((env as Record<string, unknown>).LIST_LEARNED_WEIGHTS = v);

beforeEach(() => {
  resetLearnedWeightsForTest();
  setLearned("true");
});

test("read path: off by default, and off means no read at all", async () => {
  setLearned("false");
  const svc = fakeSvc(() => ({ data: null, error: null }));
  assert.equal(await loadLearnedWeights(svc.client, "s1", log), null);
  assert.equal(svc.reads(), 0);
});

test("read path: the counselor's own row beats the global one; nothing stored means null", async () => {
  const rows = [
    { scope: "global", counselor_id: null, weights: { greek_life: 0.1 }, config_version: cfg.version },
    { scope: "counselor", counselor_id: "c1", weights: { greek_life: -0.1, net_cost: 0.9, bogus: 1 }, config_version: cfg.version },
  ];
  const svc = fakeSvc((t) => (t === "profiles" ? { data: { counselor_id: "c1" }, error: null } : { data: rows, error: null }));
  assert.deepEqual(await loadLearnedWeights(svc.client, "s1", log), { level: "counselor", weights: { greek_life: -0.1 } });
  const globalOnly = fakeSvc((t) => (t === "profiles" ? { data: { counselor_id: "c2" }, error: null } : { data: [rows[0]], error: null }));
  assert.deepEqual(await loadLearnedWeights(globalOnly.client, "s1", log), { level: "global", weights: { greek_life: 0.1 } });
  const empty = fakeSvc((t) => (t === "profiles" ? { data: { counselor_id: "c1" }, error: null } : { data: [], error: null }));
  assert.equal(await loadLearnedWeights(empty.client, "s1", log), null, "gate unmet: nothing stored, nothing changes");
  const stale = fakeSvc((t) => (t === "profiles" ? { data: { counselor_id: "c1" }, error: null } : { data: [{ ...rows[0], config_version: "old" }], error: null }));
  assert.equal(await loadLearnedWeights(stale.client, "s1", log), null, "rows of another config version are ignored");
});

test("read path: a missing table or an error is null and never throws; missing pauses the reads", async () => {
  let warned = 0;
  const l = { warn: () => void warned++ };
  const missing = fakeSvc((t) => (t === "profiles" ? { data: { counselor_id: "c1" }, error: null } : { data: null, error: { code: "42P01" } }));
  assert.equal(await loadLearnedWeights(missing.client, "s1", l, 1_000), null);
  const before = missing.reads();
  assert.equal(await loadLearnedWeights(missing.client, "s1", l, 2_000), null);
  assert.equal(missing.reads(), before, "paused: no read");
  resetLearnedWeightsForTest();
  const broken = fakeSvc(() => ({ data: null, error: { code: "57014" } }));
  assert.equal(await loadLearnedWeights(broken.client, "s1", l), null);
  assert.equal(warned, 2);
});

test("the job leaves out students whose counselor is unapproved, or whose counselor or firm is excluded or unreadable", async () => {
  const svc = fakeSvc((table, calls) => {
    const sel = calls.find((c) => c.startsWith("select:")) ?? "";
    if (table === "profiles" && sel.includes("counselor_id")) {
      return { data: [ { id: "s1", counselor_id: "c1" }, { id: "s2", counselor_id: "c2" }, { id: "s3", counselor_id: "c3" }, { id: "s4", counselor_id: "c4" }, { id: "s5", counselor_id: null }, { id: "s6", counselor_id: "c6" } ], error: null };
    }
    if (table === "profiles") {
      const ok = { role: "counselor", counselor_approved_at: "2026-10-01T00:00:00Z" };
      return { data: [ { id: "c1", ...ok, firm_id: null, exclude_from_learning: false }, { id: "c2", ...ok, firm_id: null, exclude_from_learning: true }, { id: "c3", ...ok, firm_id: "f1", exclude_from_learning: false }, { id: "c4", ...ok, firm_id: "f2", exclude_from_learning: false }, { id: "c6", role: "counselor", counselor_approved_at: null, firm_id: null, exclude_from_learning: false } ], error: null };
    }
    if (table === "firms") return { data: [ { id: "f1", exclude_from_learning: true } ], error: null };
    return { data: [], error: null };
  });
  const map = await clearedCounselors(svc.client, ["s1", "s2", "s3", "s4", "s5", "s6"]);
  assert.deepEqual([...map], [["s1", "c1"]], "c2 flagged, c3's firm flagged, c4's firm unreadable, s5 no counselor, c6 not approved");
});
