// lib/bearer.ts: a token that verified is reused, never past its own expiry and never for another token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearer, TOKEN_REUSE_MS, TokenVerifier } from "../../src/lib/bearer.js";

const T0 = 1_800_000_000_000;

function verifier(expiresInMs: number | null = 3_600_000) {
  const clock = { now: T0 };
  const calls: string[] = [];
  const v = new TokenVerifier(async (token) => {
    calls.push(token);
    if (token.startsWith("bad")) throw new Error("signature verification failed");
    return { sub: `user of ${token}`, aal: "aal1", ...(expiresInMs === null ? {} : { exp: (T0 + expiresInMs) / 1000 }) };
  }, () => clock.now);
  return { v, calls, clock };
}

test("a request's two asks check the signature once", async () => {
  const { v, calls } = verifier();
  assert.equal((await v.claims("a")).sub, "user of a");
  assert.equal((await v.claims("a")).sub, "user of a");
  assert.deepEqual(calls, ["a"]);
});

test("another token is never answered with this one's claims", async () => {
  const { v, calls } = verifier();
  await v.claims("a");
  assert.equal((await v.claims("b")).sub, "user of b");
  assert.equal((await v.claims("a")).sub, "user of a");
  assert.deepEqual(calls, ["a", "b"]);
});

test("the claims are checked again after TOKEN_REUSE_MS", async () => {
  const { v, calls, clock } = verifier();
  await v.claims("a");
  clock.now += TOKEN_REUSE_MS - 1;
  await v.claims("a");
  assert.equal(calls.length, 1);
  clock.now += 1;
  await v.claims("a");
  assert.equal(calls.length, 2);
});

test("a token is never reused past its own expiry", async () => {
  const { v, calls, clock } = verifier(10_000);
  await v.claims("a");
  clock.now += 9_999;
  await v.claims("a");
  assert.equal(calls.length, 1);
  clock.now += 1;
  await v.claims("a");
  assert.equal(calls.length, 2, "asked jose again, which refuses it");
});

test("a token with no expiry is checked every time", async () => {
  const { v, calls } = verifier(null);
  await v.claims("a");
  await v.claims("a");
  assert.equal(calls.length, 2);
  assert.equal(v.size, 0);
});

test("a token that fails is not remembered", async () => {
  const { v, calls } = verifier();
  await assert.rejects(v.claims("bad"), /signature/);
  await assert.rejects(v.claims("bad"), /signature/);
  assert.equal(calls.length, 2);
  assert.equal(v.size, 0);
});

test("a handler can't change the claims the next request reads", async () => {
  const { v } = verifier();
  const claims = (await v.claims("a")) as { sub?: string };
  assert.throws(() => { claims.sub = "someone else"; }, TypeError);
});

test("it holds a bounded number of tokens and drops the oldest", async () => {
  const { v, calls } = verifier();
  for (let i = 0; i < 5001; i++) await v.claims(`t${i}`);
  assert.equal(v.size, 5000);
  await v.claims("t5000");
  assert.equal(calls.length, 5001);
  await v.claims("t0");
  assert.equal(calls.length, 5002);
});

test("bearer reads only a bearer token", () => {
  assert.equal(bearer("Bearer abc"), "abc");
  assert.equal(bearer("bearer abc"), "abc");
  for (const h of [undefined, "", "Bearer", "Bearer ", "Basic abc", "abc"]) assert.equal(bearer(h), null, String(h));
});
