// A student's data in one trip (lib/studentReads.ts). What must never change: who gets an answer. A one-trip row is
// used only for the student themselves or their primary counselor; everyone else goes through the separate check,
// which decides and words the refusal. Real routes and a real supabase-js client over a fetch stub.
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key-000000";

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { ZodError } from "zod";

const { HttpError } = await import("../../src/lib/errors.js");
const { settlesViewAccess, studentInQuestion } = await import("../../src/lib/guards.js");
const { MISSING_TTL_MS, many, one, readStudent, resetStudentReads } = await import("../../src/lib/studentReads.js");
const { polygonFromRow } = await import("../../src/lib/studentPage.js");
const { setupFactsFromRow } = await import("../../src/lib/studentSetup.js");
const { studentPracticeSettings } = await import("../../src/lib/practiceSettings.js");
const { default: studentPageRoutes } = await import("../../src/routes/studentPage.js");

type Row = Record<string, unknown>;
const COUNSELOR = "00000000-0000-4000-8000-000000000001";
const STUDENT = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";

let calls: { method: string; path: string; query: URLSearchParams; body: string | null }[] = [];
let answer: (path: string, query: URLSearchParams, method: string) => { status?: number; body: unknown };
const realFetch = globalThis.fetch;
const realNow = Date.now;

beforeEach(() => {
  calls = [];
  resetStudentReads();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace("/rest/v1/", "");
    if (path === "rpc/consume_rate_limit") return new Response("true", { headers: { "content-type": "application/json" } });
    calls.push({ method, path, query: url.searchParams, body: typeof init?.body === "string" ? init.body : null });
    const { status = 200, body } = answer(path, url.searchParams, method);
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const db = () =>
  createClient("http://127.0.0.1:54321", "test-anon-key-000000000000", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (i, o) => fetch(i, o) },
  });
const asking = (role: string, userId: string) => ({ profile: { role }, auth: { userId } }) as unknown as FastifyRequest;

function app(role: "counselor" | "student", userId: string) {
  const a = Fastify();
  a.decorateRequest("auth", null as never);
  a.decorateRequest("db", null as never);
  a.decorateRequest("profile", null as never);
  a.decorate("authenticate", (async (request: FastifyRequest) => {
    request.auth = { userId, token: "t" } as never;
    request.profile = { id: userId, role } as never;
    request.db = db() as never;
  }) as never);
  a.setErrorHandler((err, _req, reply: FastifyReply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) return reply.code(400).send({ error: "invalid" });
    return reply.code(500).send({ error: String(err) });
  });
  a.register(studentPageRoutes, { prefix: "/student-page" });
  return a;
}
const embeds = (q: URLSearchParams) => (q.get("select") ?? "").includes("(");

test("a row settles access only for the student and their primary counselor", () => {
  const row = { id: STUDENT, counselor_id: COUNSELOR };
  assert.equal(settlesViewAccess(asking("counselor", COUNSELOR), STUDENT, row), true);
  assert.equal(settlesViewAccess(asking("student", STUDENT), STUDENT, row), true);
  assert.equal(settlesViewAccess(asking("counselor", OTHER), STUDENT, row), false, "a collaborator or a stranger");
  assert.equal(settlesViewAccess(asking("counselor", COUNSELOR), STUDENT, null), false, "no row");
  assert.equal(settlesViewAccess(asking("counselor", COUNSELOR), OTHER, row), false, "another student's row");
  assert.equal(settlesViewAccess(asking("counselor", COUNSELOR), STUDENT, { id: STUDENT, counselor_id: null }), false);
});

test("which student is asked about, before any read", () => {
  assert.equal(studentInQuestion(asking("student", STUDENT), undefined), STUDENT);
  assert.equal(studentInQuestion(asking("student", STUDENT), STUDENT), STUDENT);
  assert.equal(studentInQuestion(asking("student", STUDENT), OTHER), null);
  assert.equal(studentInQuestion(asking("counselor", COUNSELOR), STUDENT), STUDENT);
  assert.equal(studentInQuestion(asking("counselor", COUNSELOR), undefined), null);
});

test("the primary counselor's note is one trip", async () => {
  answer = () => ({ body: [{ id: STUDENT, counselor_id: COUNSELOR, note: { body: "hi", updated_at: "2026-12-01" } }] });
  const res = await app("counselor", COUNSELOR).inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { body: "hi", updatedAt: "2026-12-01" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.query.get("id"), `eq.${STUDENT}`);
});

test("a stranger gets the check's own 404 and nothing that was read", async () => {
  // RLS hides the row from both reads.
  answer = () => ({ body: [] });
  const res = await app("counselor", OTHER).inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error, "That student isn't on your roster");
  assert.ok(!calls.some((c) => c.path === "student_private_notes"));
});

