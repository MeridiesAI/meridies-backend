import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../../src/lib/errors.js";
import { forgetFreeTextLookups, freeTextLookupCount } from "../../src/lib/highSchoolProfile.js";
import aiRoutes from "../../src/routes/ai.js";
import highSchoolProfileRoutes from "../../src/routes/highSchoolProfile.js";
import {
  DEFAULT_PRIVACY,
  assertAiAllowed,
  assertStudentAiTools,
  isStudentToolModule,
  readPracticeSettingsFor,
  toPrivacySettings,
} from "../../src/lib/practiceSettings.js";

// Students use the consultant AI tools (Build College Lists, Coherence, Activities Build, the scholarship Ask box)
// only when their counselor's practice has switched "Let students use AI tools" on. Off is the default, and every
// way of not knowing the answer is off too.

// intake-fill (the questionnaire's AI fill) joined the four on 2026-11-28 (sweep X2/A9): only student screens call it.
const STUDENT_TOOLS = ["narrative-coherence", "concierge", "college-list", "scholarship-match", "intake-fill"] as const;

/** A request as the gate sees it. The unit env has no service key, so a student's switches come from the RPC. */
function student(rpc: unknown, over: { counselorId?: string | null } = {}) {
  return {
    profile: { role: "student", counselor_id: over.counselorId === undefined ? "c1" : over.counselorId },
    auth: { userId: "s1" },
    db: { rpc: async () => ({ data: rpc, error: null }) },
  } as unknown as FastifyRequest;
}
const counselor = () => ({ profile: { role: "counselor" }, auth: { userId: "c1" } }) as unknown as FastifyRequest;
const on = { ai_summaries: true, auto_parse_documents: true, student_ai_tools: true };
const off = { ai_summaries: true, auto_parse_documents: true, student_ai_tools: false };
const refused = (e: unknown) => e instanceof HttpError && e.statusCode === 403;
const refusedWithWords = (e: unknown) =>
  refused(e) && /turned on AI tools/.test((e as HttpError).message) && (e as HttpError).code === "student_ai_tools_off";
const notConnected = (e: unknown) =>
  refused(e) && (e as HttpError).code === "counselor_not_connected" && /connect first/.test((e as HttpError).message);

test("student AI tools default off, and only a literal true turns them on", () => {
  assert.equal(DEFAULT_PRIVACY.studentAiTools, false);
  assert.equal(toPrivacySettings(null).studentAiTools, false);
  assert.equal(toPrivacySettings({}).studentAiTools, false, "a database without the column");
  assert.equal(toPrivacySettings({ student_ai_tools: "true" }).studentAiTools, false);
  assert.equal(toPrivacySettings({ student_ai_tools: null }).studentAiTools, false);
  assert.equal(toPrivacySettings({ student_ai_tools: true }).studentAiTools, true);
  assert.deepEqual({ ...toPrivacySettings(null) }, { ...DEFAULT_PRIVACY });
});

test("the five tool modules are the student tools; nothing else is", () => {
  for (const m of STUDENT_TOOLS) assert.equal(isStudentToolModule(m), true, m);
  for (const m of ["resume", "profile-summary", "link-digest", "list-explain", "chat", "profile-update", "college-research", "essay-advice"] as const) {
    assert.equal(isStudentToolModule(m as never), false, m);
  }
});

test("a student is refused every tool module while the switch is off", async () => {
  for (const m of STUDENT_TOOLS) {
    await assert.rejects(assertAiAllowed(student(off), m), refusedWithWords, m);
  }
});

test("a student gets every tool module once the switch is on", async () => {
  for (const m of STUDENT_TOOLS) await assertAiAllowed(student(on), m);
});

