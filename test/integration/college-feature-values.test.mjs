// List builder v2: one college attribute value per source (20261222000001). Catalog data: every signed-in user reads
// it, no client writes it. The crawl's college_core_features rows are mirrored as the 'scraped' row by a trigger, and a
// scrape never touches an official row. Which row counts is decided in code (test/unit/feature-precedence.test.ts).
// Database only: no API needed.
import { check, rest, sql, user } from "./harness.mjs";

const counselor = await user("fv-counselor");
const student = await user("fv-student", "student");
const college = await sql(`select id from public.colleges order by name limit 1`);
const key = `fv_${Math.random().toString(36).slice(2, 8)}`;
const row = (source) =>
  sql(`select coalesce(json_agg(json_build_object('value', value, 'quote', quote) ), '[]'::json) from public.college_feature_values
        where college_id = '${college}' and feature_key = '${key}' and source_type = '${source}'`).then(JSON.parse);

try {
  // ---- Reads and writes ----
  for (const [who, u] of [["an approved counselor", counselor], ["a student", student]]) {
    const r = await rest(u.token, "GET", `/rest/v1/college_feature_values?select=college_id,feature_key,source_type,value&limit=1`);
    check(`${who} reads college_feature_values`, r.status === 200 && Array.isArray(r.body), `${r.status}`);
  }
  const pending = await user("fv-pending", "counselor", { approved: false });
  const pr = await rest(pending.token, "GET", `/rest/v1/college_feature_values?select=college_id&limit=1`);
  check("a pending counselor reads nothing", pr.status >= 400 || (Array.isArray(pr.body) && pr.body.length === 0), `${pr.status}`);

  const ins = await rest(counselor.token, "POST", `/rest/v1/college_feature_values`, { college_id: college, feature_key: key, source_type: "ipeds", value: 1 });
  check("a counselor can't insert", ins.status >= 400, `${ins.status}`);

  // ---- The crawl's row is mirrored as 'scraped' ----
  await sql(`insert into public.college_core_features (college_id, feature_key, value, quote) values ('${college}', '${key}', 0.9, 'from the site')`);
  let s = await row("scraped");
  check("a college_core_features insert lands as the scraped row", s.length === 1 && Number(s[0].value) === 0.9 && s[0].quote === "from the site", JSON.stringify(s));

  const upd = await rest(counselor.token, "PATCH", `/rest/v1/college_feature_values?college_id=eq.${college}&feature_key=eq.${key}`, { value: 0 });
  const after = await row("scraped");
  check("a counselor can't update", upd.status >= 400 || Number(after[0]?.value) === 0.9, `${upd.status}`);
  const del = await rest(counselor.token, "DELETE", `/rest/v1/college_feature_values?college_id=eq.${college}&feature_key=eq.${key}`);
  check("a counselor can't delete", (await row("scraped")).length === 1, `${del.status}`);

  // ---- A scrape never replaces official data ----
  await sql(`insert into public.college_feature_values (college_id, feature_key, source_type, source_year, value, raw)
             values ('${college}', '${key}', 'ipeds', 2023, 0.3, 12.5)`);
  await sql(`insert into public.college_core_features (college_id, feature_key, value, quote) values ('${college}', '${key}', 0.95, 'newer scrape')
             on conflict (college_id, feature_key) do update set value = excluded.value, quote = excluded.quote, extracted_at = now()`);
  const official = await row("ipeds");
  s = await row("scraped");
  check("a scrape never replaces official data: both rows kept, the official one untouched",
    official.length === 1 && Number(official[0].value) === 0.3 && s.length === 1 && Number(s[0].value) === 0.95, JSON.stringify({ official, s }));

  // ---- A cleared crawl feature removes only the scraped row ----
  await sql(`delete from public.college_core_features where college_id = '${college}' and feature_key = '${key}'`);
  check("deleting the crawl's row removes the scraped row only", (await row("scraped")).length === 0 && (await row("ipeds")).length === 1);

  // ---- Checks ----
  let refused = false;
  try {
    await sql(`insert into public.college_feature_values (college_id, feature_key, source_type, value) values ('${college}', '${key}', 'niche', 0.5)`);
  } catch {
    refused = true;
  }
  check("an unknown source type is refused", refused);
  refused = false;
  try {
    await sql(`insert into public.college_feature_values (college_id, feature_key, source_type, value) values ('${college}', '${key}', 'cds', 1.5)`);
  } catch {
    refused = true;
  }
  check("a value outside 0-1 is refused", refused);
} finally {
  await sql(`delete from public.college_core_features where feature_key = '${key}'`);
  await sql(`delete from public.college_feature_values where feature_key = '${key}'`);
}
