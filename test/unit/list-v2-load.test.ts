import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { ListCriteria, ListSchool } from "../../src/lib/collegesV10.js";
import { interestParagraph, opportunityRaw, opportunityRawWeighted, type OpportunityHit } from "../../src/lib/listMatch.js";
import { resetListMatchForTest, V2_OPPORTUNITY_CANDIDATES, type MatchLoadDeps } from "../../src/lib/listMatchLoad.js";
import { CORE_FEATURE_KEYS } from "../../src/lib/listContract.js";
import { loadListV2, V2_ATTRIBUTE_KEYS } from "../../src/lib/listV2Load.js";

// List builder v2's loader with the form (lib/listV2Load.ts) on a fake database, and the v2 opportunity pick.

type Answer = { data: unknown; error: unknown };
type Query = { table: string; cols: string; filters: [string, string, unknown][] };

function fakeDb(answer: (q: Query) => Answer, rpc: (name: string, args: Record<string, unknown>) => Answer) {
  const seen: Query[] = [];
  const rpcs: { name: string; args: Record<string, unknown> }[] = [];
  const builder = (q: Query) => {
    const b = {
      eq: (c: string, v: unknown) => (q.filters.push(["eq", c, v]), b),
      in: (c: string, v: unknown) => (q.filters.push(["in", c, v]), b),
      not: (c: string, op: string, v: unknown) => (q.filters.push(["not", c, [op, v]]), b),
      is: (c: string, v: unknown) => (q.filters.push(["is", c, v]), b),
      order: () => b,
      limit: () => b,
      maybeSingle: () => Promise.resolve(answer(q)),
      then: (ok: (a: Answer) => unknown, no: (e: unknown) => unknown) => Promise.resolve(answer(q)).then(ok, no),
    };
    return b;
  };
  return {
    client: {
      from: (table: string) => ({
        select: (cols: string) => {
          const q = { table, cols, filters: [] };
          seen.push(q);
          return builder(q);
        },
      }),
      rpc: (name: string, args: Record<string, unknown>) => {
        rpcs.push({ name, args });
        return Promise.resolve(rpc(name, args));
      },
    } as never,
    seen,
    rpcs,
  };
}

const STUDENT = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const listSchool = (id: string, over: Partial<ListSchool> = {}): ListSchool => ({
  collegeId: id, slug: id, name: id, initials: null, brandColor: null, city: null, state: "VT", website: null, lat: 44, lng: -72,
  undergrads: 1800, setting: "Rural", testPolicy: "optional", admit: 50, satMid: 1300, gpaMid: 3.7, needRating: 5, largestGroupPct: 50,
  fields: [], regularDeadline: null, ...over,
});
const criteria = (over: Partial<ListCriteria> = {}): ListCriteria => ({
  majors: [], sizes: [], settings: [], testOptional: null, miles: 3000, origin: null, aid: "No preference", diversity: "No preference", ...over,
});

type FeatureRowIn = { college_id: string; feature_key: string; source_type: string; source_year: number | null; value: number | null; extracted_at: string };
const FEATURE_ROWS: FeatureRowIn[] = [
  { college_id: A, feature_key: "residential", source_type: "scraped", source_year: null, value: 0.2, extracted_at: "2026-12-01T00:00:00Z" },
  { college_id: A, feature_key: "residential", source_type: "cds", source_year: 2025, value: 0.9, extracted_at: "2026-12-01T00:00:00Z" },
  { college_id: A, feature_key: "greek_life", source_type: "scraped", source_year: null, value: 0.6, extracted_at: "2026-12-01T00:00:00Z" },
  { college_id: B, feature_key: "pct_need_met", source_type: "cds", source_year: 2025, value: 1, extracted_at: "2026-12-01T00:00:00Z" },
];
/** list_v2_feature_rows' shape (20261229800002): per school, [key, source, year, value, extracted_at] rows. */
const asRpc = (rows: FeatureRowIn[]) =>
  [...new Set(rows.map((r) => r.college_id))].map((c) => ({
    c,
    r: rows.filter((r) => r.college_id === c).map((r) => [r.feature_key, r.source_type, r.source_year, r.value, r.extracted_at]),
  }));

