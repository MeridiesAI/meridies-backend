import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECKS, runDiff, type CheckCtx } from "../../evals/list/checks.js";
import { SCHOOLS } from "../../evals/list/fixture.js";
import { PERSONAS } from "../../evals/list/personas.js";
import { runV2 } from "../../evals/list/pipeline.js";
import { evaluate } from "../../evals/list/run.js";

// The list builder v2 evals (evals/list, `npm run eval:list`): no hard check fails, and each check can actually fail.

const check = (id: string) => CHECKS.find((c) => c.id === id)!;
const persona = (id: string) => PERSONAS.find((p) => p.id === id)!;
const ctxFor = (id: string): CheckCtx => ({ persona: persona(id), catalog: SCHOOLS, run: runV2(persona(id), SCHOOLS) });

test("the eval has no hard failures, and its known gaps are listed as expected fails", () => {
  const { results } = evaluate();
  assert.deepEqual(results.filter((r) => r.status === "fail"), []);
  assert.ok(results.filter((r) => r.status === "xfail").every((r) => r.reason));
  assert.ok(results.length >= PERSONAS.length * CHECKS.length);
});

test("the fixture is synthetic, varied and deterministic", () => {
  assert.ok(SCHOOLS.length >= 60 && SCHOOLS.length <= 80);
  const admits = SCHOOLS.map((s) => s.list.admit).filter((a): a is number => a != null);
  assert.ok(Math.min(...admits) <= 4 && Math.max(...admits) >= 95);
  assert.ok(SCHOOLS.some((s) => s.programs === null) && SCHOOLS.some((s) => s.list.admit === null));
  assert.equal(new Set(SCHOOLS.map((s) => s.list.collegeId)).size, SCHOOLS.length);
  assert.ok(PERSONAS.length >= 12 && PERSONAS.length <= 24);
  assert.ok(PERSONAS.filter((p) => p.form).length >= 5, "form personas for the 17-parameter checks");
});

test("under-25-never-safe fails when a selective school is banded likely", () => {
  const ctx = ctxFor("strong-stem");
  const i = ctx.run.picks.findIndex((p) => (p.school.admit ?? 100) < 25);
  ctx.run.picks[i] = { ...ctx.run.picks[i]!, fit: "likely" };
  assert.equal(check("under-25-never-safe").run(ctx).status, "fail");
});

test("unknown-kept fails when a not-verified school is dropped", () => {
  const ctx = ctxFor("average");
  const before = ctx.run.picks.length;
  ctx.run.picks = ctx.run.picks.filter((p) => !p.notVerified?.length);
  assert.ok(ctx.run.picks.length < before);
  assert.equal(check("unknown-kept").run(ctx).status, "fail");
});

test("dealbreakers-respected fails on a school outside the region", () => {
  const ctx = ctxFor("strict-region");
  const far = SCHOOLS.find((s) => ["CA", "OR", "WA"].includes(s.list.state ?? ""))!;
  ctx.run.picks.push({ school: far.list, miles: 1800, odds: 50, fit: "target", notVerified: [] });
  assert.equal(check("dealbreakers-respected").run(ctx).status, "fail");
});

test("unknown-not-zero fails when missing graduation data is scored 0", () => {
  const ctx = ctxFor("average");
  assert.ok(ctx.run.values.has("edge-no-money"));
  ctx.run.values.get("edge-no-money")!.graduation = 0;
  assert.equal(check("unknown-not-zero").run(ctx).status, "fail");
});

test("band-mix fails when a band is cut short", () => {
  const ctx = ctxFor("average");
  ctx.run.shown.target = ctx.run.shown.target.slice(1);
  assert.equal(check("band-mix").run(ctx).status, "fail");
});

test("relax-reported fails when an unneeded relax is reported", () => {
  const ctx = ctxFor("strict-region");
  ctx.run.relaxed = ["Region"];
  assert.equal(check("relax-reported").run(ctx).status, "fail");
});

