import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import type { FastifyRequest } from "fastify";
import { buildCatalog, matchCatalogNames, searchCatalog, searchNorm, trigramsOf, type CatalogSnapshot } from "../../src/lib/collegeCatalog.js";
import {
  CATALOG_CHECK_MS,
  CATALOG_MAX_AGE_MS,
  CATALOG_MISSING_MS,
  CatalogNotInstalled,
  CatalogStore,
  MAX_RECORDS,
  setCatalogStore,
  type CatalogSource,
  type CollegeRecord,
} from "../../src/lib/collegeCatalogStore.js";
import { searchQuery } from "../../src/lib/collegesV10.js";
import { loadListSchools, runSearch } from "../../src/routes/collegesV10.js";

// What the SQL answers over a small catalog: test/fixtures/college-catalog/record.mjs.
type Recorded = {
  snapshot: CatalogSnapshot;
  searches: { q: string; f: Record<string, unknown>; sort: string | null; limit?: number; offset?: number; total: number | null; hits: [string, number, number | null, string | null, number | null][] }[];
  names: Record<string, string>;
  asked: string[];
};
const recorded = JSON.parse(readFileSync(new URL("../fixtures/college-catalog/recorded.json", import.meta.url), "utf8")) as Recorded;
const catalog = await buildCatalog(recorded.snapshot);

// ---- The port ------------------------------------------------------------------------------------

test("searchCatalog answers what search_colleges answers, in its order", () => {
  for (const s of recorded.searches) {
    const found = searchCatalog(catalog, { q: s.q, filters: s.f, sort: s.sort, limit: s.limit, offset: s.offset });
    assert.ok(found, `answered in memory: ${JSON.stringify(s.q)}`);
    const label = JSON.stringify({ q: s.q, f: s.f, sort: s.sort, offset: s.offset });
    // Two schools with the very same name have no order in SQL, so they are compared as a set.
    const nameOf = (id: string) => String(catalog.byId.get(id)!.card.name);
    const settle = (rows: Recorded["searches"][number]["hits"]) => rows.map((r) => [nameOf(r[0]), ...r] as const).map((r, i, all) => (all.filter((x) => x[0] === r[0]).length > 1 ? [i, r[0]] : [i, ...r]));
    const mine = found.hits.map((h): Recorded["searches"][number]["hits"][number] => [h.school.id, h.tier, h.odds, h.fit, h.miles]);
    assert.deepEqual(settle(mine), settle(s.hits), label);
    assert.deepEqual([...mine].sort((a, b) => a[0].localeCompare(b[0])), [...s.hits].sort((a, b) => a[0].localeCompare(b[0])), label);
    if (s.total !== null) assert.equal(found.total, s.total, label);
  }
});

test("matchCatalogNames answers what match_college_names answers", () => {
  const { matches, ask } = matchCatalogNames(catalog, recorded.asked);
  assert.deepEqual(ask, []);
  assert.deepEqual(Object.fromEntries(matches), recorded.names);
});

test("what only the database can answer is left to it", () => {
  assert.equal(searchCatalog(catalog, { q: "北京" }), null, "a letter it has no plain form for");
  assert.equal(searchCatalog(catalog, { q: "", filters: { majors: ["北京"] } }), null);
  assert.equal(searchCatalog(catalog, { q: "", filters: { newFilter: true } }), null, "a filter it doesn't know");
  assert.deepEqual(matchCatalogNames(catalog, ["北京大学"]).ask, ["北京大学"]);
});

test("searchNorm and trigramsOf read text as Postgres does", () => {
  const letters = new Map(Object.entries(recorded.snapshot.letters!));
  assert.equal(searchNorm("  St. John’s—Río (A&M) ", letters), "st johns rio a m");
  assert.equal(searchNorm("Mānoa", letters), "manoa");
  assert.equal(searchNorm("日", letters), null);
  assert.deepEqual(trigramsOf("a cat"), ["  a", " a ", "  c", " ca", "cat", "at "]);
});

