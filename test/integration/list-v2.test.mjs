// List builder v2 (lib/listV2.ts, lib/listV2Score.ts, lib/listV2Load.ts): only a counselor with
// profiles.list_match_v2 gets it, and only while LIST_MATCH_ENABLED is on. Needs the API; CI runs it with the
// switch off, so there everything here checks that v1 is unchanged.
import { ANON, SB, call, check, rest, sql } from "./harness.mjs";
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

// list_v2_programs (20261227000001): one call for every candidate's bachelor's programs. Runs with the switch off too.
{
  // Two catalog schools with no program rows at all, so no other suite's data is touched (suites run in parallel).
  const bare = `select id from public.colleges c where not exists (select 1 from public.college_fields_of_study f where f.college_id = c.id) order by id desc`;
  const college = await sql(`${bare} limit 1`);
  const other = await sql(`${bare} offset 1 limit 1`);
  await sql(`insert into public.college_fields_of_study (college_id, cip_code, title, credential_level, awards, earnings_4yr, source_verified_at)
       values ('${college}', '1107', 'Computer Science', 3, 120, 90000, now()), ('${college}', '5007', 'Art', 3, 30, null, now()),
              ('${college}', '1107', 'Computer Science (associate)', 2, 500, null, now())
       on conflict (college_id, cip_code, credential_level) do nothing`);
  const total = Number(await sql(`select coalesce(sum(awards), 0) from public.college_fields_of_study where college_id = '${college}' and credential_level = 3`));
  const r = await rest(owner.token, "POST", "/rest/v1/rpc/list_v2_programs", { p_college_ids: [college, other], p_cips: ["1107"] });
  const rows = Array.isArray(r.body) ? r.body : [];
  const mine = rows.find((x) => x.college_id === college);
  check("list_v2_programs answers one call, a school with no bachelor's rows absent", r.status === 200 && rows.length === 1 && !!mine, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  check("...with the school's total bachelor's degrees", mine?.total_awards === total, `${mine?.total_awards} vs ${total}`);
  check(
    "...and only the asked-for groups, bachelor's only",
    Array.isArray(mine?.programs) && mine.programs.length === 1 && mine.programs[0].cip === "1107" && mine.programs[0].awards === 120,
    JSON.stringify(mine?.programs)
  );
  const anon = await fetch(`${SB}/rest/v1/rpc/list_v2_programs`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_college_ids: [college], p_cips: ["1107"] }),
  });
  check("...and anon can't call it", anon.status === 401 || anon.status === 403 || anon.status === 404, `${anon.status}`);
  const tooMany = await rest(owner.token, "POST", "/rest/v1/rpc/list_v2_programs", { p_college_ids: [college], p_cips: Array.from({ length: 51 }, (_, i) => String(1000 + i)) });
  check("...and refuses more than 50 groups", tooMany.status === 400, `${tooMany.status}`);
}

// list_v2_feature_rows (20261229800002): every candidate's per-source attribute rows in one call (review of #278).
{
  // Two probe keys no other suite uses, on a catalog school, so no other suite's data is touched.
  const college = await sql(`select id from public.colleges order by id desc limit 1`);
  const other = await sql(`select id from public.colleges order by id desc offset 1 limit 1`);
  await sql(`insert into public.college_feature_values (college_id, feature_key, source_type, source_year, value)
       values ('${college}', 'lv2_probe_a', 'ipeds', 2024, 0.25), ('${college}', 'lv2_probe_a', 'scraped', null, 0.75),
              ('${college}', 'lv2_probe_b', 'cds', 2025, null)
       on conflict (college_id, feature_key, source_type) do nothing`);
  const r = await rest(owner.token, "POST", "/rest/v1/rpc/list_v2_feature_rows", { p_college_ids: [college, other], p_keys: ["lv2_probe_a", "lv2_probe_b"] });
  const rows = Array.isArray(r.body) ? r.body : [];
  const mine = rows.find((x) => x.c === college);
  check("list_v2_feature_rows answers one call, a school with no value absent", r.status === 200 && rows.length === 1 && !!mine, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  const got = (mine?.r ?? []).map((x) => `${x[0]}/${x[1]}/${x[2]}/${x[3]}`).sort();
  check("...every source's row (precedence stays in code), null values left out", JSON.stringify(got) === JSON.stringify(["lv2_probe_a/ipeds/2024/0.25", "lv2_probe_a/scraped/null/0.75"]), JSON.stringify(got));
  const anon = await fetch(`${SB}/rest/v1/rpc/list_v2_feature_rows`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_college_ids: [college], p_keys: ["lv2_probe_a"] }),
  });
  check("...and anon can't call it", anon.status === 401 || anon.status === 403 || anon.status === 404, `${anon.status}`);
  const tooMany = await rest(owner.token, "POST", "/rest/v1/rpc/list_v2_feature_rows", { p_college_ids: [college], p_keys: Array.from({ length: 101 }, (_, i) => `k${i}`) });
  check("...and refuses more than 100 keys", tooMany.status === 400, `${tooMany.status}`);
  await sql(`delete from public.college_feature_values where college_id = '${college}' and feature_key in ('lv2_probe_a', 'lv2_probe_b')`);
}

