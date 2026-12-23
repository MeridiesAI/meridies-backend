import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { resetAvailability } from "../../src/lib/ifAvailable.js";
import workItemRoutes, { type WorkItemDto } from "../../src/routes/workItems.js";

// GET /work-items over public.work_queue_rows (20261223200003) and over the tables: the same queue.

type Row = Record<string, unknown>;
const ME = "00000000-0000-4000-8000-000000000001";
const S1 = "00000000-0000-4000-8000-0000000000a1";
const S2 = "00000000-0000-4000-8000-0000000000a2";
const BOSS = "00000000-0000-4000-8000-0000000000b1";

const item = (over: Row) => ({
  id: "w", counselor_id: ME, assigned_by: ME, student_id: null, kind: "task", title: "T", detail: null, owner: "counselor", due_date: null, due_time: null,
  repeat: "none", done: false, done_at: null, source: "Added by you", family_report_id: null, meeting_id: null, created_at: "2026-12-01T00:00:00+00:00", ...over,
});
const items = [item({ id: "w1", student_id: S1, meeting_id: "m1", due_time: "14:30:00" }), item({ id: "w2", assigned_by: BOSS })];
const reports = [{ id: "r1", title: "Weekly report", student_id: S1, created_at: "2026-12-02T00:00:00+00:00" }];
const meetings = [
  { id: "m1", title: "Linked", student_id: S1, starts_at: "2026-12-24T15:00:00+00:00", created_at: "2026-12-01T00:00:00+00:00" },
  { id: "m2", title: "Check-in", student_id: S2, starts_at: "2026-12-25T15:00:00+00:00", created_at: "2026-12-01T00:00:00+00:00" },
];
const followups = [{ id: "f1", title: "Call back", due_on: "2026-12-24", contact_id: "k1", created_at: "2026-12-01T00:00:00+00:00", contact: { student_name: "Riley" } }];
const confirmed = [{ accepted_by: S1, full_name: "Ana" }, { accepted_by: S2, full_name: null }];
// Ana has a GPA, an activity and a meeting on file; the other student has nothing.
const names: Record<string, string> = { [ME]: "Pat", [S1]: "Ana Ruiz", [BOSS]: "Bo Lee" };
const named = (id: unknown) => (typeof id === "string" && names[id] ? { full_name: names[id] } : null);

function app(rpc: (name: string, args: Row) => Promise<unknown>, tables: Record<string, Row[]> | null) {
  const from = (table: string) => {
    if (!tables) assert.fail(`read ${table} by itself`);
    let cols = "";
    const b: Record<string, unknown> = {};
    for (const m of ["eq", "neq", "gte", "lte", "is", "in", "not", "or", "order", "limit"]) b[m] = () => b;
    b.select = (c: string) => ((cols = c), b);
    b.maybeSingle = async () => ({ data: null, error: null });
    b.then = (ok: (v: unknown) => unknown) =>
      Promise.resolve({ data: table === "meetings" && cols === "student_id" ? [{ student_id: S1 }] : (tables[table] ?? []), error: null }).then(ok);
    return b;
  };
  const a = Fastify();
  a.decorateRequest("auth", null as never);
  a.decorateRequest("db", null as never);
  a.decorateRequest("profile", null as never);
  a.decorate("authenticate", (async (request: Row) => {
    request.auth = { userId: ME };
    request.profile = { role: "counselor" };
    request.db = { from, rpc };
  }) as never);
  a.register(workItemRoutes, { prefix: "/work-items" });
  return a;
}
const queue = async (a: ReturnType<typeof app>, query = "includeDerived=true") => {
  const res = await a.inject({ url: `/work-items?${query}` });
  await a.close();
  return { status: res.statusCode, rows: res.json() as WorkItemDto[] };
};
const settle = (rows: WorkItemDto[]) => rows.map((r) => (r.origin === "setup" ? { ...r, createdAt: "now" } : r));

const answer = {
  items, reports, meetings, followups, confirmed, names,
  facts: [
    { student_id: S1, academics: true, polygon: false, recommend: false, activities: true, guardian: false, meeting: true },
    { student_id: S2, academics: false, polygon: false, recommend: false, activities: false, guardian: false, meeting: false },
  ],
};

test("one call makes the queue the separate reads made", async () => {
  resetAvailability();
  const calls: Row[] = [];
  const once = await queue(app(async (name, args) => (calls.push({ name, ...args }), { data: answer, error: null }), null));
  assert.equal(once.status, 200);
  assert.deepEqual(calls.map((c) => [c.name, c.p_student, c.p_include_done]), [["work_queue_rows", null, false]]);

  resetAvailability();
  const tables = {
    counselor_work_items: items.map((i) => ({ ...i, student: named(i.student_id), assignee: named(i.counselor_id), assigner: named(i.assigned_by) })),
    family_reports: reports.map((r) => ({ ...r, student: named(r.student_id) })),
    meetings: meetings.map((m) => ({ ...m, student: named(m.student_id) })),
    pipeline_followups: followups,
    invitations: confirmed,
    student_academics: [{ student_id: S1 }],
    activities: [{ student_id: S1 }],
  };
  const missing = async () => ({ data: null, error: { code: "PGRST202", message: "no function" } });
  const apart = await queue(app(missing, tables));
  assert.deepEqual(settle(once.rows), settle(apart.rows));

  assert.deepEqual(once.rows.map((r) => r.id).slice(0, 5), ["w1", "w2", "family-report:r1", "meeting:m2", "pipeline-followup:f1"]);
  assert.equal(once.rows[0]!.dueTime, "14:30");
  assert.deepEqual(once.rows[1]!.assignedBy, { id: BOSS, name: "Bo Lee" });
  // Nothing on file asks all six; Ana only what is missing.
  assert.equal(once.rows.filter((r) => r.origin === "setup" && r.studentId === S2).length, 6);
  assert.deepEqual(once.rows.filter((r) => r.origin === "setup" && r.studentId === S1).map((r) => r.id.split(":").pop()), ["polygon", "recommend", "guardian"]);
});

test("a student the caller can't view is a 404, whatever the queue read meanwhile", async () => {
  resetAvailability();
  const res = await queue(app(async () => ({ data: answer, error: null }), {}), `includeDerived=true&studentId=${S2}`);
  assert.equal(res.status, 404);
});