test("a student is refused when the practice's answer can't be read, or has no such switch (fail closed)", async () => {
  // An older my_practice_ai_settings() that doesn't know the key.
  await assert.rejects(assertAiAllowed(student({ ai_summaries: true, auto_parse_documents: true }), "narrative-coherence"), refusedWithWords);
  // No answer at all (not a student of an approved counselor, a read error).
  await assert.rejects(assertAiAllowed(student(null), "narrative-coherence"), refused);
  // No counselor.
  await assert.rejects(assertAiAllowed(student(on, { counselorId: null }), "narrative-coherence"), refused);
});

test("the switch changes nothing for the summary and document modules a student already used", async () => {
  await assertAiAllowed(student(off), "profile-summary");
  await assertAiAllowed(student(off), "resume");
  // Their own switches still decide those.
  await assert.rejects(assertAiAllowed(student({ ...off, ai_summaries: false }), "resume"), refused);
});

test("a counselor is never held by the student switch", async () => {
  for (const m of STUDENT_TOOLS) await assertAiAllowed(counselor(), m);
});

// ---- No approved counselor, no AI (sweep 2026-11-28, X2): every module, gated or not ----

/** Modules a student reaches that sit in no switch's set (school profile lookup, Profile Update, essay advice before it went counselor-only). */
const UNGATED = ["college-research", "profile-update", "essay-advice", "chat"] as const;

test("a student with no counselor, or one Meridies hasn't approved, gets no AI at all: 403 counselor_not_connected", async () => {
  for (const m of [...UNGATED, ...STUDENT_TOOLS, "resume", "link-digest", "file-filing", "submission-review"] as const) {
    // my_practice_ai_settings() answers null for a student whose counselor isn't approved (and for a read it can't do).
    await assert.rejects(assertAiAllowed(student(null), m), notConnected, `${m}: unapproved counselor`);
    // No counselor at all: refused before anything is read.
    await assert.rejects(assertAiAllowed(student(on, { counselorId: null }), m), notConnected, `${m}: no counselor`);
  }
});

test("a student of an approved counselor still runs the ungated modules, whatever the student switch says", async () => {
  for (const m of UNGATED) {
    await assertAiAllowed(student(off), m);
    await assertAiAllowed(student(on), m);
  }
});

test("a counselor's ungated modules read no practice settings (nothing new on their path)", async () => {
  // counselor() has no db: a practice read would throw.
  for (const m of UNGATED) await assertAiAllowed(counselor(), m);
});

test("assertStudentAiTools: counselors pass without a read; a student needs the switch", async () => {
  await assertStudentAiTools(counselor());
  await assert.rejects(assertStudentAiTools(student(off)), refusedWithWords);
  await assert.rejects(assertStudentAiTools(student(null)), refused);
  await assertStudentAiTools(student(on));
});

// ---- Reading the switch on the service client (deploy order: the code can land before the column) ----

type Result = { data: unknown; error: unknown };
function fakeService(results: Result[]) {
  const selects: string[] = [];
  const client = {
    from: () => ({
      select: (cols: string) => {
        selects.push(cols);
        const next = results.shift() ?? { data: null, error: { code: "XX000" } };
        const b = { eq: () => b, maybeSingle: async () => next };
        return b;
      },
    }),
  };
  return { client, selects };
}

test("reading a practice row asks for the new column", async () => {
  const { client, selects } = fakeService([{ data: { ai_summaries: true, auto_parse_documents: false, students_see_shared_reports: true, student_ai_tools: true }, error: null }]);
  const s = await readPracticeSettingsFor(client as never, "f1", "c1");
  assert.equal(s?.studentAiTools, true);
  assert.equal(s?.autoParseDocuments, false);
  assert.equal(selects.length, 1);
  assert.match(selects[0]!, /student_ai_tools/);
});

