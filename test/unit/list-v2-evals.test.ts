import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECKS, type CheckCtx } from "../../evals/list/checks.js";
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
  assert.ok(PERSONAS.length >= 12 && PERSONAS.length <= 15);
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
