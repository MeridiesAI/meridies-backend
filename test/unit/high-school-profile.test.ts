import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyRequest } from "fastify";
import {
  LOOKUP_AGAIN_DAYS,
  findSchoolProfile,
  forgetFreeTextLookups,
  freeTextKey,
  freeTextLookupCount,
  profileCandidates,
  rememberLookup,
  rememberedLookup,
  type ProfileLookupDeps,
} from "../../src/lib/highSchoolProfile.js";

const cite = (url: string, title: string | null = null) => ({ url, title, citedText: "x" });

test("only a cited, seen, profile-looking http(s) URL is kept, PDFs first", () => {
  const got = profileCandidates({
    parts: [
      {
        text: "Found it",
        citations: [
          cite("https://ridge.example.org/about/profile"),
          cite("https://ridge.example.org/docs/2025-2026-School-Profile.pdf"),
          cite("https://ridge.example.org/news", "Ridge news"),
          cite("https://elsewhere.example.com/profile.pdf"),
          cite("javascript:alert(1)//profile"),
        ],
      },
    ],
    seenUrls: [
      "https://ridge.example.org/about/profile/",
      "https://ridge.example.org/docs/2025-2026-School-Profile.pdf#page=1",
      "https://ridge.example.org/news",
    ],
  });
  assert.deepEqual(got, [
    "https://ridge.example.org/docs/2025-2026-School-Profile.pdf",
    "https://ridge.example.org/about/profile",
  ]);
});

test("a URL the run never saw is never kept", () => {
  assert.deepEqual(profileCandidates({ parts: [{ text: "x", citations: [cite("https://a.example/profile.pdf")] }], seenUrls: [] }), []);
});

// ---- Free-text schools are remembered (sweep 2026-11-28, X2) ----
//
// A school typed as free text has no catalog row to remember a lookup on, so every click used to run a fresh Sonnet
// web search. This process now remembers the answer by name and town for LOOKUP_AGAIN_DAYS.

type Student = { high_school: string | null; high_school_id: string | null; hometown: string | null };

/** A request whose own client answers the student's row (and a catalog row, when given). */
function requestFor(student: Student, catalogRow: Record<string, unknown> | null = null): FastifyRequest {
  return {
    db: {
      from: (table: string) => {
        const b = {
          select: () => b,
          eq: () => b,
          maybeSingle: async () => ({ data: table === "profiles" ? student : catalogRow, error: null }),
        };
        return b;
      },
    },
  } as unknown as FastifyRequest;
}

const PDF = "https://ridge.example.org/docs/2025-2026-School-Profile.pdf";

/** Stand-in research: counts the searches and answers with the given cited, seen URLs. */
function stubs(urls: string[] = [PDF], fail = false) {
  const questions: string[] = [];
  const research = (async (o: { question: string }) => {
    questions.push(o.question);
    if (fail) throw new Error("research down");
    return { parts: [{ text: "Found it", citations: urls.map((u) => cite(u)) }], sources: [], seenUrls: urls, seenPages: [], queries: [], runId: null, refused: false };
  }) as unknown as ProfileLookupDeps["research"];
  const check = (async () => ({ status: "ok" })) as unknown as ProfileLookupDeps["check"];
  return { deps: { research, check }, questions };
}

const ridge: Student = { high_school: "Ridge Academy", high_school_id: null, hometown: "Austin, TX" };

test("freeTextKey folds case, punctuation and spacing, and keeps the town apart", () => {
  assert.equal(freeTextKey("Ridge Academy", "Austin, TX"), freeTextKey("  ridge   ACADEMY. ", "austin tx"));
  assert.notEqual(freeTextKey("Ridge Academy", "Austin, TX"), freeTextKey("Ridge Academy", "Dallas, TX"));
  assert.notEqual(freeTextKey("Ridge Academy", ""), freeTextKey("Ridge", "Academy"));
});

