// Application stories (lib/stories.ts, routes/stories.ts, 20261228000001): the profile shape Match sends, the
// filters' values, the fixed answer fields, the team list, the secret check, and that no AI loader reads the tables.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AI_ALLOWLIST } from "../../src/lib/context/ai-allowlist.js";
import {
  bearerOf, isStoriesTeam, listQuery, profileRow, resultsOf, secretMatches, storiesTeam, storyCard, storyDetail,
  storyProfileSchema, syncBody, type StoryProfile,
} from "../../src/lib/stories.js";

// An invented person, in Match's FullProfile shape.
const profile = (): StoryProfile => ({
  v: 1, region: "midwest", intlArea: "", schoolType: "public", classYears: "2024_2026", gpaBand: "top", testBand: "top",
  courseLoad: "most", majorArea: "engineering",
  activities: [
    { category: "robotics", roleLevel: "founder", yearsBand: "3_4", hoursBand: "very_high", description: "Started a robotics team.", results: "" },
    { category: "work", roleLevel: "member", yearsBand: "2", hoursBand: "some", description: "", results: "" },
    { category: "robotics", roleLevel: "member", yearsBand: "1", hoursBand: "low", description: "", results: "" },
  ],
  awards: [{ level: "state", description: "Design award" }],
  colleges: [
    { name: "Example State University", description: "", round: "ea", result: "admitted", then: "" },
    { name: "Example Tech", description: "", round: "ea", result: "deferred", then: "admitted" },
    { name: "", description: "A selective private university", round: "rd", result: "waitlisted", then: "rejected" },
  ],
  context: "", helped: "", change: "", advice: "Start early.",
});
const ID = "6f1c2a7e-3b5d-4c8e-9a10-2b3c4d5e6f70";

test("Match's de-identified profile is accepted", () => {
  assert.ok(storyProfileSchema.safeParse(profile()).success);
  assert.ok(syncBody.safeParse({ kind: "upsert", workspace_id: ID, profile: profile() }).success);
  assert.ok(syncBody.safeParse({ kind: "remove", workspace_id: ID }).success);
  assert.ok(syncBody.safeParse({ kind: "remove", workspace_id: ID, profile: null }).success, "Match sends profile: null on a removal");
});

test("unknown fields are refused at every depth, never dropped", () => {
  const withTop = { ...profile(), name: "Jane Example" };
  const withActivity = profile(); (withActivity.activities[0] as Record<string, unknown>).org = "Example High School";
  const withCollege = profile(); (withCollege.colleges[0] as Record<string, unknown>).email = "a@example.com";
  for (const bad of [withTop, withActivity, withCollege, { ...profile(), hsName: "x" }, { ...profile(), raw: {} }]) {
    assert.equal(storyProfileSchema.safeParse(bad).success, false);
  }
  assert.equal(syncBody.safeParse({ kind: "upsert", workspace_id: ID, profile: profile(), contributor_id: "x" }).success, false);
  assert.equal(syncBody.safeParse({ kind: "remove", workspace_id: ID, email: "a@example.com" }).success, false);
});

test("values off the lists, long text, too many items and a bad id are refused", () => {
  assert.equal(storyProfileSchema.safeParse({ ...profile(), majorArea: "astrology" }).success, false);
  assert.equal(storyProfileSchema.safeParse({ ...profile(), advice: "x".repeat(401) }).success, false);
  assert.equal(storyProfileSchema.safeParse({ ...profile(), v: 2 }).success, false);
  assert.equal(storyProfileSchema.safeParse({ ...profile(), colleges: Array(41).fill(profile().colleges[0]) }).success, false);
  assert.equal(syncBody.safeParse({ kind: "upsert", workspace_id: "not-a-uuid", profile: profile() }).success, false);
  assert.equal(syncBody.safeParse({ kind: "publish", workspace_id: ID }).success, false);
  assert.ok(storyProfileSchema.safeParse({ ...profile(), majorArea: "", region: "" }).success, "not given is allowed");
});

test("filter values: every result a school had, categories once each", () => {
  const p = profile();
  assert.deepEqual(resultsOf(p), ["admitted", "deferred", "rejected", "waitlisted"]);
  const row = profileRow(ID, p, "2026-12-28T00:00:00.000Z");
  assert.deepEqual(row.categories, ["robotics", "work"]);
  assert.equal(row.major_area, "engineering");
  assert.deepEqual(Object.keys(row).sort(), ["categories", "major_area", "profile", "results", "updated_at", "workspace_id"]);
  assert.equal(listQuery.safeParse({ major: "engineering", category: "work", result: "rejected" }).success, true);
  assert.equal(listQuery.safeParse({ result: "withdrawn" }).success, false);
  assert.equal(listQuery.safeParse({ sort: "odds" }).success, false);
});

test("answers are a fixed list of fields, and a stored value that doesn't fit is left out", () => {
  const row = { workspace_id: ID, profile: { ...profile(), extra: "x" }, published_at: "2026-12-28T00:00:00Z" };
  assert.equal(storyCard(row), null);
  assert.equal(storyDetail(row), null);
  const good = { ...row, profile: profile() };
  const card = storyCard(good);
  assert.deepEqual(Object.keys(card ?? {}).sort(), ["categories", "classYears", "colleges", "gpaBand", "id", "intlArea", "majorArea", "publishedAt", "region", "schoolType", "testBand"]);
  assert.deepEqual(Object.keys(card?.colleges[0] ?? {}).sort(), ["description", "name", "result", "then"]);
  const detail = storyDetail(good);
  assert.equal("v" in (detail ?? {}), false);
  assert.equal(detail?.advice, "Start early.");
});

test("team list: verified login only, any case; unset means nobody", () => {
  assert.deepEqual(storiesTeam(undefined), []);
  assert.equal(isStoriesTeam("a@x.com", storiesTeam("")), false);
  assert.equal(isStoriesTeam("A@X.com", storiesTeam(" a@x.com , b@x.com")), true);
  assert.equal(isStoriesTeam(undefined, storiesTeam("a@x.com")), false);
});

test("the sync secret: bearer only, exact match", () => {
  assert.equal(bearerOf("Bearer abc"), "abc");
  assert.equal(bearerOf("Basic abc"), "");
  assert.equal(bearerOf(undefined), "");
  assert.equal(secretMatches("s".repeat(40), "s".repeat(40)), true);
  assert.equal(secretMatches("s".repeat(39), "s".repeat(40)), false);
});

const TABLES = ["story_profiles", "story_access", "story_agreements", "story_opens", "story_feedback"];

test("not on the AI allowlist", () => {
  const all = JSON.stringify(AI_ALLOWLIST);
  for (const t of TABLES) assert.ok(!all.includes(t), `${t} must not be on the allowlist`);
});

test("only routes/stories.ts reads the tables: no AxIS, search, embedding or list-matching loader", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk("src");
  const readers = files.filter((f) => TABLES.some((t) => readFileSync(f, "utf8").includes(t))).map((f) => f.replace(/\\/g, "/"));
  assert.deepEqual(readers, ["src/routes/stories.ts"]);
});
