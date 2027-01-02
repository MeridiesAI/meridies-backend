// The one-trip list reads (lib/listReads.ts) and what each route builds from them: missing functions fall back, a
// check refuses before a read answers, and the pure halves match what the single reads used to give.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { audienceInput, filterOptions, readFilterRows, resolveAudience, type FilterRows } from "../../src/lib/blasts.js";
import { practiceFrom } from "../../src/lib/invoiceDocument.js";
import { guardedRead, listRead, resetListReadsForTests, type RpcClient } from "../../src/lib/listReads.js";
import { hasPracticeFolders } from "../../src/lib/practiceFolders.js";
import { trackerPage } from "../../src/routes/pipeline.js";
import { assembleTasks } from "../../src/routes/tasks.js";

beforeEach(resetListReadsForTests);

const answering = (data: unknown, error: { code: string; message?: string } | null = null) => {
  const calls: { fn: string; args: unknown }[] = [];
  const db: RpcClient = { rpc: (fn, args) => (calls.push({ fn, args }), Promise.resolve({ data, error })) };
  return { db, calls };
};

test("listRead answers the function's rows, null included", async () => {
  const { db, calls } = answering({ rows: [1] });
  assert.deepEqual(await listRead(db, "a_read", { p: 1 }), { rows: [1] });
  assert.deepEqual(calls, [{ fn: "a_read", args: { p: 1 } }]);
  assert.equal(await listRead(answering(null).db, "a_read"), null);
});

test("a missing function answers undefined, isn't asked again for a while, and only that one is remembered", async () => {
  for (const code of ["PGRST202", "42883"]) {
    resetListReadsForTests();
    const { db, calls } = answering(null, { code });
    assert.equal(await listRead(db, "a_read"), undefined);
    assert.equal(await listRead(db, "a_read"), undefined);
    assert.equal(calls.length, 1);
    await listRead(db, "b_read");
    assert.equal(calls.length, 2);
  }
});

test("any other database error is thrown, in the route's own words when it has them", async () => {
  await assert.rejects(listRead(answering(null, { code: "42501" }).db, "a_read"), { statusCode: 403 });
  await assert.rejects(listRead(answering(null, { code: "57014" }).db, "a_read"), { statusCode: 500 });
  const own = () => Object.assign(new Error("mine"), { statusCode: 418 }) as never;
  await assert.rejects(listRead(answering(null, { code: "42501" }).db, "a_read", {}, own), { message: "mine" });
});

test("guardedRead: the check's refusal is the answer, even when the read failed first", async () => {
  const later = <T>(ms: number, act: () => T) => new Promise<T>((ok, no) => setTimeout(() => { try { ok(act()); } catch (e) { no(e); } }, ms));
  const refuse = () => { throw new Error("not on your roster"); };
  assert.equal(await guardedRead(later(5, () => "ok"), later(1, () => "rows")), "rows");
  await assert.rejects(guardedRead(later(10, refuse), later(1, () => "rows")), /not on your roster/);
  await assert.rejects(guardedRead(later(10, refuse), later(1, () => { throw new Error("read"); })), /not on your roster/);
  await assert.rejects(guardedRead(Promise.resolve(), later(1, () => { throw new Error("read"); })), /read/);
});