function world(
  opts: { answers?: unknown; support?: unknown; notes?: Record<string, unknown>[]; featureRows?: FeatureRowIn[]; noFeatureRpc?: boolean; workspace?: Record<string, unknown>[]; completions?: Answer } = {}
) {
  const featureRows = opts.featureRows ?? FEATURE_ROWS;
  return fakeDb(
    (q) => {
      switch (q.table) {
        case "student_list_private_answers":
          return { data: { income_band: "0-30k", support_services: opts.support ?? ["first_gen"] }, error: null };
        case "student_list_preferences":
          return { data: { home_state: "VT", answers: opts.answers ?? null }, error: null };
        case "college_stats":
          return { data: [{ college_id: A, control: "private", avg_net_price: 20000, net_price_by_income: {}, grad_rate: 0.8, retention_rate: 0.9, student_faculty_ratio: 9 }], error: null };
        case "college_feature_values":
          return { data: featureRows, error: null };
        case "college_counselor_notes":
          return { data: opts.notes ?? [], error: null };
        case "student_preference_cards":
          return { data: [], error: null };
        case "profiles":
          return { data: { headline: null }, error: null };
        case "student_personal_details":
          return { data: { intended_majors: [] }, error: null };
        case "activities":
          return { data: [], error: null };
        default:
          throw new Error(`unexpected table ${q.table}`);
      }
    },
    (name) => {
      if (name === "list_v2_feature_rows")
        return opts.noFeatureRpc ? { data: null, error: { code: "PGRST202" } } : { data: asRpc(featureRows), error: null };
      if (name === "list_v2_completions") return opts.completions ?? { data: [], error: null };
      if (name === "crm_my_workspace") return { data: opts.workspace ?? [{ firm_id: null, is_admin: true }], error: null };
      if (name === "list_v2_programs")
        return { data: [{ college_id: A, total_awards: 500, programs: [{ cip: "1409", awards: 40, earnings: 90000 }], families: ["14", "52", "x"] }, { college_id: B, total_awards: 300, programs: [] }], error: null };
      return { data: [], error: null };
    }
  );
}

const deps = (db: ReturnType<typeof fakeDb>, embedded: string[] = []): MatchLoadDeps => ({
  db: db.client,
  svc: null,
  embed: async (texts) => (embedded.push(...texts), texts.map(() => [1, 0, 0, 0])),
  model: "test-model",
  dim: 4,
  log: { warn: () => {} },
});

beforeEach(() => resetListMatchForTest());

test("no usable form: no preferences (the card-sort path); attributes through precedence; families parsed", async () => {
  const db = world();
  const load = await loadListV2(deps(db), STUDENT, criteria({ majors: ["Software Engineering"] }), [listSchool(A), listSchool(B)]);
  assert.equal(load.prefs, null);
  const a = load.schools.get(A)!;
  assert.equal(a.features?.residential, 0.9, "official CDS outranks the scrape");
  assert.equal(a.core.residential, 0.9);
  assert.equal(a.features?.greek_life, 0.6);
  assert.deepEqual([...(a.families ?? [])].sort(), ["14", "52"], "only 2-digit strings");
  assert.equal(load.schools.get(B)!.families, null, "no families field (before the migration): unknown");
  assert.equal(a.studentFacultyRatio, 9);
  assert.equal(a.undergrads, 1800);
  assert.deepEqual([...load.ctx.schoolCips.get(A)!], ["1409"]);
  // v1's loader ran without its feature read, with the weighted opportunity pick.
  assert.ok(!db.seen.some((q) => q.table === "college_core_features"));
  const opp = db.rpcs.filter((r) => r.name === "match_college_opportunities");
  for (const r of opp) assert.equal(r.args.p_top_k, V2_OPPORTUNITY_CANDIDATES);
  // One list_v2_feature_rows call for every candidate, no plain selects (the CDS odds read, filtered by source, apart).
  assert.ok(!db.seen.some((q) => q.table === "college_feature_values" && !isCdsOddsRead(q)));
  const calls = db.rpcs.filter((r) => r.name === "list_v2_feature_rows");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.args.p_college_ids, [A, B]);
  const keys = calls[0]!.args.p_keys as string[];
  assert.ok(keys.includes("pct_need_met") && !keys.includes("airport_access") && keys.includes("residential"));
});

