import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { env } from "../../src/env.js";
import { listMatchV2For, listMatchV2ForUser, listMatchV2State, resetListMatchV2ForTest } from "../../src/lib/listMatchLoad.js";
import { studentHidesFit } from "../../src/lib/listV2Labels.js";

// The per-counselor v2 switch (lib/listMatchLoad.ts listMatchV2For; spec must-fix 5). Fake service client only.

const STUDENT = "11111111-1111-4111-8111-111111111111";
const COUNSELOR = "22222222-2222-4222-8222-222222222222";
type Answer = { data: unknown; error: unknown };

function fakeSvc(rows: { student?: Answer; counselor?: Answer }) {
  let reads = 0;
  const client = {
    from: () => ({
      select: () => ({
        eq: (_c: string, id: string) => ({
          maybeSingle: () => {
            reads++;
            return Promise.resolve(id === STUDENT ? rows.student ?? { data: { counselor_id: COUNSELOR }, error: null } : rows.counselor ?? { data: null, error: null });
          },
        }),
      }),
    }),
  };
  return { client: client as never, reads: () => reads };
}

const counselor = (over: Record<string, unknown> = {}): Answer => ({ data: { role: "counselor", counselor_approved_at: "2026-10-01T00:00:00Z", list_match_v2: true, ...over }, error: null });
const setFlag = (v: "true" | "false") => ((env as Record<string, unknown>).LIST_MATCH_ENABLED = v);

beforeEach(() => {
  resetListMatchV2ForTest();
  setFlag("true");
});

test("on only with the env switch on, the counselor's flag on, and the counselor approved", async () => {
  const log = { warn: () => {} };
  assert.equal(await listMatchV2For(fakeSvc({ counselor: counselor() }).client, STUDENT, log), true);
  assert.equal(await listMatchV2For(fakeSvc({ counselor: counselor({ list_match_v2: false }) }).client, STUDENT, log), false, "flag off");
  assert.equal(await listMatchV2For(fakeSvc({ counselor: counselor({ counselor_approved_at: null }) }).client, STUDENT, log), false, "not approved");
  assert.equal(await listMatchV2For(fakeSvc({ counselor: counselor({ role: "student" }) }).client, STUDENT, log), false, "not a counselor");
  setFlag("false");
  assert.equal(await listMatchV2For(fakeSvc({ counselor: counselor() }).client, STUDENT, log), false, "kill switch");
});

test("a student with no counselor, or no service client, is v1", async () => {
  const log = { warn: () => {} };
  assert.equal(await listMatchV2For(fakeSvc({ student: { data: { counselor_id: null }, error: null }, counselor: counselor() }).client, STUDENT, log), false);
  assert.equal(await listMatchV2For(null, STUDENT, log), false);
});

test("a missing column is v1, warns once, and isn't asked again for a while", async () => {
  const warnings: unknown[] = [];
  const log = { warn: (o: unknown) => void warnings.push(o) };
  const svc = fakeSvc({ counselor: { data: null, error: { code: "42703" } } });
  assert.equal(await listMatchV2For(svc.client, STUDENT, log, 1_000), false);
  assert.equal(warnings.length, 1);
  const before = svc.reads();
  assert.equal(await listMatchV2For(svc.client, STUDENT, log, 2_000), false);
  assert.equal(svc.reads(), before, "not asked again");
  assert.equal(warnings.length, 1);
});

test("any other read error is v1 and never throws", async () => {
  const log = { warn: () => {} };
  assert.equal(await listMatchV2For(fakeSvc({ student: { data: null, error: { code: "57014" } } }).client, STUDENT, log), false);
  const throwing = { from: () => { throw new Error("socket hang up"); } } as never;
  assert.equal(await listMatchV2For(throwing, STUDENT, log), false);
});

// ---- Hiding labels fails closed (lib/listV2Labels.ts) ----

test("a failed read is 'unknown' (null), and a student's labels stay hidden; a known v1 student still sees them", async () => {
  const log = { warn: () => {} };
  const failed: Answer = { data: null, error: { code: "57014" } };
  const throwing = { from: () => { throw new Error("socket hang up"); } } as never;
  assert.equal(await listMatchV2State(fakeSvc({ student: failed }).client, STUDENT, log), null);
  assert.equal(await listMatchV2State(fakeSvc({ counselor: failed }).client, STUDENT, log), null);
  assert.equal(await studentHidesFit(fakeSvc({ counselor: failed }).client, "student", STUDENT, log), true);
  assert.equal(await studentHidesFit(throwing, "student", STUDENT, log), true);
  assert.equal(await studentHidesFit(throwing, "counselor", STUDENT, log), false, "counselors always see labels");
  const v1 = fakeSvc({ counselor: counselor({ list_match_v2: false }) }).client;
  assert.equal(await listMatchV2State(v1, STUDENT, log), false);
  assert.equal(await studentHidesFit(v1, "student", STUDENT, log), false);
  const missing = fakeSvc({ counselor: { data: null, error: { code: "42703" } } }).client;
  assert.equal(await studentHidesFit(missing, "student", STUDENT, log), false, "no v2 column: nobody has v2");
  setFlag("false");
  assert.equal(await studentHidesFit(throwing, "student", STUDENT, log), false, "kill switch: v1, nothing read");
});

// ---- GET /auth/me's listMatchV2 (listMatchV2ForUser) ----

test("auth/me switch: a student gets their own counselor's flag; a counselor their own; a parent false", async () => {
  const log = { warn: () => {} };
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: counselor() }).client, { id: STUDENT, role: "student" }, log), true);
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: counselor({ list_match_v2: false }) }).client, { id: STUDENT, role: "student" }, log), false);
  // A counselor's own row (id COUNSELOR): read directly, same rules.
  const own = fakeSvc({ counselor: counselor() });
  assert.equal(await listMatchV2ForUser(own.client, { id: COUNSELOR, role: "counselor" }, log), true);
  assert.equal(own.reads(), 1, "one read: no student row to go through");
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: counselor({ counselor_approved_at: null }) }).client, { id: COUNSELOR, role: "counselor" }, log), false, "pending counselor");
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: counselor({ list_match_v2: false }) }).client, { id: COUNSELOR, role: "counselor" }, log), false);
  const parent = fakeSvc({ counselor: counselor() });
  assert.equal(await listMatchV2ForUser(parent.client, { id: COUNSELOR, role: "parent" }, log), false);
  assert.equal(parent.reads(), 0, "a parent: nothing read");
  setFlag("false");
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: counselor() }).client, { id: COUNSELOR, role: "counselor" }, log), false, "kill switch");
});

test("auth/me switch never throws: read errors and a missing column are false", async () => {
  const log = { warn: () => {} };
  const throwing = { from: () => { throw new Error("socket hang up"); } } as never;
  assert.equal(await listMatchV2ForUser(throwing, { id: COUNSELOR, role: "counselor" }, log), false);
  assert.equal(await listMatchV2ForUser(fakeSvc({ counselor: { data: null, error: { code: "42703" } } }).client, { id: COUNSELOR, role: "counselor" }, log), false);
  assert.equal(await listMatchV2ForUser(null, { id: STUDENT, role: "student" }, log), false);
});