test("paging never repeats or skips a school", () => {
  const all = searchCatalog(catalog, { q: "", limit: 100 })!;
  const paged = Array.from({ length: Math.ceil(all.total / 5) }, (_, i) => searchCatalog(catalog, { q: "", limit: 5, offset: i * 5 })!.hits).flat();
  assert.deepEqual(paged.map((h) => h.school.id), all.hits.map((h) => h.school.id));
  assert.equal(new Set(paged.map((h) => h.school.id)).size, catalog.schools.length);
});

// ---- The copy: when it is used, refreshed and dropped ----------------------------------------------

const record = (id: string, mark = "a") => ({ id, college: { id, name: mark } }) as unknown as CollegeRecord;

function fake(over: Partial<CatalogSource> = {}) {
  let now = 1_000_000;
  const due: (() => void)[] = [];
  const calls = { snapshot: [] as (string | null)[], records: [] as string[][] };
  const state = { version: "1", mark: "a" };
  const source: CatalogSource = {
    snapshot: async (known) => {
      calls.snapshot.push(known);
      return over.snapshot ? over.snapshot(known) : known === state.version ? null : { ...recorded.snapshot, version: state.version };
    },
    records: async (ids) => {
      calls.records.push(ids);
      return over.records ? over.records(ids) : ids.filter((id) => id !== "none").map((id) => record(id, state.mark));
    },
  };
  const store = new CatalogStore(source, null, () => now, (run) => void due.push(run));
  return { store, calls, state, advance: (ms: number) => (now += ms), runDue: () => due.splice(0).forEach((run) => run()), due };
}

test("nobody waits for the first load, and a check that finds nothing new reads nothing", async () => {
  const f = fake();
  assert.equal(f.store.current(), null);
  await f.store.check();
  assert.equal(f.store.current()?.version, "1");
  f.advance(CATALOG_CHECK_MS);
  const before = f.store.current();
  await f.store.check();
  assert.equal(f.store.current(), before, "the same copy");
  assert.deepEqual(f.calls.snapshot, [null, "1"]);
});

test("a change anywhere shows after the next check, and drops every record", async () => {
  const f = fake();
  await f.store.check();
  assert.equal((await f.store.read(["x"]))!.get("x")!.college.name, "a");
  f.state.version = "2";
  f.state.mark = "b";
  assert.equal((await f.store.read(["x"]))!.get("x")!.college.name, "a", "the kept record, until the check");
  f.advance(CATALOG_CHECK_MS);
  await f.store.check();
  assert.equal(f.store.current()?.version, "2");
  assert.equal((await f.store.read(["x"]))!.get("x")!.college.name, "b");
});

test("a copy that couldn't be checked for five minutes isn't used", async () => {
  let down = false;
  const f = fake({
    snapshot: async (known) => {
      if (down) throw new Error("down");
      return known ? null : { ...recorded.snapshot, version: "1" };
    },
  });
  await f.store.check();
  down = true;
  f.advance(CATALOG_MAX_AGE_MS);
  assert.ok(f.store.current(), "still inside the limit");
  await f.store.check();
  f.advance(1);
  assert.equal(f.store.current(), null);
  down = false;
  f.advance(CATALOG_CHECK_MS);
  f.store.current();
  await f.store.check();
  assert.ok(f.store.current(), "back once the database answers");
});

test("before the migration everything answers null, and is asked for again later", async () => {
  let installed = false;
  const f = fake({
    snapshot: async () => {
      if (!installed) throw new CatalogNotInstalled("snapshot");
      return { ...recorded.snapshot, version: "1" };
    },
  });
  await f.store.check();
  assert.equal(f.store.current(), null);
  assert.equal(await f.store.read(["x"]), null);
  await f.store.check();
  assert.equal(f.calls.snapshot.length, 1, "not asked again yet");
  assert.equal(f.calls.records.length, 0);
  installed = true;
  f.advance(CATALOG_MISSING_MS);
  await f.store.check();
  assert.ok(f.store.current());
  assert.ok(await f.store.read(["x"]));
});

test("records: one read for everyone asking at once, then kept; an unknown school is left out and not kept", async () => {
  const f = fake();
  await f.store.check();
  const [a, b] = await Promise.all([f.store.read(["x"]), f.store.read(["x", "none"])]);
  assert.ok(a!.has("x") && b!.has("x") && !b!.has("none"));
  assert.deepEqual(f.calls.records, [["x"], ["none"]]);
  await f.store.read(["x"]);
  await f.store.read(["none"]);
  assert.deepEqual(f.calls.records, [["x"], ["none"], ["none"]]);
});

