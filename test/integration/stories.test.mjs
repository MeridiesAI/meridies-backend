// Application stories (20261228000001, routes/stories.ts), as real accounts on a local Supabase against a running
// API (see harness.mjs). Needs the API started with STORIES_SYNC_SECRET and STORIES_TEAM_EMAILS (CI sets neither, so
// only the "not configured" checks run there).
//
// Checks: the tables can't be read or written by a signed-in user or anon; Match's sync needs the secret, refuses
// unknown fields (and stores nothing), upserts and removes; a consultant sees nothing until the team switches them
// on (404, not 403), then must agree; filters; one story; opens one row a day; feedback replaces; a removed story
// takes its opens and answers with it; a student, a pending counselor and a non-team login can't switch anyone on.
import { randomUUID } from "node:crypto";
import { API, CLIENT, call, check, rest, sql, user } from "./harness.mjs";

const SECRET = process.env.STORIES_SYNC_SECRET;
const TEAM = (process.env.STORIES_TEAM_EMAILS ?? "").split(",")[0]?.trim();
const sync = async (body, secret = SECRET) => {
  const r = await fetch(API + "/stories/sync", {
    method: "POST",
    headers: { ...CLIENT, "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const profile = (over = {}) => ({
  v: 1, region: "west", intlArea: "", schoolType: "public", classYears: "2024_2026", gpaBand: "high", testBand: "high", courseLoad: "many",
  majorArea: "computer_science",
  activities: [{ category: "technology", roleLevel: "individual", yearsBand: "3_4", hoursBand: "high", description: "Built small apps.", results: "" }],
  awards: [],
  colleges: [
    { name: "Example University", description: "", round: "rd", result: "rejected", then: "" },
    { name: "Example State", description: "", round: "rd", result: "waitlisted", then: "admitted" },
  ],
  context: "", helped: "", change: "", advice: "Look at how each school admits to the major.",
  ...over,
});

if (!SECRET || !TEAM) {
  const r = await sync({ kind: "remove", workspace_id: randomUUID() }, "x".repeat(40));
  check("sync without STORIES_SYNC_SECRET configured is 503", r.status === 503, `got ${r.status}`);
} else {
  const counselor = await user("stories-c");
  const other = await user("stories-o");
  const student = await user("stories-s", "student");
  const pending = await user("stories-p", "counselor", { approved: false });
  // The team member is a normal account whose email is on STORIES_TEAM_EMAILS.
  const team = await user("stories-team");
  // An earlier run's team account gives the address back first, so the suite can run again on the same database.
  await sql(`update auth.users set email = id || '@stories-old.test.local' where email = '${TEAM}'`);
  await sql(`update public.profiles set email = id || '@stories-old.test.local' where email = '${TEAM}'`);
  await sql(`update auth.users set email = '${TEAM}' where id = '${team.id}'`);
  await sql(`update public.profiles set email = '${TEAM}' where id = '${team.id}'`);
  const teamLogin = await fetch(`${process.env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: process.env.SUPABASE_ANON_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: TEAM, password: team.password }),
  }).then((r) => r.json());
  const teamToken = teamLogin.access_token;

  // Tables are closed to clients.
  for (const t of ["story_profiles", "story_access", "story_agreements", "story_opens", "story_feedback"]) {
    const r = await rest(counselor.token, "GET", `/rest/v1/${t}?select=*`);
    check(`${t}: a signed-in user can't read it`, r.status === 401 || r.status === 403 || r.status === 404, `got ${r.status}`);
  }
  const w = await rest(counselor.token, "POST", "/rest/v1/story_access", { counselor_id: counselor.id, enabled: true, changed_by: "me@x.com" });
  check("story_access: a consultant can't switch themselves on", w.status >= 400, `got ${w.status}`);

  // Sync from Match.
  const a = randomUUID(), b = randomUUID();
  check("sync: no secret is 401", (await sync({ kind: "remove", workspace_id: a }, null)).status === 401);
  check("sync: wrong secret is 401", (await sync({ kind: "remove", workspace_id: a }, "w".repeat(40))).status === 401);
  const bad = await sync({ kind: "upsert", workspace_id: a, profile: { ...profile(), name: "Jane Example" } });
  check("sync: an unknown field is refused", bad.status === 400 && !JSON.stringify(bad.body).includes("Jane"), `got ${bad.status}`);
  check("sync: nothing stored after a refusal", (await sql(`select count(*) from public.story_profiles where workspace_id = '${a}'`)) === "0");
  check("sync: upsert answers ok", (await sync({ kind: "upsert", workspace_id: a, profile: profile() })).body?.ok === true);
  check("sync: a second profile", (await sync({ kind: "upsert", workspace_id: b, profile: profile({ majorArea: "arts", activities: [], colleges: [{ name: "Example Art School", description: "", round: "ed", result: "admitted", then: "" }] }) })).body?.ok === true);
  const firstPublished = await sql(`select published_at from public.story_profiles where workspace_id = '${a}'`);
  await sync({ kind: "upsert", workspace_id: a, profile: profile({ advice: "Updated advice." }) });
  check("sync: an update replaces the profile and keeps the first published time",
    (await sql(`select profile->>'advice' || '|' || (published_at = '${firstPublished}') from public.story_profiles where workspace_id = '${a}'`)) === "Updated advice.|true");
  check("sync: filter copies", (await sql(`select major_area || ' ' || array_to_string(results, ',') from public.story_profiles where workspace_id = '${a}'`)) === "computer_science admitted,rejected,waitlisted");

  // Not switched on: nothing.
  let s = await call(counselor.token, "GET", "/stories/status");
  check("status: off by default", s.status === 200 && s.body.available === true && s.body.enabled === false, JSON.stringify(s.body));
  check("list: not switched on is 404 stories_off", (await call(counselor.token, "GET", "/stories")).status === 404);
  check("one story: not switched on is 404", (await call(counselor.token, "GET", `/stories/${a}`)).status === 404);
  check("agree: not switched on is 404", (await call(counselor.token, "POST", "/stories/agree", { version: s.body.version })).status === 404);

  // Only the team switches people on.
  check("team: a consultant can't", (await call(counselor.token, "POST", "/stories/team/access", { email: counselor.email, enabled: true })).status === 403);
  check("team: a student can't", (await call(student.token, "POST", "/stories/team/access", { email: counselor.email, enabled: true })).status === 403);
  check("team: unknown email is 404", (await call(teamToken, "POST", "/stories/team/access", { email: "nobody@test.local", enabled: true })).status === 404);
  const on = await call(teamToken, "POST", "/stories/team/access", { email: counselor.email.toUpperCase(), enabled: true });
  check("team: switches a consultant on (any case)", on.status === 200 && on.body.enabled === true, JSON.stringify(on.body));
  check("team: changed_by recorded", (await sql(`select changed_by from public.story_access where counselor_id = '${counselor.id}'`)) === TEAM.toLowerCase());
  check("team: read back", (await call(teamToken, "GET", `/stories/team/access?email=${encodeURIComponent(counselor.email)}`)).body.enabled === true);
  await call(teamToken, "POST", "/stories/team/access", { email: student.email, enabled: true }).then((r) => check("team: a student account isn't a consultant", r.status === 404));
  await call(teamToken, "POST", "/stories/team/access", { email: pending.email, enabled: true });
  check("pending counselor: still refused even when switched on", (await call(pending.token, "GET", "/stories")).status === 403);

  // Match's team screen: the same actions with the sync secret.
  const machine = async (method, path, body, secret = SECRET) => {
    const r = await fetch(API + path, {
      method,
      headers: { ...CLIENT, ...(body ? { "Content-Type": "application/json" } : {}), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  check("team-sync: no secret is 401", (await machine("GET", `/stories/team-sync/access?email=${encodeURIComponent(other.email)}`, undefined, null)).status === 401);
  check("team-sync: wrong secret is 401", (await machine("POST", "/stories/team-sync/access", { email: other.email, enabled: true, actor: "x@test.local" }, "w".repeat(40))).status === 401);
  check("team-sync: actor is required", (await machine("POST", "/stories/team-sync/access", { email: other.email, enabled: true })).status === 400);
  const ms = await machine("POST", "/stories/team-sync/access", { email: other.email, enabled: true, actor: "Match.Admin@test.local" });
  check("team-sync: switches a consultant on", ms.status === 200 && ms.body.enabled === true, JSON.stringify(ms.body));
  check("team-sync: the Match team member is recorded", (await sql(`select changed_by from public.story_access where counselor_id = '${other.id}'`)) === "match.admin@test.local");
  check("team-sync: read back", (await machine("GET", `/stories/team-sync/access?email=${encodeURIComponent(other.email)}`)).body?.enabled === true);
  check("team-sync: unknown email reads as not found", (await machine("GET", "/stories/team-sync/access?email=nobody%40test.local")).body?.found === false);
  check("team-sync: summary", typeof (await machine("GET", "/stories/team-sync/summary")).body?.switchedOn === "number");
  await machine("POST", "/stories/team-sync/access", { email: other.email, enabled: false, actor: "match.admin@test.local" });
  check("team-sync: switched off again", (await call(other.token, "GET", "/stories")).status === 404);

  // Agreement.
  s = await call(counselor.token, "GET", "/stories/status");
  check("status: on, not agreed", s.body.enabled === true && s.body.agreed === false);
  const needs = await call(counselor.token, "GET", "/stories");
  check("list: needs the agreement first", needs.status === 403 && needs.body.code === "stories_agreement_needed", JSON.stringify(needs.body));
  check("agree: an old version is refused", (await call(counselor.token, "POST", "/stories/agree", { version: "2020-01-01" })).status === 400);
  check("agree: ok", (await call(counselor.token, "POST", "/stories/agree", { version: s.body.version })).status === 200);
  check("agree: twice is fine", (await call(counselor.token, "POST", "/stories/agree", { version: s.body.version })).status === 200);
  check("agreement stored with version and time", (await sql(`select count(*) from public.story_agreements where counselor_id = '${counselor.id}' and version = '${s.body.version}' and agreed_at is not null`)) === "1");

  // The list and filters.
  let l = await call(counselor.token, "GET", "/stories");
  const mine = (r) => r.body.stories.filter((x) => x.id === a || x.id === b).map((x) => x.id).sort();
  check("list: both stories", l.status === 200 && mine(l).length === 2);
  check("list: fixed card fields, no counts", Object.keys(l.body.stories.find((x) => x.id === a)).sort().join() === "categories,classYears,colleges,gpaBand,id,intlArea,majorArea,publishedAt,region,schoolType,testBand");
  check("filter: major", JSON.stringify(mine(await call(counselor.token, "GET", "/stories?major=arts"))) === JSON.stringify([b]));
  check("filter: activity type", JSON.stringify(mine(await call(counselor.token, "GET", "/stories?category=technology"))) === JSON.stringify([a]));
  check("filter: rejected somewhere", JSON.stringify(mine(await call(counselor.token, "GET", "/stories?result=rejected"))) === JSON.stringify([a]));
  check("filter: waitlisted then admitted counts as admitted", mine(await call(counselor.token, "GET", "/stories?result=admitted")).length === 2);
  check("filter: unknown filter is 400", (await call(counselor.token, "GET", "/stories?sort=odds")).status === 400);
  check("another consultant (not switched on) still sees nothing", (await call(other.token, "GET", "/stories")).status === 404);

  // One story, opens, feedback.
  const one = await call(counselor.token, "GET", `/stories/${a}`);
  check("one story", one.status === 200 && one.body.story.advice === "Updated advice." && one.body.feedback === null, JSON.stringify(one.body).slice(0, 200));
  await call(counselor.token, "GET", `/stories/${a}`);
  check("opens: one row a day", (await sql(`select count(*) from public.story_opens where counselor_id = '${counselor.id}' and workspace_id = '${a}'`)) === "1");
  check("one story: unknown id is 404", (await call(counselor.token, "GET", `/stories/${randomUUID()}`)).status === 404);
  check("one story: a bad id is 404", (await call(counselor.token, "GET", "/stories/not-an-id")).status === 404);
  check("feedback: saved", (await call(counselor.token, "POST", `/stories/${a}/feedback`, { useful: false })).status === 200);
  check("feedback: a new answer replaces it", (await call(counselor.token, "POST", `/stories/${a}/feedback`, { useful: true, note: "Helpful for list building." })).status === 200);
  check("feedback: one row, latest answer", (await sql(`select count(*) || ' ' || bool_and(useful) from public.story_feedback where counselor_id = '${counselor.id}' and workspace_id = '${a}'`)) === "1 true");
  check("feedback: a note over 600 is refused", (await call(counselor.token, "POST", `/stories/${a}/feedback`, { useful: true, note: "x".repeat(601) })).status === 400);
  check("feedback: shown back on the story", (await call(counselor.token, "GET", `/stories/${a}`)).body.feedback?.useful === true);
  const sum = await call(teamToken, "GET", "/stories/team/summary");
  check("team summary: numbers and notes", sum.status === 200 && sum.body.switchedOn >= 1 && sum.body.notes.some((n) => n.note === "Helpful for list building."), JSON.stringify(sum.body).slice(0, 200));
  check("team summary: a consultant can't read it", (await call(counselor.token, "GET", "/stories/team/summary")).status === 403);

  // Removal.
  check("sync: remove answers ok", (await sync({ kind: "remove", workspace_id: a, profile: null })).body?.ok === true);
  check("removed: gone with its opens and feedback",
    (await sql(`select (select count(*) from public.story_profiles where workspace_id = '${a}') + (select count(*) from public.story_opens where workspace_id = '${a}') + (select count(*) from public.story_feedback where workspace_id = '${a}')`)) === "0");
  check("removed: one story is 404", (await call(counselor.token, "GET", `/stories/${a}`)).status === 404);
  check("removed: feedback on it is 404", (await call(counselor.token, "POST", `/stories/${a}/feedback`, { useful: true })).status === 404);
  check("sync: removing again is still ok", (await sync({ kind: "remove", workspace_id: a })).body?.ok === true);

  // Switched off again.
  await call(teamToken, "POST", "/stories/team/access", { email: counselor.email, enabled: false });
  check("switched off: 404 again", (await call(counselor.token, "GET", "/stories")).status === 404);

  await sync({ kind: "remove", workspace_id: b });
}
