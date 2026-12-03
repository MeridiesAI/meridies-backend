// lib/mfaGate.ts: two-step login enforced (bug sweep 2026-11-28, P1). A password-only (aal1) token of a user with a
// verified factor is refused; aal2 tokens never ask; users without a verified factor are unaffected; a refused token
// is "bad_token"; an outage throws; answers are cached for the TTL and never across users.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasVerifiedFactor, isMfaRejectedByDatabase, MfaGate, tokenAal, type FactorLookup } from "../../src/lib/mfaGate.js";

const U = "11111111-1111-4111-8111-111111111111";
const V = "22222222-2222-4222-8222-222222222222";

function gate(answers: Record<string, FactorLookup | Error>, opts: { ttlMs?: number; now?: () => number } = {}) {
  const calls: string[] = [];
  const g = new MfaGate({
    ...opts,
    load: async (userId, token) => {
      calls.push(`${userId}:${token}`);
      const a = answers[userId];
      if (a instanceof Error) throw a;
      return a;
    },
  });
  return { g, calls };
}

test("tokenAal: only an explicit aal2 counts as aal2", () => {
  assert.equal(tokenAal({ aal: "aal2" }), "aal2");
  assert.equal(tokenAal({ aal: "aal1" }), "aal1");
  assert.equal(tokenAal({}), "aal1");
  assert.equal(tokenAal({ aal: "AAL2" }), "aal1");
  assert.equal(tokenAal({ aal: 2 }), "aal1");
});

test("hasVerifiedFactor: only a verified factor counts", () => {
  assert.equal(hasVerifiedFactor({ factors: [{ status: "verified" }] }), true);
  assert.equal(hasVerifiedFactor({ factors: [{ status: "unverified" }] }), false);
  assert.equal(hasVerifiedFactor({ factors: [] }), false);
  assert.equal(hasVerifiedFactor({ factors: null }), false);
  assert.equal(hasVerifiedFactor({}), false);
  assert.equal(hasVerifiedFactor(null), false);
});

test("an aal1 token of a user with a verified factor is refused", async () => {
  const { g } = gate({ [U]: { kind: "ok", verified: true } });
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "mfa_required");
  assert.equal(await g.check(U, "t", {}), "mfa_required", "no claim is aal1");
});

test("an aal2 token is let through without asking Auth", async () => {
  const { g, calls } = gate({ [U]: { kind: "ok", verified: true } });
  assert.equal(await g.check(U, "t", { aal: "aal2" }), "ok");
  assert.deepEqual(calls, []);
});

test("a user without a verified factor is unaffected", async () => {
  const { g } = gate({ [U]: { kind: "ok", verified: false } });
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "ok");
});

test("a token Auth refuses is bad_token; an outage throws and is not kept", async () => {
  const outage = new Error("auth down");
  const answers: Record<string, FactorLookup | Error> = { [U]: { kind: "bad_token" }, [V]: outage };
  const { g, calls } = gate(answers, { ttlMs: 60_000 });
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "bad_token");
  await assert.rejects(g.check(V, "t", { aal: "aal1" }), /auth down/);
  answers[V] = { kind: "ok", verified: true };
  assert.equal(await g.check(V, "t", { aal: "aal1" }), "mfa_required", "the failure was not cached");
  assert.equal(calls.filter((c) => c.startsWith(V)).length, 2);
});

test("answers are reused for the TTL, per user, then asked again", async () => {
  let now = 0;
  const answers: Record<string, FactorLookup> = { [U]: { kind: "ok", verified: false }, [V]: { kind: "ok", verified: true } };
  const { g, calls } = gate(answers, { ttlMs: 1000, now: () => now });
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "ok");
  assert.equal(await g.check(V, "t2", { aal: "aal1" }), "mfa_required", "never another user's answer");
  answers[U] = { kind: "ok", verified: true };
  now = 999;
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "ok", "cached");
  now = 1000;
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "mfa_required", "asked again after the TTL");
  assert.equal(calls.length, 3);
  g.evict(U);
  answers[U] = { kind: "ok", verified: false };
  assert.equal(await g.check(U, "t", { aal: "aal1" }), "ok", "evict forgets");
});

test("isMfaRejectedByDatabase: only the pre-request check's own refusal (PT401, mfa_required)", () => {
  assert.equal(isMfaRejectedByDatabase({ code: "PT401", message: "mfa_required" }), true);
  assert.equal(isMfaRejectedByDatabase({ code: "PT401", message: "something else" }), false);
  assert.equal(isMfaRejectedByDatabase({ code: "PGRST301", message: "mfa_required" }), false);
  assert.equal(isMfaRejectedByDatabase(null), false);
  assert.equal(isMfaRejectedByDatabase(undefined), false);
});
