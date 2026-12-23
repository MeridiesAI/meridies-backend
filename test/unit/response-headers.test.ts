// app.ts: what every answer says about being kept, and how long a browser may keep a preflight.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";

const app = buildApp();
after(() => app.close());
const origin = process.env.CORS_ORIGIN?.split(",")[0] ?? "http://localhost:3000";

test("an answer may not be kept, a refusal included", async () => {
  // No token: refused before anything is read. An address that doesn't exist: the router's own answer.
  for (const url of ["/auth/me", "/tasks", "/nothing-here"]) {
    const res = await app.inject({ method: "GET", url, headers: { origin } });
    assert.ok(res.statusCode >= 400, `${url} ${res.statusCode}`);
    assert.equal(res.headers["cache-control"], "no-store", url);
  }
});

test("a preflight is kept for two hours and allows what the app sends", async () => {
  const res = await app.inject({
    method: "OPTIONS",
    url: "/tasks/1",
    headers: { origin, "access-control-request-method": "PATCH", "access-control-request-headers": "authorization,content-type" },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["access-control-max-age"], "7200");
  assert.equal(res.headers["access-control-allow-origin"], origin);
  assert.match(String(res.headers["access-control-allow-methods"]), /PATCH/);
  assert.equal(res.headers["access-control-allow-headers"], "authorization,content-type");
});

test("an address that isn't the app's is still refused", async () => {
  const res = await app.inject({
    method: "OPTIONS",
    url: "/tasks/1",
    headers: { origin: "https://elsewhere.example", "access-control-request-method": "PATCH" },
  });
  assert.equal(res.headers["access-control-allow-origin"], undefined);
});
