import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { Notice } from "../../src/lib/cronGuard.ts";

// The env schema is read at import time, so the secret is set before the module loads.
process.env.CRON_SECRET ??= "test-cron-secret-0123456789abcdef0123456789";
const { CronNotifier, makeCronErrorHandler, makeCronGate, noticeText } = await import("../../src/lib/cronGuard.ts");
const { unauthorized } = await import("../../src/lib/errors.ts");

const AUTH = { authorization: `Bearer ${process.env.CRON_SECRET}` };

test("one email when the database goes down, one when it comes back, none in between", () => {
  const n = new CronNotifier();
  const t0 = Date.parse("2026-12-14T05:00:00Z");
  assert.equal(n.databaseDown(t0)?.kind, "database_down");
  for (let i = 1; i <= 50; i++) assert.equal(n.databaseDown(t0 + i * 600_000), null);
  const back = n.databaseUp(t0 + 6 * 3_600_000);
  assert.deepEqual(back, { kind: "database_back", since: new Date(t0).toISOString(), downMinutes: 360 });
  assert.equal(n.databaseUp(t0 + 7 * 3_600_000), null, "already up: nothing to say");
  assert.equal(n.databaseDown(t0 + 8 * 3_600_000)?.kind, "database_down", "a new outage is a new email");
});

test("a failing job emails at most once an hour per route", () => {
  const n = new CronNotifier();
  const t0 = 1_000_000;
  assert.ok(n.jobFailed("/internal/blasts/dispatch", t0));
  assert.equal(n.jobFailed("/internal/blasts/dispatch", t0 + 59 * 60_000), null);
  assert.ok(n.jobFailed("/internal/invoice-drafts/dispatch", t0 + 1), "other routes count separately");
  assert.ok(n.jobFailed("/internal/blasts/dispatch", t0 + 60 * 60_000));
});

test("alert text never carries request contents", () => {
  const { subject, lines } = noticeText({ kind: "job_failing", route: "/internal/blasts/dispatch", at: "2026-12-14T05:00:00.000Z" });
  assert.match(subject, /blasts\/dispatch/);
  assert.ok(lines.join("\n").includes("at most one email per job per hour"));
});

function appWith(probe: () => Promise<boolean>, handler: () => Promise<unknown>) {
  const sent: Notice[] = [];
  const n = new CronNotifier();
  const send = (x: Notice) => void sent.push(x);
  const app = Fastify();
  // Stands in for the app's own handler, which a cron's 4xx must still reach.
  app.setErrorHandler((err: { statusCode?: number; message: string }, _req, reply) => reply.code(err.statusCode ?? 500).send({ error: err.message, parent: true }));
  app.post("/job", { preHandler: [makeCronGate(probe, n, send)], errorHandler: makeCronErrorHandler(n, send) }, handler);
  return { app, sent };
}

test("database down: the run is skipped with 200 and the handler never runs", async () => {
  let ran = 0;
  const { app, sent } = appWith(async () => false, async () => ({ ran: true, n: ++ran }));
  for (let i = 0; i < 5; i++) {
    const res = await app.inject({ method: "POST", url: "/job", headers: AUTH });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ran: false, skipped: true, reason: "database_unavailable" });
  }
  assert.equal(ran, 0);
  assert.deepEqual(sent.map((s) => s.kind), ["database_down"]);
});

test("database back: the run goes ahead and one recovery email goes", async () => {
  let up = false;
  const { app, sent } = appWith(async () => up, async () => ({ ran: true }));
  await app.inject({ method: "POST", url: "/job", headers: AUTH });
  up = true;
  const res = await app.inject({ method: "POST", url: "/job", headers: AUTH });
  assert.deepEqual(res.json(), { ran: true });
  await app.inject({ method: "POST", url: "/job", headers: AUTH });
  assert.deepEqual(sent.map((s) => s.kind), ["database_down", "database_back"]);
});

test("a wrong secret is still 401, through the app's own error handler, and never probes", async () => {
  let probed = 0;
  const { app, sent } = appWith(async () => (++probed, false), async () => ({ ran: true }));
  const res = await app.inject({ method: "POST", url: "/job", headers: { authorization: "Bearer nope" } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().parent, true);
  assert.equal(probed, 0);
  assert.equal(sent.length, 0);
});

test("a crash inside a run answers 200 with one alert; a 4xx inside a run passes through", async () => {
  const { app, sent } = appWith(async () => true, async () => {
    throw new Error("boom");
  });
  for (let i = 0; i < 3; i++) {
    const res = await app.inject({ method: "POST", url: "/job", headers: AUTH });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ran: false, reason: "error" });
  }
  assert.deepEqual(sent.map((s) => s.kind), ["job_failing"]);

  const four = appWith(async () => true, async () => {
    throw unauthorized();
  });
  const res = await four.app.inject({ method: "POST", url: "/job", headers: AUTH });
  assert.equal(res.statusCode, 401);
  assert.equal(four.sent.length, 0);
});
