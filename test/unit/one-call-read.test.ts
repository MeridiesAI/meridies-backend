// lib/oneCallRead.ts: a page's rows in one database call, and the table reads behind it (ids in slices, every page).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  ID_CHUNK,
  NO_FUNCTION_TTL_MS,
  PAGE,
  forgetMissingFunctions,
  oneCallRead,
  readByStudent,
  readPages,
  readSlots,
} from "../../src/lib/oneCallRead.js";

beforeEach(forgetMissingFunctions);

const caller = (answer: () => { data?: unknown; error?: unknown }) => {
  const calls: [string, unknown][] = [];
  const warned: unknown[] = [];
  const request = {
    log: { warn: (o: unknown) => warned.push(o) },
    db: {
      rpc: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return { data: null, error: null, ...answer() };
      },
    },
  } as never;
  return { request, calls, warned };
};

test("oneCallRead: the function's value, asked with the caller's own client", async () => {
  const { request, calls } = caller(() => ({ data: [{ id: "a" }] }));
  assert.deepEqual(await oneCallRead(request, "f", { p: 1 }), [{ id: "a" }]);
  assert.deepEqual(calls, [["f", { p: 1 }]]);
});

test("oneCallRead: an empty answer is an answer, not a reason to read the tables", async () => {
  const { request } = caller(() => ({ data: [] }));
  assert.deepEqual(await oneCallRead(request, "f"), []);
});

test("oneCallRead: a missing function is remembered for a while, quietly, then asked for again", async () => {
  for (const code of ["PGRST202", "42883"]) {
    forgetMissingFunctions();
    let there = false;
    const { request, calls, warned } = caller(() => (there ? { data: ["row"] } : { error: { code } }));
    assert.equal(await oneCallRead(request, "f", {}, 1000), null);
    assert.equal(await oneCallRead(request, "f", {}, 1000 + NO_FUNCTION_TTL_MS - 1), null);
    assert.equal(calls.length, 1);
    there = true;
    assert.deepEqual(await oneCallRead(request, "f", {}, 1000 + NO_FUNCTION_TTL_MS), ["row"]);
    assert.deepEqual(warned, []);
  }
});

test("oneCallRead: one missing function says nothing about another", async () => {
  const { request, calls } = caller(() => ({ error: { code: "PGRST202" } }));
  await oneCallRead(request, "f", {}, 0);
  await oneCallRead(request, "g", {}, 0);
  assert.deepEqual(calls.map(([fn]) => fn), ["f", "g"]);
});

test("oneCallRead: any other failure is logged and falls back, and isn't remembered", async () => {
  const { request, calls, warned } = caller(() => ({ error: { code: "57014" } }));
  assert.equal(await oneCallRead(request, "f"), null);
  assert.equal(await oneCallRead(request, "f"), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(warned[0], { code: "57014", fn: "f" });
});

test("readPages: every page until a short one, never past the cap, and the first error as it came", async () => {
  const total = 2 * PAGE + 7;
  const asked: [number, number][] = [];
  const page = async (from: number, to: number) => {
    asked.push([from, to]);
    return { data: Array.from({ length: Math.max(0, Math.min(to + 1, total) - from) }, (_, i) => ({ n: from + i })), error: null };
  };
  const all = await readPages(page);
  assert.equal(all.data.length, total);
  assert.equal(new Set(all.data.map((r) => r.n)).size, total);
  assert.deepEqual(asked, [[0, PAGE - 1], [PAGE, 2 * PAGE - 1], [2 * PAGE, 3 * PAGE - 1]]);
  assert.equal((await readPages(page, undefined, PAGE + 500)).data.length, PAGE + 500);
  const failed = await readPages(async () => ({ data: null, error: { code: "42703" } }));
  assert.deepEqual(failed, { data: [], error: { code: "42703" } });
});

/** A table of `perStudent` rows each, answering the way PostgREST does: filtered, ranged, never over its row cap. */
function table(perStudent: number) {
  const slices: string[][] = [];
  const orders: string[] = [];
  const db = {
    from: () => {
      let ids: string[] = [];
      const query = {
        select: () => query,
        in: (_key: string, slice: string[]) => ((ids = slice), slices.push(slice), query),
        eq: () => query,
        order: (column: string) => (orders.push(column), query),
        range: async (from: number, to: number) => {
          const rows = ids.flatMap((id) => Array.from({ length: perStudent }, (_, n) => ({ student_id: id, n })));
          return { data: rows.slice(from, Math.min(to + 1, from + PAGE)), error: null };
        },
      };
      return query;
    },
  } as never;
  return { db, slices, orders };
}

test("readByStudent: 400 students are asked about in short slices and no row is lost to the cap", async () => {
  const ids = Array.from({ length: 400 }, (_, i) => `s${i}`);
  const { db, slices } = table(12);
  const { data, error } = await readByStudent(db, ids, { table: "t", columns: "*" });
  assert.equal(error, null);
  assert.equal(data.length, 4800);
  assert.ok(slices.every((s) => s.length <= ID_CHUNK));
  for (const id of ["s0", "s99", "s100", "s399"]) {
    assert.deepEqual(data.filter((r) => r.student_id === id).map((r) => r.n), Array.from({ length: 12 }, (_, n) => n));
  }
});

test("readByStudent: no students asks nothing", async () => {
  const { db, slices } = table(1);
  assert.deepEqual(await readByStudent(db, [], { table: "t", columns: "*" }), { data: [], error: null });
  assert.equal(slices.length, 0);
});

test("readSlots: never more at once than allowed, every job runs, and a failure gives its slot back", async () => {
  const slot = readSlots(3);
  let now = 0;
  let most = 0;
  const jobs = Array.from({ length: 20 }, (_, i) =>
    slot(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1));
      now -= 1;
      if (i % 5 === 0) throw new Error("no");
      return i;
    }).catch(() => -1)
  );
  assert.equal((await Promise.all(jobs)).filter((v) => v >= 0).length, 16);
  assert.equal(most, 3);
});
