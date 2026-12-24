import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import Fastify from "fastify";
import { collegeRefOf, hubEventOf, savedCalendarItems } from "../../src/lib/eventReads.js";
import { ifAvailable, resetAvailability } from "../../src/lib/ifAvailable.js";
import { rankSimilar, toProfile } from "../../src/lib/similarColleges.js";
import myEventRoutes from "../../src/routes/myEvents.js";

beforeEach(resetAvailability);

const listing = (over: Record<string, unknown> = {}) => ({
  id: "e1", name: "Campus tour", kind: "campus-tour", host: "Cornell", start_date: "2027-01-10", end_date: null, start_time: "10:00:00",
  end_time: null, time_zone: "America/New_York", place: "Ithaca", url: "https://cornell.edu/visit", created_by: null, firm_id: null, audience: "student", ...over,
});
const photo = {
  college_id: "c1", storage_path: "1/a.jpg", thumb_path: "1/b.jpg", width: 10, height: 5, credit: "Ana", license: "CC BY 4.0", license_url: null,
  source_url: "https://commons.wikimedia.org/x", commons_title: "File:X.jpg",
};

test("a college read with its photo and logo is the card the separate reads made", () => {
  const ref = collegeRefOf({ id: "c1", slug: "cornell", name: "Cornell University", aka: ["Cornell"], photo, logo: { college_id: "c1", storage_path: "1/logo.png", checked_at: "x" } });
  assert.equal(ref.shortName, "Cornell");
  assert.equal(ref.photo?.alt, "Cornell University campus");
  assert.match(ref.logoUrl ?? "", /1\/logo\.png$/);
  const bare = collegeRefOf({ id: "c1", slug: "cornell", name: "Cornell University", aka: null, photo: null, logo: { college_id: "c1", storage_path: null, checked_at: "x" } });
  assert.deepEqual([bare.photo, bare.logoUrl], [null, null]);
});

test("a listing carries its college and only the save it was read with", () => {
  const saved = hubEventOf({ ...listing(), college_ref: null, save: { targets: ["meridies"], reminder: "1d", saved_at: "2027-01-01" } }, "me");
  assert.deepEqual([saved.college, saved.saved?.targets], [null, ["meridies"]]);
  assert.equal(hubEventOf({ ...listing(), save: null }, "me").saved, null);
});

/** Records the filters and answers `rows`. */
function savesDb(rows: unknown[]) {
  const asked: unknown[][] = [];
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "contains", "lte"]) b[m] = (...args: unknown[]) => (asked.push([m, ...args]), b);
  b.limit = async () => ({ data: rows, error: null });
  return { db: { from: (t: string) => (asked.push(["from", t]), b) } as never, asked };
}

test("saved events are one read of the caller's own saves, in the window, earliest first", async () => {
  const { db, asked } = savesDb([
    { event_id: "late", event: listing({ id: "late", start_date: "2027-01-20" }) },
    { event_id: "over", event: listing({ id: "over", start_date: "2026-12-01" }) },
    { event_id: "long", event: listing({ id: "long", start_date: "2026-12-20", end_date: "2027-01-03" }) },
    { event_id: "early", event: listing({ id: "early", start_date: "2027-01-05", college_ref: { id: "c1", slug: "s", name: "Cornell University", aka: [] } }) },
  ]);
  const items = await savedCalendarItems(db, "me", { from: "2027-01-01", to: "2027-01-31" });
  assert.deepEqual(items.map((i) => i.ref), ["long", "early", "late"]);
  assert.equal(items[1]!.school, "Cornell University");
  assert.deepEqual(asked.filter((a) => a[0] === "from").map((a) => a[1]), ["hub_event_saves"]);
  assert.ok(asked.some((a) => a[0] === "eq" && a[1] === "profile_id" && a[2] === "me"), "keyed by the caller, not only by RLS");
  assert.ok(asked.some((a) => a[0] === "lte" && a[1] === "event.start_date" && a[2] === "2027-01-31"));
});

test("a read the database can't do yet is null for a minute, then asked again; any other failure throws", async () => {
  let asked = 0;
  const missing = async () => (asked++, { data: null, error: { code: "PGRST202", message: "no function" } });
  assert.equal(await ifAvailable("x", missing, 1_000), null);
  assert.equal(await ifAvailable("x", missing, 60_000), null);
  assert.equal(asked, 1);
  assert.deepEqual(await ifAvailable("x", async () => ({ data: [1], error: null }), 61_001), [1]);
  await assert.rejects(ifAvailable("y", async () => ({ data: null, error: { code: "XX000", message: "broken" } })), /Database error/);
});

