// List builder v2 phase 4: the Common Data Set numbers (20261229000001). Public college data: every signed-in user
// reads it, a pending counselor nothing, no client writes it; only the import script (service role) does.
// Database only: no API needed.
import { check, rest, sql, user } from "./harness.mjs";

const counselor = await user("cds-counselor");
const student = await user("cds-student", "student");
const college = await sql(`select id from public.colleges order by name limit 1`);
const year = 2000 + Math.floor(Math.random() * 90);
const insert = (over = "") =>
  sql(`insert into public.college_cds (college_id, unitid, source_year, section, field_key, value, method, quote, source_url)
       values ('${college}', 999999, ${year}, 'C1', 'c1_applied', 12480, 'pdf-ai', 'Total first-time first-year applied 12,480', ${over || "'https://example.edu/cds.pdf'"})`);

try {
  await insert();
  for (const [who, u] of [["an approved counselor", counselor], ["a student", student]]) {
    const r = await rest(u.token, "GET", `/rest/v1/college_cds?select=field_key,value&college_id=eq.${college}&source_year=eq.${year}`);
    check(`${who} reads college_cds`, r.status === 200 && Array.isArray(r.body) && r.body.length === 1, `${r.status} ${JSON.stringify(r.body)}`);
  }
  const pending = await user("cds-pending", "counselor", { approved: false });
  const pr = await rest(pending.token, "GET", `/rest/v1/college_cds?select=field_key&college_id=eq.${college}&source_year=eq.${year}`);
  check("a pending counselor reads nothing", pr.status >= 400 || (Array.isArray(pr.body) && pr.body.length === 0), `${pr.status}`);

  const ins = await rest(counselor.token, "POST", `/rest/v1/college_cds`, {
    college_id: college, unitid: 999999, source_year: year, section: "C1", field_key: "c1_admitted", value: 1, method: "manual", source_url: "https://example.edu/x.pdf",
  });
  check("a counselor can't insert", ins.status >= 400, `${ins.status}`);
  await rest(counselor.token, "PATCH", `/rest/v1/college_cds?college_id=eq.${college}&source_year=eq.${year}`, { value: 1 });
  await rest(counselor.token, "DELETE", `/rest/v1/college_cds?college_id=eq.${college}&source_year=eq.${year}`);
  const left = await sql(`select value::text from public.college_cds where college_id = '${college}' and source_year = ${year}`);
  check("a counselor can't update or delete", left === "12480", left);

  let refused = false;
  try {
    await sql(`delete from public.college_cds where college_id = '${college}' and source_year = ${year}`);
    await insert(`'http://example.edu/cds.pdf'`);
  } catch {
    refused = true;
  }
  check("a non-https source_url is refused", refused);
} finally {
  await sql(`delete from public.college_cds where college_id = '${college}' and source_year = ${year}`);
}
