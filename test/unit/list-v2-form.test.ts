import assert from "node:assert/strict";
import { test } from "node:test";
import { formAnswersToPreferences, parseFormAnswers, parsePrivateAnswers, preferenceWeights, type ListFormAnswers } from "../../src/lib/listV2Form.js";

// The student form -> preferences (lib/listV2Form.ts; spec "Student form", review form changes and defaults).

const form = (over: Partial<ListFormAnswers> = {}): ListFormAnswers => ({ version: 1, importance: {}, ...over });
const prefs = (f: ListFormAnswers, support: string[] = [], hasMajor = true) =>
  formAnswersToPreferences(f, { incomeBand: null, supportServices: support as never }, { hasMajor });

test("importance -> weight; unanswered: universal 0.5, taste 0", () => {
  const p = prefs(form({ importance: { size: "very", setting: "somewhat", safety: "dont_care", net_cost: "dealbreaker" }, sizes: ["under_2k"], settings: ["rural"] }));
  const w = preferenceWeights(p);
  // Slack: answered non-zero weights 1, 0.5, 1 average 0.8333.
  const avg = (1 + 0.5 + 1) / 3;
  assert.equal(w.size, Math.round((0.75 * 1 + 0.25 * avg) * 1e4) / 1e4);
  assert.equal(w.setting, Math.round((0.75 * 0.5 + 0.25 * avg) * 1e4) / 1e4);
  assert.equal(w.safety, 0, "Don't care stays 0 (no slack)");
  assert.equal(w.graduation, 0.5, "unanswered universal");
  assert.equal(w.culture, 0, "unanswered taste");
  assert.equal(p.params.net_cost.dealbreaker, true);
  assert.equal(p.params.size.dealbreaker, false);
});

test("a dealbreaker only where the spec allows one", () => {
  const p = prefs(form({ importance: { size: "dealbreaker", setting: "dealbreaker", location: "dealbreaker", program_availability: "dealbreaker" } }));
  assert.equal(p.params.size.dealbreaker, false);
  assert.equal(p.params.setting.dealbreaker, true);
  assert.equal(p.params.location.dealbreaker, true);
  assert.equal(p.params.program_availability.dealbreaker, true);
});

test("top-3 priorities are boosted x1.5 after the slack; ties broken when everything is Very", () => {
  const all = Object.fromEntries(["size", "setting", "culture", "housing", "safety", "graduation"].map((k) => [k, "very"])) as ListFormAnswers["importance"];
  const w = preferenceWeights(prefs(form({ importance: all, topPriorities: ["size", "safety"] })));
  assert.equal(w.size, 1.5);
  assert.equal(w.safety, 1.5);
  assert.equal(w.setting, 1);
});

test("uniform answers are flagged, not corrected", () => {
  const all = Object.fromEntries(["size", "setting", "culture", "housing", "safety", "graduation", "net_cost"].map((k) => [k, "very"])) as ListFormAnswers["importance"];
  const p = prefs(form({ importance: all }));
  assert.equal(p.uniform, true);
  assert.equal(preferenceWeights(p).size, 1, "weights left as given");
  assert.equal(prefs(form({ importance: { ...all, safety: "somewhat" } })).uniform, true, "6 of 7 the same is nearly all");
  assert.equal(prefs(form({ importance: { ...all, safety: "somewhat", size: "dont_care" } })).uniform, false);
  assert.equal(prefs(form({ importance: { size: "very" } })).uniform, false, "too few answers to call it uniform");
});

test("every option picked = Don't care", () => {
  const p = prefs(
    form({
      importance: { size: "very", setting: "very", housing: "very", location: "very", academic_flexibility: "very" },
      sizes: ["under_2k", "2k_5k", "5k_15k", "15k_30k", "30k_plus"],
      settings: ["big_city", "small_city", "suburb", "college_town", "rural"],
      housing: ["four_year_guarantee", "first_year_only", "off_campus_fine", "apartment_style"],
      places: ["northeast", "midwest", "south", "west"],
      flexibility: ["set_core", "some_requirements", "open_curriculum", "easy_switch"],
    })
  );
  const w = preferenceWeights(p);
  for (const k of ["size", "setting", "housing", "location", "academic_flexibility"] as const) assert.equal(w[k], 0, k);
});