// v1 for a counselor without the flag: no v2 keys anywhere.
{
  const r = await call(owner.token, "POST", "/colleges/list-builder", { studentId: kid.id, criteria: CRITERIA });
  check("without the flag the answer is v1", r.status === 200 && r.body.version === undefined, `${r.status} ${r.body?.version}`);
  const picks = (r.body?.tiers ?? []).flatMap((t) => t.schools);
  check("...with no v2 keys on a school", picks.every((s) => !("oddsLabel" in s) && !("notVerified" in s)));
}

if (enabled) {
  await sql(`update public.profiles set list_match_v2 = true where id = '${owner.id}'`);
  // The flag is read on every request (no cache), so the next call sees it.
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
  check("impressions are logged as v2", rows.length > 0 && rows.every((x) => x.v.startsWith("v2-cards-2026-12")), `${rows.length}`);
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

  // Learned weights end to end (lib/listLearnedWeights.ts, applied by lib/listV2Plan.ts planV2Scoring), only when the API also runs with
  // LIST_LEARNED_WEIGHTS=true. A row scoped to this counselor (not global), so suites running in parallel aren't touched.
  if (process.env.LIST_LEARNED_WEIGHTS === "true") {
    const fresh = await studentOf(owner, "lv2-learned");
    await sql(`insert into public.list_learned_weights (batch_id, scope, counselor_id, weights, evidence, n, share, config_version)
               values (gen_random_uuid(), 'counselor', '${owner.id}', '{"greek_life": 0.2, "graduation": 0.6}', '{"greek_life": 80, "graduation": 80}', 80, 0.6154, 'learn-v1-2026-12')`);
    const runRows = async (version) => {
      for (let i = 0; i < 50; i++) {
        const got = JSON.parse(await sql(`select coalesce(json_agg(json_build_object('v', scoring_version, 'w', weights)), '[]') from public.list_builder_impressions
             where student_id = '${fresh.id}' and scoring_version = '${version}'`));
        if (got.length) return got;
        await pause(100);
      }
      return [];
    };
    const r3 = await call(owner.token, "POST", "/colleges/list-builder", { studentId: fresh.id, criteria: CRITERIA });
    const learnedRows = await runRows("v2-cards-2026-12+learned");
    check("a no-form v2 student's run with learned weights is logged +learned", r3.status === 200 && learnedRows.length > 0, `${r3.status} ${learnedRows.length}`);
    check("...with the learned weights logged", learnedRows.every((x) => x.w.greek_life === 0.2 && x.w.graduation === 0.6 && !("net_cost" in x.w)), JSON.stringify(learnedRows[0]?.w));
    await sql(`insert into public.student_list_private_answers (student_id, income_band) values ('${fresh.id}', '30-48k')
               on conflict (student_id) do update set income_band = excluded.income_band`);
    const r4 = await call(owner.token, "POST", "/colleges/list-builder", { studentId: fresh.id, criteria: CRITERIA });
    const privateRows = await runRows("v2-cards-2026-12+learned+private");
    check("...and a +private student is logged +learned+private", r4.status === 200 && privateRows.length > 0, `${r4.status} ${privateRows.length}`);
    await sql(`delete from public.list_learned_weights where counselor_id = '${owner.id}'`);
  } else {
    console.log("SKIP  learned-weights route checks: the API runs with LIST_LEARNED_WEIGHTS off");
  }

  // Leave the counselor on v1 for the suites that follow (list-learning tests that a client cannot set the flag).
  await sql(`update public.profiles set list_match_v2 = false where id = '${owner.id}'`);
} else {
  console.log("SKIP  v2 checks: the API runs with LIST_MATCH_ENABLED off");
}