/** lib/listV2Load.ts's CDS odds read (admit rate / SAT / GPA, filtered by source_type): not the attribute read. */
const isCdsOddsRead = (q: { filters: unknown[][] }) => q.filters.some((f) => f[1] === "source_type");

test("every core (card-sort) feature key is read and reaches school.core (review of #278: preprofessional was dropped)", async () => {
  assert.ok(CORE_FEATURE_KEYS.every((k) => V2_ATTRIBUTE_KEYS.includes(k)));
  const rows = CORE_FEATURE_KEYS.map((k, i) => ({ college_id: A, feature_key: k, source_type: "scraped", source_year: null, value: (i + 1) / 100, extracted_at: "2026-12-01T00:00:00Z" }));
  for (const noFeatureRpc of [false, true]) {
    const db = world({ featureRows: rows, noFeatureRpc });
    const load = await loadListV2(deps(db), STUDENT, criteria(), [listSchool(A)]);
    const core = load.schools.get(A)!.core;
    CORE_FEATURE_KEYS.forEach((k, i) => assert.equal(core[k], (i + 1) / 100, `${k} reaches school.core (rpc ${!noFeatureRpc})`));
  }
});

test("before list_v2_feature_rows exists (PGRST202): the plain selects, same answer", async () => {
  const db = world({ noFeatureRpc: true });
  const load = await loadListV2(deps(db), STUDENT, criteria(), [listSchool(A), listSchool(B)]);
  assert.equal(load.schools.get(A)!.features?.residential, 0.9);
  assert.equal(load.schools.get(B)!.features?.pct_need_met, 1);
  const values = db.seen.filter((q) => q.table === "college_feature_values" && !isCdsOddsRead(q));
  assert.ok(values.length >= 1);
  const keys = values[0]!.filters.find((f) => f[1] === "feature_key")![2] as string[];
  assert.ok(keys.includes("preprofessional"));
});

test("a feature read that fails for another reason leaves attributes unknown, never throws", async () => {
  const db = world();
  const rpc = db.client as unknown as { rpc: (n: string, a: Record<string, unknown>) => Promise<unknown> };
  const orig = rpc.rpc;
  rpc.rpc = (n, a) => (n === "list_v2_feature_rows" ? Promise.resolve({ data: null, error: { code: "57014" } }) : orig(n, a));
  const load = await loadListV2(deps(db), STUDENT, criteria(), [listSchool(A)]);
  assert.deepEqual(load.schools.get(A)!.features, {});
});

test("a counselor note's value sits between official data and scrapes; the newest note wins", async () => {
  const db = world({
    notes: [
      { college_id: A, feature_key: "greek_life", value: 0.1, updated_at: "2026-12-02T00:00:00Z" },
      { college_id: A, feature_key: "greek_life", value: 0.3, updated_at: "2026-12-05T00:00:00Z" },
      { college_id: A, feature_key: "residential", value: 0.1, updated_at: "2026-12-05T00:00:00Z" },
      { college_id: B, feature_key: "honors_program", value: 0.7, updated_at: "2026-12-05T00:00:00Z" },
      { college_id: B, feature_key: "honors_program", value: 7, updated_at: "2026-12-06T00:00:00Z" },
    ],
  });
  const load = await loadListV2(deps(db), STUDENT, criteria(), [listSchool(A), listSchool(B)]);
  assert.equal(load.schools.get(A)!.features?.greek_life, 0.3, "the newest note beats the scrape");
  assert.equal(load.schools.get(A)!.features?.residential, 0.9, "official beats the note");
  assert.equal(load.schools.get(B)!.features?.honors_program, 0.7, "a note alone counts; an out-of-range value is ignored");
});

test("counselor notes: only the caller's current workspace (firm, else solo); a student's own run reads none", async () => {
  const FIRM = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const notesQuery = (db: ReturnType<typeof fakeDb>) => db.seen.filter((q) => q.table === "college_counselor_notes");

  const solo = world();
  await loadListV2(deps(solo), STUDENT, criteria(), [listSchool(A)]);
  assert.deepEqual(notesQuery(solo)[0]!.filters.find((f) => f[1] === "firm_id"), ["is", "firm_id", null], "solo: firm_id null only");

  const firm = world({ workspace: [{ firm_id: FIRM, is_admin: false }] });
  await loadListV2(deps(firm), STUDENT, criteria(), [listSchool(A)]);
  assert.deepEqual(notesQuery(firm)[0]!.filters.find((f) => f[1] === "firm_id"), ["eq", "firm_id", FIRM], "firm: the firm's notes, not old solo ones");

  const student = world({ workspace: [], notes: [{ college_id: A, feature_key: "greek_life", value: 0.3, updated_at: "2026-12-05T00:00:00Z" }] });
  const load = await loadListV2(deps(student), STUDENT, criteria(), [listSchool(A)]);
  assert.equal(notesQuery(student).length, 0, "no workspace: the notes table isn't read");
  assert.equal(load.schools.get(A)!.features?.greek_life, 0.6, "the scrape stands");
});