test("follow-ups become targets: sizes and settings as option indexes, class size and culture on 0-1", () => {
  const p = prefs(
    form({
      importance: { size: "very", setting: "very", academic_environment: "very", culture: "somewhat" },
      sizes: ["2k_5k", "under_2k"],
      settings: ["rural"],
      classSize: ["mostly_under_20", "big_lectures_fine"],
      culture: { greek_life: "avoid", big_sports: "neutral" },
    })
  );
  assert.deepEqual(p.params.size.targets?.size, [0, 1]);
  assert.deepEqual(p.params.setting.targets?.setting, [4]);
  assert.deepEqual(p.params.academic_environment.targets?.class_size, [1], "big lectures fine adds no target");
  assert.deepEqual(p.params.academic_environment.only, ["class_size"], "honors only when asked");
  assert.deepEqual(p.params.culture.targets?.greek_life, [0]);
  assert.deepEqual(p.params.culture.targets?.athletics, [], "neutral: no target");
});

test("aid types pick the composite's factors; experiential picks the attributes; co-op not needed = Don't care", () => {
  const p = prefs(form({ importance: { financial_aid: "very", experiential_learning: "very", internships_coop: "very" }, aidTypes: ["need"], experiential: ["study_abroad"], work: ["not_needed"] }));
  assert.deepEqual(p.params.financial_aid.factors?.aid_strength, ["pct_need_met"]);
  assert.deepEqual(p.params.experiential_learning.only, ["study_abroad"]);
  assert.equal(preferenceWeights(p).internships_coop, 0);
});

test("no mapped major: the major parameters are 0; undecided raises flexibility unless Don't care", () => {
  const w = preferenceWeights(prefs(form({ importance: { academic_flexibility: "somewhat", program_quality: "very" }, undecided: true }), [], false));
  assert.equal(w.program_quality, 0);
  assert.equal(w.program_availability, 0);
  assert.equal(w.career_outcomes, 0);
  assert.ok(w.academic_flexibility > 0.5, `${w.academic_flexibility}`);
  const dc = preferenceWeights(prefs(form({ importance: { academic_flexibility: "dont_care" }, undecided: true }), [], false));
  assert.equal(dc.academic_flexibility, 0);
  const unanswered = preferenceWeights(prefs(form({ importance: { size: "very" }, undecided: true }), [], false));
  assert.equal(unanswered.academic_flexibility, 0.5, "taste 0 raised by 0.5");
});

test("support picks are private: they choose the factors and mark the run, never change a weight", () => {
  const f = form({ importance: { support: "very", size: "very" } });
  const a = prefs(f, ["first_gen", "tutoring"]);
  const b = prefs(f, []);
  assert.deepEqual(a.params.support.factors?.support_programs, ["support_first_gen", "support_tutoring"]);
  assert.equal(a.usesPrivateSupport, true);
  assert.equal(b.usesPrivateSupport, false);
  assert.deepEqual(preferenceWeights(a), preferenceWeights(b));
  assert.equal(prefs(form({ importance: { support: "dont_care" } }), ["first_gen"]).usesPrivateSupport, false, "weight 0: nothing private shaped it");
  assert.equal(prefs(f, ["first_gen", "disability", "tutoring", "mental_health", "career_coaching"]).usesPrivateSupport, false, "all picked: no selection");
});

test("budget only with the Net cost dealbreaker", () => {
  assert.equal(prefs(form({ importance: { net_cost: "dealbreaker" }, budgetMax: 15000 })).budgetMax, 15000);
  assert.equal(prefs(form({ importance: { net_cost: "very" }, budgetMax: 15000 })).budgetMax, null);
});

test("parse: a stored form with at least one importance answer; anything invalid is no form", () => {
  assert.equal(parseFormAnswers(null), null);
  assert.equal(parseFormAnswers({}), null);
  assert.equal(parseFormAnswers({ version: 1, importance: {} }), null, "no answer = no form (card-sort path)");
  assert.ok(parseFormAnswers({ version: 1, importance: { size: "very" } }));
  assert.equal(parseFormAnswers({ version: 2, importance: { size: "very" } }), null);
  assert.equal(parseFormAnswers({ version: 1, importance: { size: "maybe" } }), null);
  assert.equal(parseFormAnswers({ version: 1, importance: { size: "very" }, incomeBand: "0-30k" }), null, "a private answer in the ordinary jsonb is refused");
  assert.equal(parseFormAnswers({ version: 1, importance: { size: "very" }, culture: { arts_scene: "want" } }), null, "arts scene left the grid");
  assert.equal(parseFormAnswers({ version: 1, importance: { size: "very" }, aidTypes: ["work_study"] }), null, "work-study removed");
});

test("private answers: known values only", () => {
  assert.deepEqual(parsePrivateAnswers({ income_band: "0-30k", support_services: ["first_gen", "x", "first_gen"] }), { incomeBand: "0-30k", supportServices: ["first_gen"] });
  assert.deepEqual(parsePrivateAnswers({ income_band: "lots" }), { incomeBand: null, supportServices: [] });
  assert.deepEqual(parsePrivateAnswers(null), { incomeBand: null, supportServices: [] });
});
