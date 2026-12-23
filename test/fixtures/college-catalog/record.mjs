/**
 * Records test/fixtures/college-catalog/recorded.json: a small catalog as
 * public.college_catalog_snapshot() writes it, and what public.search_colleges
 * and public.match_college_names answer over it. test/unit/college-catalog.test.ts
 * holds the in-memory port (src/lib/collegeCatalog.ts) to those answers.
 *
 * Run it again after a change to the search SQL, against a LOCAL throwaway
 * database with every migration applied:
 *   DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node test/fixtures/college-catalog/record.mjs
 * Everything happens in one transaction that is rolled back.
 */
import { writeFileSync } from "node:fs";
import pg from "pg";
import { isLocalUrl } from "../../../scripts/seed/local-only.mjs";

const url = process.env.DB_URL ?? "";
if (!isLocalUrl(url)) throw new Error("DB_URL must be a local database");

// name, aliases, city, state, control, size, rate, test policy
const SCHOOLS = [
  ["Harvard University", ["Harvard"], "Cambridge", "MA", "private", 7100, 0.0342, "required"],
  ["Massachusetts Institute of Technology", ["MIT"], "Cambridge", "MA", "private", 4600, 0.0396, "required"],
  ["University of California-Berkeley", ["UC Berkeley", "Cal"], "Berkeley", "CA", "public", 33000, 0.1166, "blind"],
  ["University of California-Los Angeles", ["UCLA"], "Los Angeles", "CA", "public", 32000, 0.0857, "blind"],
  ["California Institute of Technology", ["Caltech"], "Pasadena", "CA", "private", 1000, 0.0269, "required"],
  ["University of Michigan-Ann Arbor", ["UMich", "U of M"], "Ann Arbor", "MI", "public", 32000, 0.1769, "optional"],
  ["Michigan State University", ["MSU"], "East Lansing", "MI", "public", 39000, 0.88, "optional"],
  ["Michigan Technological University", ["Michigan Tech"], "Houghton", "MI", "public", 5700, 0.9311, "optional"],
  ["St. John's University-New York", ["St Johns"], "Queens", "NY", "private", 15000, 0.8505, "optional"],
  ["St. John's College", ["SJC"], "Annapolis", "MD", "private", 500, 0.5, null],
  ["Columbia University in the City of New York", ["Columbia"], "New York", "NY", "private", 8800, 0.0395, "optional"],
  ["Columbia College", [], "Columbia", "MO", "private", 4000, null, null],
  ["Columbia College", [], "Columbia", "SC", "private", 900, 0.99, null],
  ["Colgate University", [], "Hamilton", "NY", "private", 3000, 0.12, "optional"],
  ["Cornell University", ["Cornell"], "Ithaca", "NY", "private", 15700, 0.0747, "required"],
  ["Universidad de Puerto Rico-Recinto de Río Piedras", ["UPR Río Piedras"], "San Juan", "PR", "public", 13000, 0.57, "required"],
  ["Texas A&M University-College Station", ["TAMU", "Texas A&M"], "College Station", "TX", "public", 57000, 0.63, "optional"],
  ["Spelman College", [], "Atlanta", "GA", "private", 2400, 0.28, "optional"],
  ["University of Pennsylvania", ["Penn", "UPenn"], "Philadelphia", "PA", "private", 10000, 0.0587, "required"],
  ["Pennsylvania State University-Main Campus", ["Penn State", "PSU"], "University Park", "PA", "public", 42000, 0.5467, "optional"],
  ["Northern Virginia Community College", ["NOVA"], "Annandale", "VA", "public", 31000, null, null],
  ["3D Art & Design Institute", ["3D"], null, null, "private-for-profit", null, null, null],
];
const TITLES = [["1107", "Computer Science."], ["1101", "Computer and Information Sciences, General."], ["1419", "Mechanical Engineering."], ["5138", "Registered Nursing, Nursing Administration, Nursing Research and Clinical Nursing."], ["5401", "History."], ["5202", "Business Administration, Management and Operations."]];