test("a stats row ranks the same whichever read it came from", () => {
  const listed = [toProfile({ college_id: "a", admit_rate: "0.1", sat_total_25: 1400, sat_total_75: 1500, control: "private" })];
  assert.deepEqual(listed[0], { id: "a", admitRate: 0.1, satMid: 1450, control: "private" });
  const near = toProfile({ college_id: "b", admit_rate: 0.12, sat_total_25: 1400, sat_total_75: 1500, control: "private" });
  assert.deepEqual(rankSimilar(listed, [near], 6).map((x) => [x.id, x.similarTo]), [["b", "a"]]);
});

// ---- GET /me/events over my_events_rows (20261223200002) ----

const ME = "00000000-0000-4000-8000-000000000001";

function studentApp(rpc: (name: string, args: Record<string, unknown>) => Promise<unknown>, details: unknown[] = []) {
  const tables: string[] = [];
  const from = (table: string) => {
    tables.push(table);
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "gte", "lte", "is", "not", "or", "order", "limit"]) b[m] = () => b;
    b.in = async () => ({ data: details, error: null });
    return b;
  };
  const app = Fastify();
  app.decorateRequest("auth", null as never);
  app.decorateRequest("db", null as never);
  app.decorateRequest("profile", null as never);
  app.decorate("authenticate", (async (request: Record<string, unknown>) => {
    request.auth = { userId: ME };
    request.profile = { role: "student" };
    request.db = { from, rpc };
  }) as never);
  app.register(myEventRoutes, { prefix: "/me/events" });
  return { app, tables };
}

const fresh = new Date().toISOString();
const collegeRow = (id: string, name: string) => ({ id, slug: name.toLowerCase(), name, aka: [], website: null, visit_url: `https://${id}.edu/visit`, visit_url_checked_at: fresh, photo: null, logo: null });
const eventRows = (over: Record<string, unknown>) => ({ events: [], list: [], colleges: [], offerings: [], stats: [], candidates: [], ...over });

test("a college the student typed is matched, asked for, and shown like a listed one", async () => {
  const asked: unknown[] = [];
  const { app } = studentApp(async (name, args) => {
    if (name === "match_college_names") return { data: [{ name: "MIT", college_id: "c2" }], error: null };
    asked.push(args.p_also);
    const colleges = [collegeRow("c1", "Alpha"), ...((args.p_also as string[]).includes("c2") ? [collegeRow("c2", "Beta")] : [])];
    return { data: eventRows({ list: [{ student_id: ME, college_id: "c1", name: "Alpha" }, { student_id: ME, college_id: null, name: "MIT" }], colleges }), error: null };
  });
  const body = (await app.inject({ url: "/me/events" })).json();
  await app.close();
  assert.deepEqual(asked, [[], ["c2"]]);
  assert.equal(body.listedColleges, 2);
  assert.deepEqual(body.visitPages.map((v: { college: { id: string } }) => v.college.id), ["c1", "c2"]);
});

test("with every college picked from the catalog it is one ask, then the similar colleges' own rows", async () => {
  let asks = 0;
  const stat = (college_id: string, admit_rate: number) => ({ college_id, admit_rate, sat_total_25: 1400, sat_total_75: 1500, control: "private" });
  const similar = { ...collegeRow("c9", "Gamma"), offerings: [{ id: "o1", college_id: "c9", kind: "campus-tour", title: "Tour", schedule: null, url: "https://c9.edu/tour", checked_at: fresh }] };
  const { app, tables } = studentApp(
    async (name) => {
      assert.equal(name, "my_events_rows");
      asks++;
      return {
        data: eventRows({
          list: [{ student_id: ME, college_id: "c1", name: "Alpha" }],
          colleges: [collegeRow("c1", "Alpha")],
          stats: [stat("c1", 0.1)],
          candidates: [{ ...stat("c9", 0.12), name: "Gamma", website: "https://c9.edu", visit_url_checked_at: fresh }],
        }),
        error: null,
      };
    },
    [similar]
  );
  const body = (await app.inject({ url: "/me/events" })).json();
  await app.close();
  assert.equal(asks, 1);
  assert.deepEqual(tables, ["colleges"]);
  assert.deepEqual(body.similar.map((s: { college: { id: string }; similarTo: { id: string }; offerings: unknown[] }) => [s.college.id, s.similarTo.id, s.offerings.length]), [["c9", "c1", 1]]);
  assert.deepEqual(body.offerings, []);
});
