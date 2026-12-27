/**
 * Application stories (the applicant profile library): the rules, kept pure so they are unit tested.
 * Routes: `routes/stories.ts`. Tables: `20261228000001_application_stories.sql`. See AGENTS.md, "Application stories".
 *
 * Meridies Match de-identifies a college student's story and sends it here keyed by a random `workspace_id`. The
 * profile's shape and option lists are Match's `FullProfile` (`lib/story-review.ts` and `lib/story-form.ts` in
 * meridies-match): when Match changes a list, change it here in the same week, or Match's sends are refused (Match
 * keeps retrying and emails its team about a removal that isn't confirmed).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const values = <T extends string>(...xs: T[]) => xs;

export const STORY_LISTS = {
  region: values("northeast", "mid_atlantic", "south", "midwest", "southwest", "west", "pacific_northwest", "international"),
  schoolType: values("public", "private", "religious", "charter", "magnet", "boarding", "homeschool", "international"),
  classYears: values("2024_2026", "2021_2023", "2018_2020", "2010_2017"),
  gpaBand: values("top", "high", "mid_high", "mid", "lower", "weighted_only", "not_shared"),
  testBand: values("top", "high", "mid", "lower", "below", "optional", "not_shared"),
  courseLoad: values("most", "many", "some", "few"),
  majorArea: values(
    "engineering", "computer_science", "math_physical", "life_sciences", "health", "business", "social_sciences",
    "humanities", "arts", "communication", "education", "environment", "interdisciplinary", "undecided",
  ),
  category: values(
    "academic", "arts", "athletics", "career", "community", "cultural", "debate", "environment", "family", "journalism",
    "music", "religious", "research", "robotics", "science", "government", "technology", "theater", "work", "other",
  ),
  roleLevel: values("member", "leader", "founder", "individual"),
  yearsBand: values("1", "2", "3_4"),
  hoursBand: values("low", "some", "high", "very_high"),
  level: values("school", "regional", "state", "national", "international"),
  round: values("ed", "ed2", "ea", "rea", "rd", "rolling", "other"),
  result: values("admitted", "rejected", "waitlisted", "deferred", "withdrawn"),
  then: values("admitted", "rejected", "waitlisted", "withdrew", "unknown"),
};
/** Match's limits (`LIMIT` in its `lib/story-review.ts`). */
export const STORY_LIMIT = { short: 120, text: 600, quote: 400, intlArea: 60, activities: 15, awards: 15, colleges: 40 };

/** One of the list's values, or "" (not given). */
const pick = <T extends string>(xs: T[]) => z.union([z.enum(xs as [T, ...T[]]), z.literal("")]);
const text = (max: number) => z.string().max(max);

const activity = z.object({
  category: pick(STORY_LISTS.category), roleLevel: pick(STORY_LISTS.roleLevel), yearsBand: pick(STORY_LISTS.yearsBand),
  hoursBand: pick(STORY_LISTS.hoursBand), description: text(STORY_LIMIT.text), results: text(STORY_LIMIT.text),
}).strict();
const award = z.object({ level: pick(STORY_LISTS.level), description: text(STORY_LIMIT.short) }).strict();
const college = z.object({
  name: text(STORY_LIMIT.short), description: text(STORY_LIMIT.short), round: pick(STORY_LISTS.round),
  result: pick(STORY_LISTS.result), then: pick(STORY_LISTS.then),
}).strict();

/**
 * The de-identified profile, exactly: an unknown field anywhere (a name, an email, a high school, a raw answer) is
 * refused, never dropped, so a mistake on Match's side shows up as a failed send instead of being stored.
 */
export const storyProfileSchema = z.object({
  v: z.literal(1),
  region: pick(STORY_LISTS.region), intlArea: text(STORY_LIMIT.intlArea), schoolType: pick(STORY_LISTS.schoolType),
  classYears: pick(STORY_LISTS.classYears), gpaBand: pick(STORY_LISTS.gpaBand), testBand: pick(STORY_LISTS.testBand),
  courseLoad: pick(STORY_LISTS.courseLoad), majorArea: pick(STORY_LISTS.majorArea),
  activities: z.array(activity).max(STORY_LIMIT.activities),
  awards: z.array(award).max(STORY_LIMIT.awards),
  colleges: z.array(college).max(STORY_LIMIT.colleges),
  context: text(STORY_LIMIT.text), helped: text(STORY_LIMIT.quote), change: text(STORY_LIMIT.quote), advice: text(STORY_LIMIT.quote),
}).strict();
export type StoryProfile = z.infer<typeof storyProfileSchema>;