test("a row that shows someone else's student is never answered from: the check decides", async () => {
  const secret = { id: STUDENT, counselor_id: COUNSELOR, note: { body: "secret", updated_at: null } };
  // Not shared with them: refused, though the one-trip read came back with a note.
  answer = (path, q) => ({ body: path === "profiles" ? [embeds(q) ? secret : { id: STUDENT, counselor_id: COUNSELOR }] : [] });
  const refused = await app("counselor", OTHER).inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(refused.statusCode, 404);
  assert.ok(!refused.body.includes("secret"));

  // Shared with them: the check passes and the separate read answers.
  answer = (path, q) => {
    if (path === "profiles") return { body: [embeds(q) ? secret : { id: STUDENT, counselor_id: COUNSELOR }] };
    if (path === "student_collaborators") return { body: [{ student_id: STUDENT, access: "read" }] };
    return { body: [{ body: "shared note", updated_at: null }] };
  };
  const shared = await app("counselor", OTHER).inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(shared.statusCode, 200);
  assert.equal(shared.json().body, "shared note");
});

test("a student naming another student is refused before anything is read", async () => {
  answer = () => ({ body: [] });
  const a = app("student", STUDENT);
  for (const page of ["info", "polygon", "polygon/years"]) {
    const res = await a.inject({ url: `/student-page/${OTHER}/${page}` });
    assert.equal(res.statusCode, 403, page);
    assert.equal(res.json().error, "You can only access your own record", page);
  }
  assert.equal(calls.length, 0);
});

test("a failed one-trip read falls back to the check and the separate reads", async () => {
  answer = (path, q) => {
    if (path === "profiles" && embeds(q)) return { status: 400, body: { code: "PGRST200", message: "no relationship" } };
    if (path === "profiles") return { body: [{ id: STUDENT, counselor_id: COUNSELOR }] };
    return { body: [{ body: "old path", updated_at: null }] };
  };
  const a = app("counselor", COUNSELOR);
  const first = await a.inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(first.json().body, "old path");
  assert.equal(calls.length, 3);
  // The missing relationship is remembered, so the next request doesn't pay for the failed read.
  calls = [];
  await a.inject({ url: `/student-page/${STUDENT}/note` });
  assert.equal(calls.length, 2);
});

test("a missing schema is tried again after a while; any other failure at the next request", async () => {
  const read = { name: "t", select: "full_name" };
  answer = () => ({ status: 400, body: { code: "42703", message: "no such column" } });
  assert.equal(await readStudent(db(), STUDENT, read), null);
  assert.equal(await readStudent(db(), STUDENT, read), null);
  assert.equal(calls.length, 1);
  const later = realNow() + MISSING_TTL_MS + 1;
  Date.now = () => later;
  answer = () => ({ body: [{ id: STUDENT }] });
  assert.deepEqual(await readStudent(db(), STUDENT, read), { id: STUDENT });

  answer = () => ({ status: 400, body: { code: "57014", message: "timeout" } });
  assert.equal(await readStudent(db(), STUDENT, read), null);
  answer = () => ({ body: [{ id: STUDENT }] });
  assert.deepEqual(await readStudent(db(), STUDENT, read), { id: STUDENT });
});

test("embedded rows read the same as a list or a single object", () => {
  assert.deepEqual(many([{ a: 1 }]), [{ a: 1 }]);
  assert.deepEqual(many({ a: 1 }), [{ a: 1 }]);
  assert.deepEqual(many(null), []);
  assert.deepEqual(one([{ a: 1 }]), { a: 1 });
  assert.equal(one([]), null);
  assert.equal(one(undefined), null);
});

const axis = (over: Row) => ({ id: "a", key: "testing", label: "Testing", source: "default", hidden: false, sort_order: 1, auto_score: 50, manual_score: null, ai_rationale: "why", ...over });
const onFile = (axes: Row[]): Row => ({
  id: STUDENT, axes, academics: { sat_superscore: 1600 }, courses: [], activities: [], awards: [], essays: [{ status: "final" }], recs: [],
});

test("the counselor's polygon stores only the scores that moved, and seeds through the separate path", async () => {
  answer = () => ({ status: 204, body: null });
  const axes = [axis({}), axis({ id: "b", key: "essays", auto_score: 100 }), axis({ id: "c", key: "mine", source: "custom" })];
  const p = await polygonFromRow(db(), onFile(axes), { persist: true });
  assert.deepEqual(p?.axes.map((a) => a.autoScore), [100, 100, 50]);
  assert.deepEqual(calls.map((c) => [c.method, c.query.get("id"), c.body]), [["PATCH", "eq.a", '{"auto_score":100}']]);
  assert.equal(await polygonFromRow(db(), onFile([]), { persist: true }), null, "no axes yet: the defaults must be seeded");
});

