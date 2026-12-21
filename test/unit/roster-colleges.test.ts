import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TOP_UP_MIN_UNDERGRADS, wellKnownColleges } from "../../src/lib/rosterColleges.js";

/** A college_stats query that records its filters and serves `rows` by range. */
function fakeStats(rows: number, error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const all = Array.from({ length: rows }, (_, i) => ({ college_id: `c${i}`, colleges: { id: `c${i}`, name: `College ${i}`, website: `https://c${i}.edu` } }));
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "gte", "not", "order"]) q[m] = (...a: unknown[]) => (calls.push([m, ...a]), q);
  q.range = async (a: number, b: number) => (calls.push(["range", a, b]), { data: error ? null : all.slice(a, b + 1), error });
  return { svc: { from: () => q } as unknown as SupabaseClient, calls };
}

test("the top-up keeps the catalog's order, skips colleges already picked and stops at max", async () => {
  const { svc, calls } = fakeStats(10);
  const got = await wellKnownColleges(svc, 3, new Set(["c0", "c2"]));
  assert.deepEqual(got.map((c) => c.id), ["c1", "c3", "c4"]);
  assert.deepEqual(got[0], { id: "c1", name: "College 1", website: "https://c1.edu" });
  const has = (...c: unknown[]) => assert.ok(calls.some((x) => JSON.stringify(x) === JSON.stringify(c)), JSON.stringify(c));
  has("eq", "predominant_degree", 3);
  has("in", "control", ["public", "private"]);
  has("gte", "undergrad_enrollment", TOP_UP_MIN_UNDERGRADS);
  has("not", "admit_rate", "is", null);
  has("order", "grad_rate", { ascending: false });
});

test("the top-up reads past one page, ends when the catalog does, and reports a failed read", async () => {
  assert.equal((await wellKnownColleges(fakeStats(1200).svc, 700)).length, 700);
  assert.equal((await wellKnownColleges(fakeStats(12).svc, 700)).length, 12);
  await assert.rejects(wellKnownColleges(fakeStats(0, { message: "boom" }).svc, 5), /college_stats: boom/);
});