test("tasks get their own steps, files, check and Research flag", () => {
  const children = {
    stages: [
      { id: "s1", deliverable_id: "t1", name: "Outline", sequence: 0 },
      { id: "s2", deliverable_id: "t2", name: "Send", sequence: 0 },
      { id: "s3", deliverable_id: "t1", name: "Draft", sequence: 1 },
    ],
    documents: [{ deliverable_id: "t2", document_id: "d1", role: "reference", document: null }],
    checks: [{ deliverable_id: "t1", check_id: "c1", verdict: "on-track" }],
    academics: new Map(),
    research: new Set(["t2"]),
  };
  const tasks = [
    { id: "t1", student_id: "a", source: "counselor" },
    { id: "t2", student_id: "b", source: "counselor" },
    { id: "t3", student_id: "b", source: "student" },
  ];
  const [one, two, three] = assembleTasks("counselor", tasks, children);
  assert.deepEqual(one.stages.map((s) => s.id), ["s1", "s3"]);
  assert.equal(one.tracker?.id, "c1");
  assert.deepEqual(two.documents.map((d) => d.documentId), ["d1"]);
  assert.deepEqual([one, two, three].map((t) => t.fromResearch), [false, true, false]);
  // Unreadable: every counselor task may be one, a student's own never is. A student is told nothing.
  assert.deepEqual(assembleTasks("counselor", tasks, { ...children, research: null }).map((t) => t.fromResearch), [true, true, false]);
  assert.equal("fromResearch" in assembleTasks("student", tasks, children)[0], false);
});

test("a drive needs its practice folders made only when one of the owner's is missing", () => {
  const mine = ["practice-templates", "policy-research"].map((system_key) => ({ owner_id: "me", system_key }));
  assert.equal(hasPracticeFolders(mine, "me"), true);
  assert.equal(hasPracticeFolders(mine.slice(1), "me"), false);
  assert.equal(hasPracticeFolders(mine, "someone else"), false);
});

const rows: FilterRows = {
  rosterCount: 4,
  years: [{ value: "2027", count: 2 }, { value: " 2027 ", count: 1 }, { value: null, count: 1 }],
  schools: [
    { name: "Brown University", status: "submitted", students: [1, 2] },
    { name: "brown  university", status: "in-progress", students: [2, 3] },
    { name: "Yale", status: "submitted", students: [1] },
  ],
  aid: [
    { fafsa_status: "submitted", css_status: "not-applicable", count: 2 },
    { fafsa_status: "not-started", css_status: null, count: 1 },
  ],
};

test("filter counts: a student once per school however it was typed, and once per status", () => {
  const o = filterOptions(rows);
  assert.deepEqual(o.classYears, [{ value: "2027", count: 3 }]);
  assert.deepEqual(o.schools, [{ value: "Brown University", count: 3 }, { value: "Yale", count: 1 }]);
  assert.deepEqual(o.statuses, [{ value: "in-progress", count: 2 }, { value: "submitted", count: 2 }]);
  assert.deepEqual(o.aidStatuses.fafsa.filter((s) => s.count), [
    { value: "not-started", count: 1 }, { value: "submitted", count: 2 }, { value: "none", count: 1 },
  ]);
  assert.deepEqual(o.aidStatuses.css.find((s) => s.value === "not-applicable"), { value: "not-applicable", count: 2 });
});

/** A database without the one-trip functions, whose list reads stop at `max` rows as PostgREST's max_rows does. */
const tableDb = (tables: Record<string, Record<string, unknown>[]>, max = 1000) =>
  ({
    rpc: () => Promise.resolve({ data: null, error: { code: "PGRST202" } }),
    from(table: string) {
      let ids: string[] | null = null;
      let range: [number, number] = [0, max - 1];
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "is", "order", "limit"]) q[m] = () => q;
      q.in = (_c: string, v: string[]) => ((ids = v), q);
      q.range = (a: number, b: number) => ((range = [a, b]), q);
      q.then = (ok: (v: unknown) => unknown) => {
        const all = (tables[table] ?? []).filter((r) => !ids || ids.includes(String(r.student_id)));
        return Promise.resolve({ data: all.slice(range[0], Math.min(range[1] + 1, range[0] + max)), error: null }).then(ok);
      };
      return q;
    },
  }) as never;

const people = Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, full_name: `Student ${i}`, email: `s${i}@x.test`, grad_year: "2027" }));
// Eight schools each: 1,200 rows for one read of 150 students. Brown is everyone's last.
const lists = people.flatMap((p) => [...Array.from({ length: 7 }, (_, i) => `School ${i}`), "Brown"].map((name) => ({ student_id: p.id, name, status: "in-progress" })));
lists.sort((a, b) => Number(a.name === "Brown") - Number(b.name === "Brown"));