test("the student's polygon writes nothing and carries no AI reasoning", async () => {
  answer = () => ({ status: 500, body: {} });
  const p = await polygonFromRow(db(), onFile([axis({}), axis({ id: "h", key: "arts", hidden: true })]), { persist: false });
  assert.equal(calls.length, 0);
  assert.equal(p?.axes[0]!.autoScore, 100);
  assert.equal(p?.axes[0]!.aiRationale, null);
  assert.deepEqual(p?.hidden, []);
  assert.equal((await polygonFromRow(db(), onFile([]), { persist: false }))?.axes.length, 0);
});

test("a hidden strength profile answers 403 with its code and none of the data", async () => {
  answer = () => ({ body: [{ ...onFile([axis({})]), counselor_id: COUNSELOR, settings: { hidden_by_counselor: true } }] });
  const res = await app("student", STUDENT).inject({ url: `/student-page/${STUDENT}/polygon` });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "Your consultant has hidden your strength profile", code: "polygon_hidden" });
});

test("Getting started's facts from one row", () => {
  const none = { high_school: null, skipped: null, answers: null, academics: null, personal: null, scores: [], polygon: [], recommend: [], activities: [], awards: [], guardians: [], meetings: [], colleges: [] };
  assert.deepEqual(setupFactsFromRow(none), {
    academics: false, polygon: false, recommend: false, activities: false, guardian: false, meeting: false, colleges: false, details: false, profile: true,
  });
  assert.equal(setupFactsFromRow({ ...none, academics: { gpa_weighted: null, gpa_unweighted: null } }).academics, false);
  assert.equal(setupFactsFromRow({ ...none, academics: { gpa_weighted: null, gpa_unweighted: 0 } }).academics, true);
  assert.equal(setupFactsFromRow({ ...none, scores: [{ id: "1" }] }).academics, true);
  assert.equal(setupFactsFromRow({ ...none, awards: [{ id: "1" }] }).activities, true);
  assert.equal(setupFactsFromRow({ ...none, high_school: " ", personal: { intended_majors: ["CS"] } }).details, false);
  assert.equal(setupFactsFromRow({ ...none, high_school: "Ridge", personal: { intended_majors: [] } }).details, false);
  assert.equal(setupFactsFromRow({ ...none, high_school: "Ridge", personal: { intended_majors: ["CS"] } }).details, true);
  assert.equal(setupFactsFromRow({ ...none, skipped: true }).profile, false);
  assert.equal(setupFactsFromRow({ ...none, skipped: true, answers: { a: 1 } }).profile, false, "one stray answer is not the core");
  assert.equal(setupFactsFromRow({ ...none, skipped: true, answers: { gpaType: "x", rigorCount: "1", testStatus: "y", activityCount: "2", majorCertainty: "z" } }).profile, true);
});

test("a student's practice switches are one query, and every doubt is no answer", async () => {
  const on = { ai_summaries: true, auto_parse_documents: false, students_see_shared_reports: true, student_ai_tools: true };
  const link = (counselor: Row | null, counselorId: string = COUNSELOR) => ({ body: [{ counselor_id: counselorId, counselor }] });
  const approved = { role: "counselor", counselor_approved_at: "2026-01-01", firm_id: null, own: null, firm: null };
  const ask = () => studentPracticeSettings(STUDENT, COUNSELOR);

  answer = () => link({ ...approved, own: on });
  assert.deepEqual(await ask(), { aiSummaries: true, autoParseDocuments: false, studentsSeeSharedReports: true, studentAiTools: true });
  assert.equal(calls.length, 1);

  answer = () => link({ ...approved, firm_id: "f1", own: on, firm: { practice: null } });
  assert.equal((await ask())?.studentAiTools, false, "a firm member's own row never stands in for the firm's");
  answer = () => link({ ...approved, firm_id: "f1", firm: { practice: [on] } });
  assert.equal((await ask())?.studentAiTools, true);

  answer = () => link({ ...approved, counselor_approved_at: null, own: on });
  assert.equal(await ask(), null, "a counselor not approved");
  answer = () => link({ ...approved, own: on }, OTHER);
  assert.equal(await ask(), null, "the link moved since the request's copy");
  answer = () => ({ body: [] });
  assert.equal(await ask(), null, "no such student");
  answer = () => ({ status: 500, body: { message: "down" } });
  assert.equal(await ask(), null, "an outage");
});