/** What Match posts to `POST /stories/sync` (its `sendSync`). */
export const syncBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("upsert"), workspace_id: z.string().uuid(), profile: storyProfileSchema }).strict(),
  z.object({ kind: z.literal("remove"), workspace_id: z.string().uuid(), profile: z.null().optional() }).strict(),
]);

/** The result that settled it: the follow-up after a waitlist or deferral when it was a decision, else the first answer. */
export function finalResult(c: Pick<StoryProfile["colleges"][number], "result" | "then">): string {
  if (c.then === "admitted" || c.then === "rejected") return c.then;
  if (c.then === "withdrew") return "withdrawn";
  return c.result;
}

/**
 * The values the college-result filter matches. A school counts for every result it had: deferred then admitted is
 * both "deferred" and "admitted". (The demo's `filterStories` is the same rule.)
 */
export function resultsOf(p: StoryProfile): string[] {
  const out = new Set<string>();
  for (const c of p.colleges) {
    if (c.result) out.add(c.result);
    const f = finalResult(c);
    if (f === "admitted" || f === "rejected") out.add(f);
  }
  return [...out].sort();
}
export const categoriesOf = (p: StoryProfile) => [...new Set(p.activities.map((a) => a.category).filter(Boolean))].sort();

/** The row Match's upsert writes. */
export const profileRow = (workspaceId: string, p: StoryProfile, now: string) => ({
  workspace_id: workspaceId,
  profile: p,
  major_area: p.majorArea,
  categories: categoriesOf(p),
  results: resultsOf(p),
  updated_at: now,
});

/** The list's filters: each optional, each one of its list's values. */
export const listQuery = z.object({
  major: z.enum(STORY_LISTS.majorArea as [string, ...string[]]).optional(),
  category: z.enum(STORY_LISTS.category as [string, ...string[]]).optional(),
  result: z.enum(["admitted", "rejected", "waitlisted", "deferred"]).optional(),
}).strict();

/** A card in the list: a fixed set of fields, never the whole stored value. No counts or rates. */
export function storyCard(row: { workspace_id: string; profile: unknown; published_at: string }) {
  const p = storyProfileSchema.safeParse(row.profile);
  if (!p.success) return null; // a row that no longer fits the shape is left out, not shown half-read
  const s = p.data;
  return {
    id: row.workspace_id,
    majorArea: s.majorArea, region: s.region, intlArea: s.intlArea, schoolType: s.schoolType, classYears: s.classYears,
    gpaBand: s.gpaBand, testBand: s.testBand,
    categories: categoriesOf(s),
    colleges: s.colleges.map((c) => ({ name: c.name, description: c.description, result: c.result, then: c.then })),
    publishedAt: row.published_at,
  };
}

/** One story: the de-identified profile's fields, read through the schema so nothing else can come along. */
export function storyDetail(row: { workspace_id: string; profile: unknown; published_at: string }) {
  const p = storyProfileSchema.safeParse(row.profile);
  if (!p.success) return null;
  const { v: _v, ...fields } = p.data;
  return { id: row.workspace_id, ...fields, publishedAt: row.published_at };
}

/** The agreement consultants accept on first open. A new text gets a new version, and everyone agrees again. */
export const STORIES_AGREEMENT_VERSION = "2026-12-27";

export const agreeBody = z.object({ version: z.string().trim().min(1).max(40) }).strict();
export const feedbackBody = z.object({ useful: z.boolean(), note: z.string().max(600).optional() }).strict();
export const teamAccessBody = z.object({ email: z.string().trim().email().max(320), enabled: z.boolean() }).strict();
/** Match's team screen: the same, plus the Match team member who made the change (kept as who changed the switch). */
export const teamSyncAccessBody = teamAccessBody.extend({ actor: z.string().trim().email().max(320) }).strict();

/** `STORIES_TEAM_EMAILS`: the Meridies team members who may switch consultants on. Unset means nobody. */
export const storiesTeam = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
export const isStoriesTeam = (email: string | undefined, list: string[]) => !!email && list.includes(email.trim().toLowerCase());

/** Constant-time comparison of a presented secret (both sides hashed first, so lengths match). */
export function secretMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
export function bearerOf(header: string | undefined): string {
  const [scheme, value] = (header ?? "").split(" ");
  return scheme?.toLowerCase() === "bearer" ? (value ?? "").trim() : "";
}
