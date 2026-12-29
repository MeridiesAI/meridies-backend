import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cip6Group, cip6InGroup, cip6Title, isKnownCip6, normalizeCip6, searchCip6 } from "../../src/lib/cip6.js";
import { CIP6_TITLES } from "../../src/lib/cip6Titles.js";
import { parseCsv } from "../../src/lib/ingest/ipeds.js";
import { cip6Of, completionsUrl, COMPLETIONS_ENTRY, mapCompletions, planCompletions, writeCompletions } from "../../src/lib/ingest/ipedsCompletions.js";
import { readCompletions } from "../../src/lib/listV2Completions.js";

const fixture = () => parseCsv(readFileSync(new URL("../fixtures/completions-sample.csv", import.meta.url), "utf8"));

// ---- The file ----

test("cip6Of keeps 6-digit codes only, without the dot", () => {
  assert.equal(cip6Of("11.0701"), "110701");
  assert.equal(cip6Of(" 01.0000 "), "010000");
  assert.equal(cip6Of("99"), null);
  assert.equal(cip6Of("11.07"), null);
  assert.equal(cip6Of("110701"), null);
  assert.equal(cip6Of(undefined), null);
});

test("the URL and zip entry follow NCES's names", () => {
  assert.equal(completionsUrl("2024"), "https://nces.ed.gov/ipeds/datacenter/data/C2024_A.zip");
  assert.ok(COMPLETIONS_ENTRY.test("C2024_a.csv"));
  assert.ok(COMPLETIONS_ENTRY.test("c2024_a_rv.csv"));
  assert.ok(!COMPLETIONS_ENTRY.test("c2024_b.csv"));
});

test("bachelor's rows only, first and second majors folded into one row per school-program", () => {
  const rows = mapCompletions(fixture());
  const by = new Map(rows.map((r) => [`${r.unitid}:${r.cip6}`, r]));
  assert.equal(rows.length, 5);
  // First major 25, second major 3; the master's row (AWLEVEL 7) is skipped.
  assert.deepEqual(by.get("100654:110701"), { unitid: 100654, cip6: "110701", awards: 25, secondMajorAwards: 3 });
  // Only second majors: still offered, 0 first-major degrees.
  assert.deepEqual(by.get("100654:261302"), { unitid: 100654, cip6: "261302", awards: 0, secondMajorAwards: 2 });
  // Reported with no graduates this year.
  assert.deepEqual(by.get("100654:500701"), { unitid: 100654, cip6: "500701", awards: 0, secondMajorAwards: null });
  assert.equal(by.get("100663:110701")?.awards, 140);
  // The "99" grand total, a blank count, an associate's row and a bad unitid never make a row.
  assert.ok(!rows.some((r) => r.cip6.startsWith("99") || r.cip6 === "520201"));
});

// ---- Planning and writing, on a fake database ----