test("majors-family-credit passes now that program availability carries the family credit (no longer an expected fail)", () => {
  const ctx = ctxFor("software-family");
  assert.equal(check("majors-family-credit").run(ctx).status, "pass");
});

test("budget-dealbreaker passes now that the form's Net cost dealbreaker is built (no longer an expected fail), and fails on a school over the ceiling", () => {
  const ctx = ctxFor("tight-budget");
  assert.equal(check("budget-dealbreaker").expectedFail, undefined);
  assert.equal(check("budget-dealbreaker").run(ctx).status, "pass");
  const dear = SCHOOLS.find((s) => s.control === "private" && (s.avgNetPrice ?? 0) > 40000)!;
  ctx.run.shown.target = [...ctx.run.shown.target, { school: dear.list, miles: null, odds: 50, fit: "target", notVerified: [] }];
  ctx.run.relaxed = [];
  assert.equal(check("budget-dealbreaker").run(ctx).status, "fail");
});

test("majors-broad-family fails when a broad major maps to one group, or a family school loses credit", () => {
  const ok = ctxFor("broad-engineering");
  assert.equal(check("majors-broad-family").run(ok).status, "pass");
  const one = ctxFor("broad-engineering");
  one.run.ctx = { ...one.run.ctx, cips: ["1401"] };
  assert.equal(check("majors-broad-family").run(one).status, "fail");
  const less = ctxFor("broad-engineering");
  const id = less.run.picks[0]!.school.collegeId;
  less.run.values.get(id)!.program_availability = 0.4;
  assert.equal(check("majors-broad-family").run(less).status, "fail");
});

test("form-weights fails when a weight is off the spec's rules", () => {
  const ctx = ctxFor("form-small-rural");
  assert.equal(check("form-weights").run(ctx).status, "pass");
  ctx.run.weights = { ...ctx.run.weights, size: 1 };
  assert.equal(check("form-weights").run(ctx).status, "fail");
});

test("form-unanswered-defaults fails when an unanswered taste parameter is weighted", () => {
  const ctx = ctxFor("form-support-private");
  ctx.run.weights = { ...ctx.run.weights, culture: 0.5 };
  assert.equal(check("form-unanswered-defaults").run(ctx).status, "fail");
});

test("form-uniform-flag fails when uniform answers aren't flagged", () => {
  const ctx = ctxFor("form-everything-very");
  assert.equal(ctx.run.prefs?.uniform, true);
  ctx.run.prefs = { ...ctx.run.prefs!, uniform: false };
  assert.equal(check("form-uniform-flag").run(ctx).status, "fail");
});

test("closer-ordinal fails when an out-of-option school scores 1", () => {
  const ctx = ctxFor("form-small-rural");
  const big = ctx.run.picks.find((p) => (p.school.undergrads ?? 0) > 15000)!;
  ctx.run.values.get(big.school.collegeId)!.size = 1;
  assert.equal(check("closer-ordinal").run(ctx).status, "fail");
});

test("existence-type fails when a school without the program scores above 0", () => {
  const ctx = ctxFor("form-support-private");
  const none = ctx.run.picks.find((p) => SCHOOLS.find((s) => s.list.collegeId === p.school.collegeId)!.core.coop_internships != null)!;
  ctx.run.values.get(none.school.collegeId)!.internships_coop = 0.123;
  assert.equal(check("existence-type").run(ctx).status, "fail");
});

test("dont-care-ignored fails when a Don't care parameter is weighted", () => {
  const ctx = ctxFor("form-undecided");
  ctx.run.weights = { ...ctx.run.weights, size: 0.5 };
  assert.equal(check("dont-care-ignored").run(ctx).status, "fail");
});

test("private-support-unlogged fails on a support attribute in a logged row, and on a missing +private", () => {
  const a = ctxFor("form-support-private");
  assert.ok(a.run.scoringVersion.endsWith("+private"));
  a.run.impressions[0]!.attributes = { ...a.run.impressions[0]!.attributes, support_programs: 0.5 };
  assert.equal(check("private-support-unlogged").run(a).status, "fail");
  const b = ctxFor("form-support-private");
  b.run.scoringVersion = "v2-form-2026-12";
  assert.equal(check("private-support-unlogged").run(b).status, "fail");
});

