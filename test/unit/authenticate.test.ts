// plugins/supabaseAuth.ts against a stand-in Supabase on this machine: its key set, its Auth user and the profile
// read. What a signed-in request waits for before its handler, and whose answer it gets.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const ME = "11111111-1111-4111-8111-111111111111";
const LAG = 80;

type Seen = { path: string; token: string; at: number };
let seen: Seen[] = [];
let verified = false; // does Auth list a verified factor for ME
let profileStatus: (token: string) => { status: number; body: unknown };
const row = { id: ME, full_name: "Me", email: "me@test.local", role: "counselor", counselor_approved_at: "2026-01-01T00:00:00Z" };

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
const tokenOf = (req: IncomingMessage) => String(req.headers.authorization ?? "").replace(/^Bearer /, "");

const supabase = createServer((req, res) => {
  const path = req.url!.split("?")[0]!;
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (path.endsWith("/jwks.json")) return json(200, { keys: [jwk] });
  seen.push({ path, token: tokenOf(req), at: performance.now() });
  setTimeout(() => {
    if (path === "/auth/v1/user") return json(200, { id: ME, factors: verified ? [{ id: "f", status: "verified" }] : [] });
    if (path === "/rest/v1/profiles") {
      const { status, body } = profileStatus(tokenOf(req));
      return json(status, body);
    }
    json(200, true);
  }, LAG);
});

let app: import("fastify").FastifyInstance;
let sign: (claims: Record<string, unknown>) => Promise<string>;

before(async () => {
  await new Promise<void>((done) => supabase.listen(0, "127.0.0.1", done));
  // Read when src/env.ts is first imported, so before any import of src.
  process.env.SUPABASE_URL = `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const { default: Fastify } = await import("fastify");
  const { default: supabaseAuth } = await import("../../src/plugins/supabaseAuth.js");
  const { HttpError } = await import("../../src/lib/errors.js");
  app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    err instanceof HttpError ? reply.code(err.statusCode).send({ error: err.message, code: err.code }) : reply.code(500).send({ error: String(err) }));
  await app.register(supabaseAuth);
  app.get("/who", { preHandler: app.authenticate }, async (request) => ({ id: request.profile.id, email: request.auth.email }));
  const iss = `${process.env.SUPABASE_URL}/auth/v1`;
  sign = (claims) =>
    new SignJWT({ email: "me@test.local", aal: "aal1", ...claims }).setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setSubject(ME).setIssuer(iss).setAudience("authenticated").setIssuedAt().setExpirationTime("1h").sign(privateKey);
});
after(async () => {
  await app.close();
  supabase.closeAllConnections();
  supabase.close();
});
beforeEach(() => {
  seen = [];
  verified = false;
  profileStatus = () => ({ status: 200, body: [row] });
});

const who = (token: string) => app.inject({ method: "GET", url: "/who", headers: { authorization: `Bearer ${token}` } });
const mfaRefusal = { status: 401, body: { code: "PT401", message: "mfa_required", details: null, hint: null } };

test("the two-step question and the profile read go out together", async () => {
  const token = await sign({});
  const res = await who(token);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { id: ME, email: "me@test.local" });
  const at = Object.fromEntries(seen.map((s) => [s.path, s.at]));
  assert.ok(at["/auth/v1/user"] && at["/rest/v1/profiles"], JSON.stringify(seen));
  assert.ok(Math.abs(at["/auth/v1/user"] - at["/rest/v1/profiles"]) < LAG, "one waited for the other");
  assert.ok(seen.every((s) => s.token === token), "each asked with the caller's own token");
});

test("a password-only session of someone with two-step on is still told so, whatever the profile read says", async () => {
  verified = true;
  for (const answer of [mfaRefusal, { status: 500, body: { message: "down" } }, { status: 200, body: [row] }]) {
    profileStatus = () => answer;
    const res = await who(await sign({ n: Math.random() }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "mfa_required");
  }
});

test("a full session isn't refused because it shared a read with a password-only one", async () => {
  verified = true;
  const [half, full] = [await sign({ aal: "aal1" }), await sign({ aal: "aal2" })];
  profileStatus = (token) => (token === half ? mfaRefusal : { status: 200, body: [row] });
  const [a, b] = await Promise.all([who(half), who(full)]);
  assert.equal(a.json().code, "mfa_required");
  assert.equal(b.statusCode, 200, b.body);
  assert.equal(b.json().id, ME);
});

test("a profile read that fails is an outage, asked once, never a sign-out", async () => {
  profileStatus = () => ({ status: 500, body: { message: "down" } });
  const res = await who(await sign({}));
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "auth_unavailable");
});

test("a forged token reaches nothing", async () => {
  const token = await sign({});
  const [h, p, s] = token.split(".");
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, "base64url").toString()), sub: "22222222-2222-4222-8222-222222222222" })).toString("base64url");
  await who(token);
  seen = [];
  const res = await who(`${h}.${other}.${s}`);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(seen, []);
});