test("more than 1,000 list rows: nobody applying to Brown is left out of the counts or the blast", async () => {
  const db = tableDb({ profiles: people, student_colleges: lists });
  const counts = filterOptions(await readFilterRows(db, "me"));
  assert.equal(counts.schools.find((s) => s.value === "Brown")?.count, 150);
  const r = await resolveAudience(db, "me", audienceInput.parse({ colleges: ["Brown"] }));
  assert.equal(r.recipients.length, 150);
});

test("the one-trip audience: what is asked for, and the same people as the single reads", async () => {
  const guardians = [{ student_id: "s1", full_name: "Ann", email: "ann@x.test", alerts_enabled: true, is_primary: true }];
  const read = { roster: people.slice(0, 3), lists: lists.filter((l) => l.student_id === "s1"), aid: [], guardians };
  const { db, calls } = answering(read);
  const both = await resolveAudience(db as never, "me", audienceInput.parse({ recipientType: "both", classYears: ["2027"] }));
  assert.deepEqual(both.recipients.map((r) => r.email), ["s0@x.test", "s1@x.test", "s2@x.test", "ann@x.test"]);
  assert.deepEqual(calls[0].args, { p_counselor: "me", p_class_years: ["2027"], p_lists: false, p_statuses: null, p_aid: false, p_guardians: true });

  const brown = await resolveAudience(answering(read).db as never, "me", audienceInput.parse({ colleges: ["brown"] }));
  assert.deepEqual(brown.students.map((s) => s.id), ["s1"]);
});

test("the Payment Tracker page from its rows: balances per family, and who has no package yet", () => {
  const at = "2026-12-01T00:00:00Z";
  const all = {
    contacts: [
      { id: "c1", student_name: "Ana", owner_id: "me" },
      { id: "c2", student_name: "Ben", owner_id: "me" },
      { id: "c3", student_name: "Cy", owner_id: "other" },
    ],
    packages: [{ contact_id: "c1", package_name: "Senior", total_cents: 1000, installments: 2 }],
    invoices: [{ id: "i1", contact_id: "c1", number: "1", label: "Deposit", amount_cents: 500, issued_on: "2026-12-01", due_on: "2026-12-05", created_at: at }],
    payments: [{ id: "p1", contact_id: "c1", amount_cents: 200, received_on: "2026-12-02", method: "check", created_at: at }],
    refunds: [],
    cardIssues: [{ contact_id: "c1", kind: "payment_failed", invoice_id: "i1", reason: "Declined", occurred_at: at }],
  };
  const page = trackerPage(all, { today: "2026-12-10", userId: "me", isAdmin: false });
  assert.deepEqual(page.accounts.map((a) => [a.contactId, a.paidCents, a.status]), [["c1", 200, "overdue"]]);
  assert.equal(page.accounts[0].invoices[0].cardFailure?.reason, "Declined");
  assert.deepEqual(page.unbilled, [{ contactId: "c2", studentName: "Ben" }]);
  assert.deepEqual(trackerPage(all, { today: "2026-12-10", userId: "me", isAdmin: true }).unbilled.map((u) => u.contactId), ["c2", "c3"]);
});

test("a practice's header: the firm's name, or a solo counselor's own under their branding", () => {
  assert.deepEqual(practiceFrom({ name: "Hart Prep", logo_url: "https://x/l.png", accent_color: "#112233" }, null), { name: "Hart Prep", logoUrl: "https://x/l.png", accentColor: "#112233" });
  assert.deepEqual(practiceFrom({ logo_url: null, accent_color: "red" }, "Pat Perf"), { name: "Pat Perf", logoUrl: null, accentColor: null });
  assert.deepEqual(practiceFrom(null, null), { name: "Your consultant", logoUrl: null, accentColor: null });
});