const QUERIES = ["", "co", "col", "columbia", "columbia college", "michigan", "univ of michgan", "berkly", "uc b", "cal tech", "caltech", "st johns", "St. John's", "rio piedras", "Río", "penn", "penn state", "psu", "texas a m", "cambridge", "comp sci", "nursing", "histor", "3d", "u", "zzzz", "university", "new york ma", "harvrad"];
const FILTERS = [
  { q: "", f: { states: ["CA", "NY"] }, sort: null },
  { q: "university", f: { control: ["public"], admitRate: { min: 0, max: 0.57 } }, sort: "admit-rate" },
  { q: "", f: { majors: ["Computer", "5401"] }, sort: "enrollment" },
  { q: "", f: { majors: ["Nursing"], enrollment: { min: 5000, max: 2147483647 } }, sort: "name" },
  { q: "", f: { near: { lat: 40.7128, lng: -74.006, miles: 250 } }, sort: "distance" },
  { q: "", f: { netPrice: { max: 20000, band: "0-30000" } }, sort: "net-price" },
  { q: "", f: { netPrice: { max: 20000, band: "" } }, sort: "net-price" },
  { q: "", f: { setting: ["city", "suburb"], testPolicy: ["optional", "blind"] }, sort: null },
  { q: "", f: { student: { sat: 1400, gpa: 3.8 } }, sort: "admit-rate" },
  { q: "", f: { student: { sat: null, gpa: 3.8 }, fit: ["target", "likely"] }, sort: null },
  { q: "", f: { student: { sat: null, gpa: null }, fit: ["reach"] }, sort: null },
  { q: "", f: { hbcu: true }, sort: null },
  { q: "", f: { womenOnly: true }, sort: null },
  { q: "", f: { religious: true }, sort: null },
  { q: "", f: { superscore: ["sat", "both"] }, sort: null },
  { q: "", f: { cssProfile: true }, sort: null },
  { q: "", f: { stars: false }, sort: null },
  { q: "university", f: {}, sort: null, limit: 5, offset: 5 },
  { q: "university", f: {}, sort: "relevance", limit: 5, offset: 500 },
];
const NAMES = ["UPenn", "U Michigan", "University of Michigan", "Cal Tech", "St. John's", "Columbia", "Harvrd University", "Río Piedras", "penn state", "nowhere at all"];

const id = (i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
const db = new pg.Client(url);
await db.connect();
await db.query("begin");
try {
  await db.query("delete from public.colleges");
  for (const [i, [name, aka, city, state, control, size, rate, policy]] of SCHOOLS.entries()) {
    await db.query(
      "insert into public.colleges (id, name, slug, aka, city, state, control, size, acceptance_rate, test_policy, unitid) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [id(i), name, `school-${i}`, aka, city, state, control, size, rate, policy, 100000 + i]
    );
    if (i % 7 !== 6) {
      await db.query(
        `insert into public.college_stats (college_id, unitid, admit_rate, sat_ebrw_25, sat_ebrw_75, sat_math_25, sat_math_75, act_25, act_75,
           undergrad_enrollment, control, locale, religious_affiliation, hbcu, women_only, latitude, longitude, avg_net_price,
           net_price_by_income, data_year, source_url, source_verified_at)
         values ($1,$2,$3,$4,$5,$6,$7,28,33,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16,'2024','https://example.org','2026-09-01T00:00:00Z')`,
        [id(i), 100000 + i, i % 5 === 4 ? null : rate, i % 3 ? 600 + i : null, 700 + i, 610 + i, 760, i % 4 === 3 ? null : size, control, [11, 21, 32, 43][i % 4],
          i % 6 === 2 ? 30 : null, name === "Spelman College", i % 9 === 8 ? null : 42.36 - i * 0.7, -71.06 - i * 2.1, 9000 + i * 1300,
          i % 2 ? { "0-30000": 4000 + i * 1700, "30001-48000": null } : {}]
      );
    }
    for (const [t, [cip, title]] of TITLES.entries()) {
      if ((i * 5 + t * 3) % 4 === 0)
        await db.query("insert into public.college_fields_of_study (college_id, cip_code, title, credential_level, source_verified_at) values ($1,$2,$3,3,now())", [id(i), cip, title]);
    }
    if (i % 4 === 0)
      await db.query("insert into public.college_list_profiles (college_id, latitude, longitude, campus_setting, sat_mid, gpa_mid, field_areas) values ($1,$2,$3,'Suburban',$4,3.7,'{Engineering}')", [id(i), 41 - i * 0.6, -75.5 - i, 1350 + i]);
    if (i % 5 === 0)
      await db.query("insert into public.college_policies (college_id, superscore, css_profile_required, stars_required) values ($1,$2,$3,$4)", [id(i), ["sat", "both", "none", null, "act"][i / 5], i % 2 === 0, i % 2 ? null : false]);
  }
  const snapshot = (await db.query("select public.college_catalog_snapshot(null) as s")).rows[0].s;
  snapshot.version = "recorded";
  const searches = [];
  for (const c of [...QUERIES.map((q) => ({ q, f: {}, sort: null })), ...FILTERS]) {
    const { rows } = await db.query("select * from public.search_colleges($1,$2::jsonb,$3,$4,$5)", [c.q, JSON.stringify(c.f), c.sort, c.limit ?? 48, c.offset ?? 0]);
    searches.push({ ...c, total: rows.length ? Number(rows[0].total_count) : null, hits: rows.map((r) => [r.college_id, r.match_tier, r.odds === null ? null : Number(r.odds), r.fit, r.miles === null ? null : Number(r.miles)]) });
  }
  const names = Object.fromEntries((await db.query("select * from public.match_college_names($1)", [NAMES])).rows.map((r) => [r.name, r.college_id]));
  writeFileSync(new URL("./recorded.json", import.meta.url), JSON.stringify({ snapshot, searches, names, asked: NAMES }) + "\n");
  console.log(searches.length, "searches,", Object.keys(names).length, "names");
} finally {
  await db.query("rollback");
  await db.end();
}