test("before the migration the read retries without the column: summaries still answered, tools off", async () => {
  const { client, selects } = fakeService([
    { data: null, error: { code: "42703", message: 'column "student_ai_tools" does not exist' } },
    { data: { ai_summaries: false, auto_parse_documents: true, students_see_shared_reports: true }, error: null },
  ]);
  const s = await readPracticeSettingsFor(client as never, null, "c1");
  assert.equal(s?.aiSummaries, false, "the practice's other switches are still honoured");
  assert.equal(s?.studentAiTools, false);
  assert.equal(selects.length, 2);
  assert.doesNotMatch(selects[1]!, /student_ai_tools/);
});

test("any other read error is no answer, not the defaults", async () => {
  const { client, selects } = fakeService([{ data: null, error: { code: "XX000", message: "boom" } }]);
  assert.equal(await readPracticeSettingsFor(client as never, "f1", "c1"), null);
  assert.equal(selects.length, 1);
});

test("a practice with no row gets the defaults, tools off", async () => {
  const { client } = fakeService([{ data: null, error: null }]);
  const s = await readPracticeSettingsFor(client as never, "f1", "c1");
  assert.deepEqual({ ...s }, { ...DEFAULT_PRIVACY });
});

// ---- The routes (sweep 2026-11-28, X2/A9) ----

/** The two routes on a bare Fastify app, signed in as `who`; `touched` records every table and RPC the request read. */
async function routesAs(who: { role: "student" | "counselor"; counselorId?: string | null; practice?: unknown }) {
  const touched: string[] = [];
  const app = Fastify();
  app.decorate("authenticate", async (request: FastifyRequest) => {
    request.auth = { userId: "s1", token: "t" } as FastifyRequest["auth"];
    request.profile = { id: "s1", role: who.role, counselor_id: who.counselorId === undefined ? "c1" : who.counselorId } as unknown as FastifyRequest["profile"];
    request.db = {
      from: (table: string) => {
        touched.push(table);
        const b = {
          select: () => b,
          eq: () => b,
          maybeSingle: async () => ({ data: table === "profiles" ? { high_school: "B1-student-ai-limits High", high_school_id: null, hometown: "Austin, TX" } : null, error: null }),
        };
        return b;
      },
      rpc: async (fn: string) => {
        touched.push(`rpc:${fn}`);
        return { data: who.practice ?? null, error: null };
      },
    } as unknown as FastifyRequest["db"];
  });
  app.setErrorHandler((err: FastifyError | ZodError | HttpError, _request, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: "Invalid request" });
    if (err instanceof HttpError) return reply.code(err.statusCode).send(err.code ? { error: err.message, code: err.code } : { error: err.message });
    return reply.code((err as FastifyError).statusCode ?? 500).send({ error: err.message });
  });
  await app.register(aiRoutes, { prefix: "/ai" });
  await app.register(highSchoolProfileRoutes, { prefix: "/high-school-profile" });
  const post = async (url: string, payload: object) => {
    const r = await app.inject({ method: "POST", url, payload });
    return { status: r.statusCode, body: r.json() as Record<string, unknown> };
  };
  return { post, touched };
}

test("POST /ai/essay-advice is counselor-only: a student is refused before anything is read", async () => {
  const { post, touched } = await routesAs({ role: "student", practice: on });
  const ids = { studentId: "11111111-1111-4111-8111-111111111111", essayId: "22222222-2222-4222-8222-222222222222" };
  const r = await post("/ai/essay-advice", ids);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "Only counselors can do that");
  assert.deepEqual(touched, []);
});

test("POST /high-school-profile/find: a student with no approved counselor gets 403 counselor_not_connected, no web search", async () => {
  forgetFreeTextLookups();
  for (const who of [{ role: "student" as const }, { role: "student" as const, counselorId: null }]) {
    const { post, touched } = await routesAs(who);
    const r = await post("/high-school-profile/find", {});
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.code, "counselor_not_connected");
    assert.match(String(r.body.error), /connect first/);
    // The school was read, the gate asked, and nothing went further (no ai_runs row, no model call, nothing remembered).
    assert.ok(touched.includes("profiles"));
  }
  assert.equal(freeTextLookupCount(), 0);
});