function fakeDb(colleges: { id: string; unitid: number }[]) {
  const upserts: { table: string; rows: Record<string, unknown>[]; onConflict?: string }[] = [];
  const reads: string[][] = [];
  const db = {
    from(table: string) {
      return {
        select() {
          return {
            in(_col: string, vals: number[]) {
              reads.push(vals.map(String));
              return Promise.resolve({ data: colleges.filter((c) => vals.includes(c.unitid)), error: null });
            },
          };
        },
        upsert(rows: Record<string, unknown>[], opts?: { onConflict?: string }) {
          upserts.push({ table, rows, onConflict: opts?.onConflict });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  return { db: db as never, upserts, reads };
}

test("only schools in the catalog are written, keyed to college ids, with the year and source", async () => {
  const { db } = fakeDb([
    { id: "c-1", unitid: 100654 },
    { id: "c-2", unitid: 100663 },
  ]);
  const plan = await planCompletions(db, mapCompletions(fixture()), "2024", "2026-12-28T00:00:00.000Z");
  assert.equal(plan.matchedSchools, 2);
  assert.equal(plan.unmatchedSchools, 1);
  assert.equal(plan.rows.length, 4);
  assert.deepEqual(
    plan.rows.find((r) => r.college_id === "c-1" && r.cip6 === "110701"),
    {
      college_id: "c-1",
      cip6: "110701",
      data_year: 2024,
      awards: 25,
      second_major_awards: 3,
      source_url: "https://nces.ed.gov/ipeds/datacenter/data/C2024_A.zip",
      source_verified_at: "2026-12-28T00:00:00.000Z",
    }
  );
});

test("writes upsert on the primary key in chunks, so a re-run rewrites the same rows", async () => {
  const { db, upserts } = fakeDb([{ id: "c-1", unitid: 100654 }]);
  const plan = await planCompletions(db, mapCompletions(fixture()), "2024", "2026-12-28T00:00:00.000Z");
  assert.equal(await writeCompletions(db, plan.rows, 2), 3);
  assert.equal(await writeCompletions(db, plan.rows, 2), 3);
  assert.equal(upserts.length, 4);
  assert.ok(upserts.every((u) => u.table === "college_completions" && u.onConflict === "college_id,cip6,data_year"));
  assert.deepEqual(upserts.slice(0, 2).flatMap((u) => u.rows), upserts.slice(2).flatMap((u) => u.rows));
});

test("a failed catalog read or write throws with the code only", async () => {
  const bad = { from: () => ({ select: () => ({ in: () => Promise.resolve({ data: null, error: { code: "57014", message: "secret detail" } }) }), upsert: () => Promise.resolve({ error: { code: "23514" } }) }) } as never;
  await assert.rejects(planCompletions(bad, [{ unitid: 1, cip6: "110701", awards: 1, secondMajorAwards: null }], "2024", "x"), /read colleges: 57014/);
  await assert.rejects(writeCompletions(bad, [{ a: 1 }]), /upsert college_completions: 23514/);
});

// ---- The 6-digit CIP list ----

test("the CIP 2020 list is complete, unique and sorted, without the non-major families", () => {
  assert.ok(CIP6_TITLES.length > 1500, `${CIP6_TITLES.length}`);
  const codes = CIP6_TITLES.map(([c]) => c);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual([...codes].sort(), codes);
  assert.ok(codes.every((c) => /^\d{6}$/.test(c)));
  assert.ok(!codes.some((c) => ["21", "32", "33", "34", "35", "36", "37", "53", "60", "61", "99"].includes(c.slice(0, 2))));
  assert.ok(CIP6_TITLES.every(([, t]) => t.length > 0 && !t.endsWith(".") && t !== "Reserved"));
});

test("lookup by code, group and family", () => {
  assert.equal(cip6Title("110701"), "Computer Science");
  assert.equal(cip6Title("11.0701"), "Computer Science");
  assert.equal(cip6Title("261302"), "Marine Biology and Biological Oceanography");
  // Moved in CIP 2020 (from 01.0309's old home): the new code is listed.
  assert.equal(cip6Title("010309"), "Viticulture and Enology");
  assert.equal(cip6Title("999999"), null);
  assert.equal(isKnownCip6("1107"), false);
  assert.equal(normalizeCip6("11-0701"), null);
  assert.equal(cip6Group("110701"), "1107");
  assert.equal(cip6Group("1107"), null);
  const group = cip6InGroup("1107");
  assert.ok(group.length >= 1 && group.every((c) => c.code.startsWith("1107")));
  assert.deepEqual(cip6InGroup("11"), []);
});

test("search finds programs by word starts, best first", () => {
  assert.equal(searchCip6("computer science")[0]?.code, "110701");
  assert.ok(searchCip6("marine bio").some((c) => c.code === "261302"));
  assert.deepEqual(searchCip6("26.1302").map((c) => c.code), ["261302"]);
  assert.deepEqual(searchCip6("x"), []);
  assert.deepEqual(searchCip6("zzzz qqqq"), []);
  assert.equal(searchCip6("studies", 5).length, 5);
});

// ---- The read helper ----

test("readCompletions: one call per 2,000 schools, newest-year programs keyed by college; absent means unknown", async () => {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const db = {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      return Promise.resolve({
        data: [{ college_id: "c-1", data_year: 2024, total_awards: 150, programs: [{ cip: "110701", awards: 120, second_major_awards: 4 }, { cip: "261302", awards: 0, second_major_awards: null }] }],
        error: null,
      });
    },
  };
  const warns: unknown[] = [];
  const out = await readCompletions(db as never, { warn: (o) => warns.push(o) }, ["c-1", "c-2", "c-1"], ["11.0701", "261302", "bad", "110701"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.fn, "list_v2_completions");
  assert.deepEqual(calls[0]!.args, { p_college_ids: ["c-1", "c-2"], p_cips: ["110701", "261302"] });
  assert.deepEqual(out.get("c-1"), {
    dataYear: 2024,
    totalAwards: 150,
    programs: new Map([
      ["110701", { awards: 120, secondMajorAwards: 4 }],
      ["261302", { awards: 0, secondMajorAwards: null }],
    ]),
  });
  assert.equal(out.has("c-2"), false);
  assert.equal(warns.length, 0);

  const many = Array.from({ length: 2500 }, (_, i) => `c-${i}`);
  calls.length = 0;
  await readCompletions(db as never, { warn: () => {} }, many, ["110701"]);
  assert.deepEqual(calls.map((c) => (c.args.p_college_ids as string[]).length), [2000, 500]);
});

test("readCompletions never throws: a missing function or a thrown error is unknown, logged by code", async () => {
  const warns: Record<string, unknown>[] = [];
  const log = { warn: (o: unknown) => warns.push(o as Record<string, unknown>) };
  const missing = { rpc: () => Promise.resolve({ data: null, error: { code: "PGRST202", message: "x" } }) };
  assert.equal((await readCompletions(missing as never, log, ["c-1"], ["110701"])).size, 0);
  const throws = { rpc: () => Promise.reject(Object.assign(new Error("boom"), { code: "ECONNRESET" })) };
  assert.equal((await readCompletions(throws as never, log, ["c-1"], ["110701"])).size, 0);
  assert.deepEqual(warns.map((w) => w.code), ["PGRST202", "ECONNRESET"]);
  const none = { rpc: () => assert.fail("no call for no colleges") };
  assert.equal((await readCompletions(none as never, log, [], ["110701"])).size, 0);
});