test("records: the least recently opened goes first", async () => {
  const f = fake();
  await f.store.check();
  for (let i = 0; i < MAX_RECORDS; i++) await f.store.read([`s${i}`]);
  await f.store.read(["s0"]);
  await f.store.read(["one more"]);
  assert.equal(f.store.size, MAX_RECORDS);
  const before = f.calls.records.length;
  await f.store.read(["s0"]);
  assert.equal(f.calls.records.length, before, "just used, so kept");
  await f.store.read(["s1"]);
  assert.equal(f.calls.records.length, before + 1);
});

test("this process's own change: the school's record goes at once, the snapshot soon and once", async () => {
  const f = fake();
  await f.store.check();
  await f.store.read(["x", "y"]);
  f.state.mark = "b";
  f.store.changed("x");
  f.store.changed("x");
  assert.equal((await f.store.read(["x"]))!.get("x")!.college.name, "b");
  assert.equal((await f.store.read(["y"]))!.get("y")!.college.name, "a", "nobody touched y");
  assert.ok(f.store.current(), "the copy keeps serving meanwhile");
  assert.equal(f.due.length, 1);
  f.runDue();
  await f.store.check();
  assert.deepEqual(f.calls.snapshot, [null, null], "read again without asking whether the version moved");
});

test("a read that began before a change is not kept", async () => {
  let answer: (rows: CollegeRecord[]) => void = () => {};
  const f = fake({ records: () => new Promise((resolve) => (answer = resolve)) });
  await f.store.check();
  const old = f.store.read(["x"]);
  f.store.changed("x");
  const fresh = f.store.read(["x"]);
  answer([record("x", "new")]);
  assert.equal((await fresh)!.get("x")!.college.name, "new");
  assert.deepEqual(f.calls.records, [["x"], ["x"]], "the second reader didn't join the first's read");
  void old;
});

test("a failed records read answers null, so the route reads the tables, and is not remembered", async () => {
  let down = true;
  const f = fake({
    records: async (ids) => {
      if (down) throw new Error("timeout");
      return ids.map((id) => record(id));
    },
  });
  await f.store.check();
  assert.equal(await f.store.read(["x"]), null);
  down = false;
  assert.ok((await f.store.read(["x"]))!.has("x"));
});

// ---- The routes on top ---------------------------------------------------------------------------

afterEach(() => setCatalogStore(null));

/** A caller whose database client may not be touched. */
const noDb = { profile: { role: "student" }, log: console, db: new Proxy({}, { get: (_t, key) => assert.fail(`read the database: ${String(key)}`) }) } as unknown as FastifyRequest;

test("a search is served from memory, with the total and cursor the SQL path gives", async () => {
  const f = fake();
  await f.store.check();
  setCatalogStore(f.store);
  const page = await runSearch(noDb, searchQuery.parse({ q: "university", limit: "5" }));
  assert.equal(page.results.length, 5);
  assert.ok(page.total > 5 && page.nextCursor);
  const past = await runSearch(noDb, searchQuery.parse({ q: "university", cursor: Buffer.from("o:900").toString("base64url") }));
  assert.deepEqual(past, { total: 0, nextCursor: null, results: [] });
  assert.deepEqual(Object.keys(page.results[0]!), [
    "id", "name", "slug", "aka", "initials", "brandColor", "city", "state", "control", "size", "acceptanceRate", "testPolicy",
    "website", "netPrice", "needRating", "meritRating", "satMid", "photo", "logoUrl", "profiled", "matchTier", "miles", "fit",
    "odds", "fitSource", "official",
  ]);
});

test("the list builder gets its own objects, so what it writes on one stays in that request", async () => {
  const f = fake();
  await f.store.check();
  setCatalogStore(f.store);
  const [mine] = await loadListSchools(noDb);
  mine!.supportLevel = "comprehensive";
  mine!.fields.push("Nursing");
  const [theirs] = await loadListSchools(noDb);
  assert.equal(theirs!.supportLevel, undefined);
  assert.deepEqual(theirs!.fields, ["Engineering"]);
});
