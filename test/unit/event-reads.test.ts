import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { collegeRefOf, hubEventOf, savedCalendarItems } from "../../src/lib/eventReads.js";
import { ifAvailable, resetAvailability } from "../../src/lib/ifAvailable.js";
import { rankSimilar, toProfile } from "../../src/lib/similarColleges.js";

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
