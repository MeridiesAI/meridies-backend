// Who may change a red flag (PATCH /accountability/red-flags/:id) and what the escalation sweep then does with it
// (bug sweep 2026-11-28, A8). For a counselor, "acknowledged" means "seen it, stop escalating to the parents" (AxIS's
// accountability.update_red_flag says so), and the sweep escalates only `open` flags. So a student must not be able to
// set it: one API call used to switch off the parent alert their counselor set up. The real route and the real sweep
// run here on one in-memory database (axis-fakes.ts), so each test reads like the counselor's and student's own day.
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { HttpError } from "../../src/lib/errors.js";
import { runEscalationSweep } from "../../src/lib/accountability.js";
import accountabilityRoutes from "../../src/routes/accountability.js";
import { fakeDb } from "./axis-fakes.js";

type Row = Record<string, unknown>;
type Who = { id: string; role: "student" | "counselor" | "parent" };

const COUNSELOR = "11111111-1111-4111-8111-111111111111";
const READER = "22222222-2222-4222-8222-222222222222"; // a read-only collaborator on STUDENT
const STUDENT = "33333333-3333-4333-8333-333333333333";
const OTHER_STUDENT = "44444444-4444-4444-8444-444444444444";
const GUARDIAN = "55555555-5555-4555-8555-555555555555";
const FLAG = "66666666-6666-4666-8666-666666666666";
const PAST = "2026-01-01T00:00:00Z"; // the flag's escalation time has come
const FUTURE = "2099-01-01T00:00:00Z";

const counselor: Who = { id: COUNSELOR, role: "counselor" };
const reader: Who = { id: READER, role: "counselor" };
const student: Who = { id: STUDENT, role: "student" };
const otherStudent: Who = { id: OTHER_STUDENT, role: "student" };

const flagRow = (over: Row = {}): Row => ({
  id: FLAG,
  student_id: STUDENT,
  status: "open",
  escalate_at: PAST,
  escalated_at: null,
  acknowledged_at: null,
  resolved_at: null,
  title: "Personal statement stalled",
  message: "No progress in 9 days",
  action_items: [],
  deliverable_id: null,
  ...over,
});

/** One counselor, their student with a parent who gets alerts, and the student's red flags. */
function world(flags: Row[] = [flagRow()]): Record<string, Row[]> {
  return {
    profiles: [
      { id: STUDENT, counselor_id: COUNSELOR },
      { id: OTHER_STUDENT, counselor_id: COUNSELOR },
    ],
    student_collaborators: [{ student_id: STUDENT, counselor_id: READER, access: "read" }],
    accountability_settings: [],
    red_flags: flags,
    parent_alerts: [],
    student_messages: [],
    student_alert_prefs: [{ student_id: STUDENT, copy_parents: true, copy_student: false }],
    guardians: [{ id: GUARDIAN, student_id: STUDENT, alerts_enabled: true, is_primary: true }],
  };
}

async function patchFlag(t: Record<string, Row[]>, who: Who, status: string, id = FLAG) {
  const app = Fastify();
  app.decorate("authenticate", async (request: FastifyRequest) => {
    request.auth = { userId: who.id, token: "t" };
    request.profile = { id: who.id, role: who.role } as unknown as FastifyRequest["profile"];
    request.db = fakeDb(t) as unknown as SupabaseClient;
  });
  app.setErrorHandler((err: FastifyError | ZodError | HttpError, _request, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: "Invalid request" });
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    return reply.code((err as FastifyError).statusCode ?? 500).send({ error: err.message });
  });
  app.register(accountabilityRoutes, { prefix: "/accountability" });
  await app.ready();
  const res = await app.inject({ method: "PATCH", url: `/accountability/red-flags/${id}`, payload: { status } });
  await app.close();
  return { status: res.statusCode, body: res.json() as Row };
}

/** The scheduled sweep for this counselor's student (service-role shape: the caller names the students). */
const sweep = (t: Record<string, Row[]>) =>
  runEscalationSweep({ db: fakeDb(t) as unknown as SupabaseClient }, COUNSELOR, { studentIds: [STUDENT] });

const flagIn = (t: Record<string, Row[]>, id = FLAG) => t.red_flags!.find((f) => f.id === id)!;

// ---- A student ------------------------------------------------------------------------------------------------------

test("a student can't acknowledge their own red flag: 403, and the flag stays open and unstamped", async () => {
  const t = world();
  const r = await patchFlag(t, student, "acknowledged");
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(String(r.body.error), /consultant/i);
  assert.equal(flagIn(t).status, "open");
  assert.equal(flagIn(t).acknowledged_at, null);
});