test("the seed script's SQL: 8 fake students, @test.local only, refuses a non-uuid counselor", async () => {
  // @ts-expect-error: a plain .mjs script without types
  const seed = await import("../../scripts/seed/list-v2-students.mjs");
  const sql: string = seed.studentsSql("00000000-0000-4000-8000-000000000001", "abc123");
  assert.equal(seed.LIST_V2_STUDENTS.length, 8);
  assert.equal(sql.match(/@test\.local'/g)?.length, 8);
  assert.match(sql, /^begin;$/m);
  assert.match(sql, /^commit;$/m);
  // Auth can fail to read users whose token columns are NULL, so the prod SQL sets them to ''.
  assert.match(sql, /confirmation_token, recovery_token, email_change_token_new, email_change\)/);
  assert.match(sql, /now\(\), now\(\), '', '', '', ''\n/);
  assert.throws(() => seed.studentsSql("x'; drop table profiles; --", "abc123"));
  assert.match(seed.cleanupSql(), /like 'list-v2-seed-%@test\.local'/);
});

test("cds-odds fails when v2 ignores a newer reviewed CDS (the pipeline without applyCdsOdds)", () => {
  const ctx = ctxFor("cds-newer-odds");
  assert.equal(check("cds-odds").run(ctx).status, "pass");
  assert.ok(ctx.run.oddsOverrides.has("edge-cds-newer"));
  // As if the CDS weren't applied: the school keeps its official numbers in v2 too.
  const official = SCHOOLS.find((s) => s.list.collegeId === "edge-cds-newer")!.list;
  ctx.run.picks = ctx.run.picks.map((p) => (p.school.collegeId === "edge-cds-newer" ? { ...p, school: official, fit: "likely" } : p));
  assert.equal(check("cds-odds").run(ctx).status, "fail");
});

test("cds-odds fails when the CDS reaches the odds but the band doesn't move", () => {
  const ctx = ctxFor("cds-newer-odds");
  ctx.run.picks = ctx.run.picks.map((p) => (p.school.collegeId === "edge-cds-newer" ? { ...p, fit: "likely" } : p));
  assert.equal(check("cds-odds").run(ctx).status, "fail");
});

test("majors-6digit-tiers passes on the fixture, and fails when the major loses or misreads its 6-digit program", () => {
  assert.equal(check("majors-6digit-tiers").run(ctxFor("marine-bio-6digit")).status, "pass");
  const none = ctxFor("marine-bio-6digit");
  none.run.student = { ...none.run.student, majors6: undefined };
  assert.equal(check("majors-6digit-tiers").run(none).status, "fail");
  const wrong = ctxFor("marine-bio-6digit");
  wrong.run.student = { ...wrong.run.student, majors6: [["261302", "261301"]] };
  assert.equal(check("majors-6digit-tiers").run(wrong).status, "fail", "ecology counted as the exact program");
});

test("majors-6digit-absent-no-change: the run comparison catches one moved value or one reordered pick", () => {
  const p = persona("marine-bio-6digit");
  const a = runV2(p, SCHOOLS, { stripCompletions: true });
  assert.equal(runDiff(a, runV2(p, SCHOOLS, { stripCompletions: true, noCip6: true })), null);
  const moved = runV2(p, SCHOOLS, { stripCompletions: true });
  const id = moved.picks[0]!.school.collegeId;
  moved.values.get(id)!.program_availability = 0.7;
  assert.notEqual(runDiff(a, moved), null);
  const swapped = runV2(p, SCHOOLS, { stripCompletions: true });
  swapped.picks = [...swapped.picks].reverse();
  assert.notEqual(runDiff(a, swapped), null);
  // With completions, the 6-digit persona's list does change (the check isn't vacuous).
  assert.notEqual(runDiff(runV2(p, SCHOOLS), a), null);
});
