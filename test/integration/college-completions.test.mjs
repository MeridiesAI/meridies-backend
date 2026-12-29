// List builder v2: IPEDS Completions, 6-digit bachelor's programs (20261229400001) and their one-call read,
// list_v2_completions (20261229400002). Catalog data: every signed-in approved user reads it, no client writes it.
// Database only: no API needed.
import { ANON, SB, check, rest, sql, user } from "./harness.mjs";

const counselor = await user("cc-counselor");
const student = await user("cc-student", "student");
// Two catalog schools with no completions rows, so no other suite's data is touched.
const bare = `select id from public.colleges c where not exists (select 1 from public.college_completions x where x.college_id = c.id) order by id`;
const college = await sql(`${bare} limit 1`);
const other = await sql(`${bare} offset 1 limit 1`);
const SRC = "https://nces.ed.gov/ipeds/datacenter/data/C2024_A.zip";

try {
  await sql(`insert into public.college_completions (college_id, cip6, data_year, awards, second_major_awards, source_url, source_verified_at) values
      ('${college}', '110701', 2024, 120, 4, '${SRC}', now()),
      ('${college}', '500701', 2024, 30, null, '${SRC}', now()),
      ('${college}', '261302', 2024, 0, 2, '${SRC}', now()),
      ('${college}', '110701', 2023, 999, null, '${SRC}', now())`);

  // ---- Reads and writes ----
  for (const [who, u] of [["an approved counselor", counselor], ["a student", student]]) {
    const r = await rest(u.token, "GET", `/rest/v1/college_completions?select=cip6,awards&college_id=eq.${college}`);
    check(`${who} reads college_completions`, r.status === 200 && Array.isArray(r.body) && r.body.length === 4, `${r.status}`);
  }
  const pending = await user("cc-pending", "counselor", { approved: false });
  const pr = await rest(pending.token, "GET", `/rest/v1/college_completions?select=cip6&college_id=eq.${college}`);
  check("a pending counselor reads nothing", pr.status >= 400 || (Array.isArray(pr.body) && pr.body.length === 0), `${pr.status}`);
  const ins = await rest(counselor.token, "POST", `/rest/v1/college_completions`, {
    college_id: other, cip6: "110701", data_year: 2024, awards: 1, source_url: SRC, source_verified_at: new Date().toISOString(),
  });
  check("a counselor can't insert", ins.status >= 400, `${ins.status}`);

  // ---- list_v2_completions ----
  const r = await rest(counselor.token, "POST", "/rest/v1/rpc/list_v2_completions", { p_college_ids: [college, other], p_cips: ["110701", "261302"] });
  const rows = Array.isArray(r.body) ? r.body : [];
  const mine = rows.find((x) => x.college_id === college);
  check("list_v2_completions answers one call, a school with no rows absent", r.status === 200 && rows.length === 1 && !!mine, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  check("...newest year only, with its total first-major degrees", mine?.data_year === 2024 && mine?.total_awards === 150, JSON.stringify(mine));
  check(
    "...and only the asked-for codes",
    Array.isArray(mine?.programs) && mine.programs.length === 2 && mine.programs[0].cip === "110701" && mine.programs[0].awards === 120 &&
      mine.programs[0].second_major_awards === 4 && mine.programs[1].cip === "261302" && mine.programs[1].awards === 0,
    JSON.stringify(mine?.programs)
  );
  const anon = await fetch(`${SB}/rest/v1/rpc/list_v2_completions`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_college_ids: [college], p_cips: ["110701"] }),
  });
  check("...and anon can't call it", anon.status === 401 || anon.status === 403 || anon.status === 404, `${anon.status}`);
  const tooMany = await rest(counselor.token, "POST", "/rest/v1/rpc/list_v2_completions", { p_college_ids: [college], p_cips: Array.from({ length: 51 }, (_, i) => String(110000 + i)) });
  check("...and refuses more than 50 codes", tooMany.status === 400, `${tooMany.status}`);

  // ---- Checks ----
  let refused = false;
  try {
    await sql(`insert into public.college_completions (college_id, cip6, data_year, awards, source_url, source_verified_at) values ('${other}', '1107', 2024, 1, '${SRC}', now())`);
  } catch {
    refused = true;
  }
  check("a code that isn't 6 digits is refused", refused);
  refused = false;
  try {
    await sql(`insert into public.college_completions (college_id, cip6, data_year, awards, source_url, source_verified_at) values ('${other}', '110701', 2024, -1, '${SRC}', now())`);
  } catch {
    refused = true;
  }
  check("negative awards are refused", refused);
} finally {
  await sql(`delete from public.college_completions where college_id in ('${college}', '${other}')`);
}