test("so the student's try can't stop the escalation: when the time comes the sweep still alerts the parents", async () => {
  const t = world();
  await patchFlag(t, student, "acknowledged");
  const r = await sweep(t);
  assert.equal(r.escalated, 1, JSON.stringify(r.skipped));
  assert.equal(flagIn(t).status, "escalated");
  assert.equal(t.parent_alerts!.length, 1);
  assert.equal(t.parent_alerts![0]!.red_flag_id, FLAG);
  assert.equal(t.parent_alerts![0]!.guardian_id, GUARDIAN);
});

test("an escalated flag: the student can't acknowledge it either, so it stays on the counselor's list", async () => {
  const t = world([flagRow({ status: "escalated", escalated_at: PAST })]);
  const r = await patchFlag(t, student, "acknowledged");
  assert.equal(r.status, 403);
  assert.equal(flagIn(t).status, "escalated");
});

test("a student still can't resolve or cancel a flag, or change another student's", async () => {
  for (const status of ["resolved", "cancelled"]) {
    const t = world();
    const r = await patchFlag(t, student, status);
    assert.equal(r.status, 403, status);
    assert.equal(flagIn(t).status, "open", status);
  }
  const t = world();
  const r = await patchFlag(t, otherStudent, "acknowledged");
  assert.equal(r.status, 403);
  assert.equal(flagIn(t).status, "open");
});

// ---- A counselor: exactly as before ---------------------------------------------------------------------------------

test("a counselor's acknowledge works as before: 200, acknowledged and stamped, and the sweep leaves it alone", async () => {
  const t = world();
  const r = await patchFlag(t, counselor, "acknowledged");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "acknowledged");
  assert.ok(r.body.acknowledged_at, "acknowledged_at is stamped");
  assert.equal(r.body.resolved_at, null);
  assert.equal(flagIn(t).status, "acknowledged");

  const s = await sweep(t);
  assert.deepEqual([s.escalated, s.skipped], [0, []]);
  assert.equal(t.parent_alerts!.length, 0, "a flag the consultant acknowledged never reaches the parents");
  assert.equal(flagIn(t).status, "acknowledged");
});

test("a counselor's resolve and cancel work as before, and neither flag escalates", async () => {
  const resolved = world();
  const r1 = await patchFlag(resolved, counselor, "resolved");
  assert.equal(r1.status, 200);
  assert.deepEqual([r1.body.status, Boolean(r1.body.resolved_at), r1.body.acknowledged_at], ["resolved", true, null]);

  const cancelled = world();
  const r2 = await patchFlag(cancelled, counselor, "cancelled");
  assert.equal(r2.status, 200);
  assert.deepEqual([r2.body.status, r2.body.resolved_at, r2.body.acknowledged_at], ["cancelled", null, null]);

  for (const t of [resolved, cancelled]) {
    assert.equal((await sweep(t)).escalated, 0);
    assert.equal(t.parent_alerts!.length, 0);
  }
});

test("a read-only collaborator still can't change the flag", async () => {
  const t = world();
  const r = await patchFlag(t, reader, "acknowledged");
  assert.equal(r.status, 403);
  assert.equal(flagIn(t).status, "open");
});

// ---- The sweep's selection ------------------------------------------------------------------------------------------

test("the sweep escalates only open flags whose time has come; acknowledged, escalated, closed and future flags are left alone", async () => {
  const id = (n: number) => `66666666-6666-4666-8666-00000000000${n}`;
  const t = world([
    flagRow({ id: id(1), status: "open" }),
    flagRow({ id: id(2), status: "open", escalate_at: FUTURE }),
    flagRow({ id: id(3), status: "acknowledged", acknowledged_at: PAST }),
    flagRow({ id: id(4), status: "escalated", escalated_at: PAST }),
    flagRow({ id: id(5), status: "resolved", resolved_at: PAST }),
    flagRow({ id: id(6), status: "cancelled" }),
  ]);
  const r = await sweep(t);
  assert.equal(r.escalated, 1);
  assert.deepEqual(r.skipped, [], "a flag the sweep doesn't select is never even looked at");
  assert.deepEqual(
    t.red_flags!.map((f) => f.status),
    ["escalated", "open", "acknowledged", "escalated", "resolved", "cancelled"]
  );
  assert.deepEqual(t.parent_alerts!.map((a) => a.red_flag_id), [id(1)]);
});