test("a form: preferences made here, the form's majors when the request has none, its free text in the interest paragraph", async () => {
  const db = world({ answers: { version: 1, importance: { support: "very", size: "very" }, sizes: ["under_2k"], majors: ["Software Engineering"], idealCollege: "quirky and near the ocean" } });
  const embedded: string[] = [];
  const load = await loadListV2(deps(db, embedded), STUDENT, criteria(), [listSchool(A), listSchool(B)]);
  assert.ok(load.prefs);
  assert.equal(load.prefs!.usesPrivateSupport, true);
  assert.deepEqual(load.student.majors, [["1409"]]);
  assert.deepEqual(load.ctx.cips, [], "the Majors dealbreaker stays on the request's majors");
  const programs = db.rpcs.find((r) => r.name === "list_v2_programs")!;
  assert.deepEqual(programs.args.p_cips, ["1409"]);
  assert.ok(embedded.some((t) => t.includes("Ideal college: quirky and near the ocean.")), embedded.join(" | "));
  // The private picks never leave as text.
  assert.ok(!embedded.some((t) => /first.gen/i.test(t)));
});

test("a stored form that doesn't parse is no form", async () => {
  const load = await loadListV2(deps(world({ answers: { version: 1, importance: { size: "very" }, incomeBand: "0-30k" } })), STUDENT, criteria(), [listSchool(A)]);
  assert.equal(load.prefs, null);
});

const hit = (id: string, category: string, similarity: number, weight: number): OpportunityHit => ({ id, name: id, category, quote: null, sourceUrl: null, similarity, weighted: similarity * weight });

test("v2 opportunity score: the top 3 by cosine x category weight (spec), where v1 takes the top 3 by cosine", () => {
  const hits = [hit("c1", "community", 0.9, 0.4), hit("c2", "community", 0.88, 0.4), hit("c3", "community", 0.86, 0.4), hit("a1", "academic_program", 0.8, 1)];
  const v2 = opportunityRawWeighted(hits);
  assert.deepEqual(v2.top.map((t) => t.id), ["a1", "c1", "c2"]);
  assert.ok(Math.abs(v2.raw! - (0.8 + 0.36 + 0.352) / 3) < 1e-9);
  assert.deepEqual(opportunityRaw(hits).top.map((t) => t.id), ["c1", "c2", "c3"], "v1 unchanged");
  assert.deepEqual(opportunityRawWeighted([]), { raw: null, top: [] });
});

test("interest paragraph: without the form's fields it is exactly v1's (same cached vector)", () => {
  const base = { majors: ["Biology"], headline: "Tide pools", activities: [], lovedCards: [] };
  assert.equal(interestParagraph(base), "Intended majors: Biology. Tide pools.");
  assert.equal(
    interestParagraph({ ...base, wouldLove: "marine mammal research", idealCollege: "near the ocean.", interestAreas: ["ecology"] }),
    "Intended majors: Biology. Interested in: ecology. Would love: marine mammal research. Ideal college: near the ocean. Tide pools."
  );
});

test("a broad major: the family code is asked for, and a school with any program of the family covers it", async () => {
  const db = world();
  const load = await loadListV2(deps(db), STUDENT, criteria({ majors: ["Engineering"] }), [listSchool(A), listSchool(B)]);
  assert.deepEqual(load.ctx.cips, ["14"]);
  const call = db.rpcs.find((r) => r.name === "list_v2_programs")!;
  assert.deepEqual(call.args.p_cips, ["14"]);
  assert.deepEqual([...load.ctx.schoolCips.get(A)!], ["14"], "1409 is in family 14");
  assert.deepEqual([...load.ctx.schoolCips.get(B)!], [], "program data, nothing in the family: fails Majors");
});