test("a free-text school asked again runs no new search, for anyone, and gets the same answer", async () => {
  forgetFreeTextLookups();
  const s = stubs();
  const first = await findSchoolProfile(requestFor(ridge), "s1", s.deps);
  assert.deepEqual(first, { url: PDF, stored: false });
  assert.equal(s.questions.length, 1);
  // The same student again, and another student who typed the same school differently.
  assert.deepEqual(await findSchoolProfile(requestFor(ridge), "s1", s.deps), first);
  assert.deepEqual(await findSchoolProfile(requestFor({ ...ridge, high_school: "ridge academy." }), "s2", s.deps), first);
  assert.equal(s.questions.length, 1, "no second web search");
  // Another school, or the same name in another town, is its own lookup.
  await findSchoolProfile(requestFor({ ...ridge, high_school: "Ridge Prep" }), "s3", s.deps);
  await findSchoolProfile(requestFor({ ...ridge, hometown: "Dallas, TX" }), "s4", s.deps);
  assert.equal(s.questions.length, 3);
});

test("'no profile found' is remembered too; a search that failed is not", async () => {
  forgetFreeTextLookups();
  const none = stubs([]);
  const answer = await findSchoolProfile(requestFor(ridge), "s1", none.deps);
  assert.equal(answer.url, null);
  await findSchoolProfile(requestFor(ridge), "s1", none.deps);
  assert.equal(none.questions.length, 1);

  forgetFreeTextLookups();
  const down = stubs([PDF], true);
  await assert.rejects(findSchoolProfile(requestFor(ridge), "s1", down.deps), /research down/);
  await assert.rejects(findSchoolProfile(requestFor(ridge), "s1", down.deps), /research down/);
  assert.equal(down.questions.length, 2, "a failure is retried, never remembered");
  assert.equal(freeTextLookupCount(), 0);
});

test("a catalog school keeps its database memory and is not remembered in this process", async () => {
  forgetFreeTextLookups();
  const s = stubs();
  const row = { id: "h1", name: "Ridge Academy", city: "Austin", state: "TX", school_profile_url: null, profile_lookup_at: null };
  const req = requestFor({ ...ridge, high_school_id: "h1" }, row);
  await findSchoolProfile(req, "s1", s.deps);
  // The unit env has no service client, so nothing is written to the row: the next call searches again.
  await findSchoolProfile(req, "s1", s.deps);
  assert.equal(s.questions.length, 2);
  assert.equal(freeTextLookupCount(), 0);
  // A catalog row that already has a profile answers without a search, as before.
  const stored = await findSchoolProfile(requestFor({ ...ridge, high_school_id: "h1" }, { ...row, school_profile_url: PDF }), "s1", s.deps);
  assert.deepEqual(stored, { url: PDF, stored: true });
  assert.equal(s.questions.length, 2);
});

test("a remembered answer lasts LOOKUP_AGAIN_DAYS, then is searched again", () => {
  forgetFreeTextLookups();
  const key = freeTextKey("Ridge Academy", "Austin, TX");
  const t0 = Date.parse("2026-11-28T12:00:00Z");
  rememberLookup(key, { url: PDF, stored: false }, t0);
  const day = 86_400_000;
  assert.deepEqual(rememberedLookup(key, t0 + (LOOKUP_AGAIN_DAYS - 1) * day), { url: PDF, stored: false });
  assert.equal(rememberedLookup(key, t0 + LOOKUP_AGAIN_DAYS * day), null);
  assert.equal(freeTextLookupCount(), 0, "an expired answer is dropped");
});

test("the memory is capped: past 2,000 schools the oldest goes first", () => {
  forgetFreeTextLookups();
  const t0 = Date.parse("2026-11-28T12:00:00Z");
  for (let i = 0; i <= 2_000; i++) rememberLookup(`school ${i}|town`, { url: null, reason: "none" }, t0);
  assert.equal(freeTextLookupCount(), 2_000);
  assert.equal(rememberedLookup("school 0|town", t0), null);
  assert.notEqual(rememberedLookup("school 2000|town", t0), null);
  forgetFreeTextLookups();
});
