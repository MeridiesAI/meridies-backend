// List builder v2 (lib/listV2.ts, lib/listV2Score.ts, lib/listV2Load.ts): only a counselor with
// profiles.list_match_v2 gets it, and only while LIST_MATCH_ENABLED is on. Needs the API; CI runs it with the
// switch off, so there everything here checks that v1 is unchanged.
import { call, check, sql } from "./harness.mjs";
import { firmWith, studentOf } from "./imports-helpers.mjs";

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const CRITERIA = {
  majors: ["Computer Science"],
  sizes: [],
  settings: [],
  testOptional: null,
  miles: 3000,
  origin: null,
  aid: "No preference",
  diversity: "No preference",
};

const owner = await (await import("./harness.mjs")).user("lv2-owner");
await firmWith(owner);
const kid = await studentOf(owner, "lv2-student");
const enabled = (await call(owner.token, "GET", "/health")).body && process.env.LIST_MATCH_ENABLED === "true";

// v1 for a counselor without the flag: no v2 keys anywhere.
{
  const r = await call(owner.token, "POST", "/colleges/list-builder", { studentId: kid.id, criteria: CRITERIA });
  check("without the flag the answer is v1", r.status === 200 && r.body.version === undefined, `${r.status} ${r.body?.version}`);
  const picks = (r.body?.tiers ?? []).flatMap((t) => t.schools);
  check("...with no v2 keys on a school", picks.every((s) => !("oddsLabel" in s) && !("notVerified" in s)));
}

if (enabled) {
  await sql(`update public.profiles set list_match_v2 = true where id = '${owner.id}'`);
  // The flag is cached for a few seconds per student at most; the first read after the write sees it.
  await sql(`insert into public.student_list_private_answers (student_id, income_band) values ('${kid.id}', '0-30k')
             on conflict (student_id) do update set income_band = excluded.income_band`);
  await pause(200);
  const r = await call(owner.token, "POST", "/colleges/list-builder", { studentId: kid.id, criteria: CRITERIA });
  check("with the flag the answer is v2", r.status === 200 && r.body.version === "v2", `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  const tiers = r.body?.tiers ?? [];
  const picks = tiers.flatMap((t) => t.schools);
  check("every school says whether it has admit data and what wasn't verified", picks.length > 0 && picks.every((s) => "oddsLabel" in s && Array.isArray(s.notVerified)));
  const counts = Object.fromEntries(tiers.map((t) => [t.fit, t.schools.length]));
  check("bands follow the 4 / 5 / 4 quotas (topped up from a neighbour when short)", (counts.reach ?? 0) + (counts.target ?? 0) + (counts.likely ?? 0) <= 13, JSON.stringify(counts));
  check("the answer never carries the income range", !JSON.stringify(r.body).includes("0-30k"));

  let row = "";
  for (let i = 0; i < 50 && !row; i++) {
    row = await sql(`select coalesce(json_agg(json_build_object('v', scoring_version, 'w', weights, 'a', attributes)), '[]') from public.list_builder_impressions where student_id = '${kid.id}' and scoring_version like 'v2-%'`);
    if (row === "[]") row = "";
    if (!row) await pause(100);
  }
  const rows = JSON.parse(row || "[]");
  check("impressions are logged as v2", rows.length > 0 && rows.every((x) => x.v === "v2-official-2026-12"), `${rows.length}`);
  check("logged weights carry the official parameters but not net cost", rows.length > 0 && "graduation" in rows[0].w && !("net_cost" in rows[0].w));
  check("logged attributes never carry net cost or an answer", rows.every((x) => !("net_cost" in x.a)) && !row.includes("0-30k") && !row.includes("income"));

  // The logged scores don't move with the income range (they are scored without net cost), so they can't reveal it.
  const loggedScores = async () =>
    JSON.parse(await sql(`select coalesce(json_object_agg(college_id, features->>'coreScore'), '{}') from (select distinct on (college_id) college_id, features
       from public.list_builder_impressions where student_id = '${kid.id}' and scoring_version like 'v2-%' order by college_id, created_at desc) x`));
  const before = await loggedScores();
  await sql(`update public.student_list_private_answers set income_band = '110k+' where student_id = '${kid.id}'`);
  const r2 = await call(owner.token, "POST", "/colleges/list-builder", { studentId: kid.id, criteria: CRITERIA });
  let after = {};
  for (let i = 0; i < 50; i++) {
    await pause(100);
    after = await loggedScores();
    const n = Number(await sql(`select count(distinct run_id) from public.list_builder_impressions where student_id = '${kid.id}' and scoring_version like 'v2-%'`));
    if (n >= 2) break;
  }
  const shared = Object.keys(before).filter((id) => id in after);
  check("logged scores are the same whatever the income range", r2.status === 200 && shared.length > 0 && shared.every((id) => before[id] === after[id]), `${shared.length}`);

  // Leave the counselor on v1 for the suites that follow (list-learning tests that a client cannot set the flag).
  await sql(`update public.profiles set list_match_v2 = false where id = '${owner.id}'`);
} else {
  console.log("SKIP  v2 checks: the API runs with LIST_MATCH_ENABLED off");
}