test("the form's dealbreakers: budget priced at the student's net price, places, and the form's majors when the request has none", async () => {
  const answers = {
    version: 1,
    importance: { net_cost: "dealbreaker", location: "dealbreaker", program_availability: "dealbreaker" },
    budgetMax: 15000,
    places: ["northeast"],
    majors: ["Software Engineering"],
  };
  const db = world({ answers });
  const load = await loadListV2(deps(db), STUDENT, criteria(), [listSchool(A), listSchool(B)]);
  assert.ok(load.prefs);
  assert.equal(load.ctx.budget?.max, 15000);
  // A: private, average net price $20,000 (no band for this range) -> over the ceiling; B: no stats -> unknown.
  assert.equal(load.ctx.budget?.priceOf(A), 20000);
  assert.equal(load.ctx.budget?.priceOf(B), null);
  assert.deepEqual(load.ctx.places, ["northeast"]);
  assert.deepEqual(load.criteria.majors, ["Software Engineering"]);
  assert.deepEqual(load.ctx.cips, ["1409"]);
});

test("a track (pre-med) adds its opportunity text to the interest vector; free text stays in the embedded paragraph only", async () => {
  const { interestWithTracks } = await import("../../src/lib/listV2Load.js");
  const x = interestWithTracks({ version: 1, lovePrograms: "marine mammal research", idealCollege: "artsy, near the ocean" }, ["Pre-med", "Biology"]);
  assert.equal(x.wouldLove, "marine mammal research");
  assert.equal(x.idealCollege, "artsy, near the ocean");
  assert.ok(x.interestAreas.some((t) => /pre-medical/i.test(t)));
  assert.deepEqual(interestWithTracks(null, ["Biology"]).interestAreas, []);
});

test("6-digit majors: a group-level major makes no completions call and sets no completions (exactly as before)", async () => {
  const db = world({ completions: { data: [{ college_id: A, data_year: 2024, total_awards: 500, programs: [] }], error: null } });
  const load = await loadListV2(deps(db), STUDENT, criteria({ majors: ["Biology", "Engineering", "pre-med"] }), [listSchool(A), listSchool(B)]);
  assert.equal(db.rpcs.filter((r) => r.name === "list_v2_completions").length, 0);
  assert.equal(load.student.majors6, undefined);
  for (const s of load.schools.values()) assert.equal("completions" in s, false);
});

test("6-digit majors: one completions call for the program and its group's other programs; a school without rows is unknown", async () => {
  const db = world({
    completions: { data: [{ college_id: A, data_year: 2024, total_awards: 500, programs: [{ cip: "140903", awards: 40, second_major_awards: null }, { cip: "140901", awards: 12 }] }], error: null },
  });
  const load = await loadListV2(deps(db), STUDENT, criteria({ majors: ["Software Engineering", "Biology"] }), [listSchool(A), listSchool(B)]);
  const calls = db.rpcs.filter((r) => r.name === "list_v2_completions");
  assert.equal(calls.length, 1);
  const codes = calls[0]!.args.p_cips as string[];
  assert.equal(codes[0], "140903", "the student's own program first");
  assert.ok(codes.includes("140901") && codes.every((c) => c.startsWith("1409")), "then the rest of group 14.09 only");
  assert.ok(codes.length <= 50);
  assert.deepEqual(load.student.majors6, [["140903"], []]);
  assert.deepEqual([...(load.schools.get(A)!.completions ?? [])].sort(), ["140901", "140903"]);
  assert.equal(load.schools.get(B)!.completions, null, "no completions rows: unknown");
  // The Majors dealbreaker stays on 4-digit groups.
  assert.deepEqual(load.ctx.cips, ["1409", "2601"]);
});

test("6-digit majors: before list_v2_completions exists (PGRST202) every school is unknown, never throws", async () => {
  const db = world({ completions: { data: null, error: { code: "PGRST202" } } });
  const load = await loadListV2(deps(db), STUDENT, criteria({ majors: ["Marine Biology"] }), [listSchool(A), listSchool(B)]);
  assert.deepEqual(load.student.majors6, [["261302"]]);
  for (const s of load.schools.values()) assert.equal("completions" in s, false, "an empty answer adds nothing to the schools");
});
