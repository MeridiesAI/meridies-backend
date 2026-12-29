/**
 * The comparison sheet's database source: for each student, the v1 list and the v2 list built the way
 * POST /colleges/list-builder builds them (src/routes/collegesV10.ts), through the same exported helpers and library
 * calls, with no HTTP, no model call and no learning row written.
 *
 * KEEP IN STEP WITH THE ROUTE: the candidate reads (loadListSchools + catalogListCandidates / catalogListCandidatesV2),
 * the v2 branch (loadListV2 -> loadLearnedWeights -> planV2Scoring -> applyCdsOdds -> buildListV2 -> bandCounts) and the
 * v1 branch (buildList, with list matching only when asked) are copied from the handler, as evals/list/pipeline.ts does.
 *
 * What differs from a counselor's own run, on purpose:
 *   - Both lists are built whatever the counselor's list_match_v2 switch says (that is the point of the comparison).
 *   - The criteria are the form's starting answers (GET /colleges/list-builder/defaults): the student's own majors,
 *     nothing else assumed. The v2 form's dealbreakers are then filled in by loadListV2 exactly as in the route.
 *   - The reads run on the service client (no caller), so the practice's counselor notes are not applied
 *     (crm_my_workspace answers nothing without a signed-in caller); the income range and support picks ARE read, as
 *     for the student's primary counselor, and stay inside loadListV2/planV2Scoring: nothing here copies them out.
 *   - No embedding by default (`embed` refuses, no vector cache read or written): no opportunity scores on either side.
 *     `--embeddings` runs the in-process gte-small model (still no cache write, no API call).
 *   - v1 is the plain list (odds order, LIST_MATCH_ENABLED off) unless `--v1-match`.
 */

import type { FastifyRequest } from "fastify";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildList, type ListCriteria, type ListPick, type ListSchool } from "../../src/lib/collegesV10.js";
import { applyCdsOdds } from "../../src/lib/cds/cdsOdds.js";
import { loadLearnedWeights } from "../../src/lib/listLearnedWeights.js";
import { studentWeights } from "../../src/lib/listMatch.js";
import { loadListMatchRun, type MatchLoadDeps } from "../../src/lib/listMatchLoad.js";
import { bandCounts, buildListV2 } from "../../src/lib/listV2.js";
import { loadListV2 } from "../../src/lib/listV2Load.js";
import { planV2Scoring } from "../../src/lib/listV2Plan.js";
import { catalogListCandidates, catalogListCandidatesV2, loadListSchools, studentNumbers } from "../../src/routes/collegesV10.js";
import { displayName, pickShown, type RunInfo, type ShownSchool, type StudentLists } from "./sheet.js";

/** Log lines carry a part and an error code only (the loaders' own shape); never a student's data. */
const log = {
  warn: (obj: unknown, msg?: string) => console.error(`warn: ${msg ?? ""} ${JSON.stringify(obj)}`),
  info: () => {},
  error: (obj: unknown, msg?: string) => console.error(`error: ${msg ?? ""} ${JSON.stringify(obj)}`),
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => log,
};

/** The route's starting criteria (GET /colleges/list-builder/defaults). */
export const defaultCriteria = (majors: string[]): ListCriteria => ({
  majors,
  sizes: [],
  settings: [],
  testOptional: null,
  miles: 500,
  origin: null,
  aid: "No preference",
  diversity: "No preference",
});

/** The route's default page size for v1 (DEFAULT_PER_TIER in routes/collegesV10.ts). */
export const V1_PER_TIER = 4;

export type LiveOptions = { sizes: RunInfo["sizes"]; v1Match: boolean; embeddings: boolean };

const clone = (xs: readonly ListSchool[]): ListSchool[] => xs.map((s) => ({ ...s, fields: [...s.fields] }));
const shown = (picks: readonly ListPick[]): ShownSchool[] => picks.map((p) => ({ name: p.school.name, fit: p.fit }));

async function matchDeps(svc: SupabaseClient, embeddings: boolean): Promise<MatchLoadDeps> {
  const base = { db: svc, svc: null, log };
  if (!embeddings) return { ...base, embed: () => Promise.reject(new Error("embeddings off for the comparison")), model: "off", dim: 384, deadlineMs: 0 };
  const { embed, EMBEDDING_MODEL, EMBEDDING_DIM } = await import("../../src/lib/embeddings.js");
  return { ...base, embed, model: EMBEDDING_MODEL, dim: EMBEDDING_DIM, deadlineMs: 60_000 };
}

/** The students of one counselor's roster (profiles.counselor_id, role student), in id order. */
export async function caseloadIds(svc: SupabaseClient, counselorId: string, max: number): Promise<string[]> {
  const { data, error } = await svc.from("profiles").select("id").eq("counselor_id", counselorId).eq("role", "student").order("id").limit(max);
  if (error) throw new Error(`Couldn't read the caseload (${error.code ?? "error"})`);
  return ((data ?? []) as { id: string }[]).map((r) => String(r.id));
}

/** One student's two lists. */
async function oneStudent(svc: SupabaseClient, request: FastifyRequest, studentId: string, fallbackName: string, opts: LiveOptions, deps: MatchLoadDeps): Promise<StudentLists> {
  const student = await studentNumbers(request, studentId);
  const criteria = defaultCriteria(student.intendedMajors);
  const curated = await loadListSchools(request);
  const have = new Set(curated.map((s) => s.collegeId));

  // v1 (the route's else-branch).
  const v1Candidates = [...clone(curated), ...(await catalogListCandidates(request, criteria, have))];
  const matchRun = opts.v1Match ? await loadListMatchRun({ ...deps, crawlV2: false }, studentId, v1Candidates.map((s) => s.collegeId)) : null;
  const v1 = buildList(student.numbers, v1Candidates, criteria, matchRun?.inputs);

  // v2 (the route's v2 branch, quota mode: no perTier).
  const v2Candidates = [...clone(curated), ...(await catalogListCandidatesV2(request, criteria, have))];
  const v2Deps = { ...deps, crawlV2: true };
  const load = await loadListV2(v2Deps, studentId, criteria, v2Candidates);
  const opps = new Map([...(load.match?.inputs ?? new Map())].map(([id, m]) => [id, { raw: m.opportunityRaw, top: m.topOpportunities }]));
  const learned = load.prefs ? null : await loadLearnedWeights(svc, studentId, log);
  const plan = planV2Scoring({
    student: load.student,
    schools: load.schools,
    cardWeights: load.match?.weights ?? studentWeights([]),
    cardStated: load.match?.stated ?? null,
    prefs: load.prefs,
    opportunities: opps,
    learned,
  });
  const built = buildListV2(student.numbers, applyCdsOdds(v2Candidates, load.oddsOverrides), load.criteria, load.ctx, plan.score);
  const available = { reach: 0, target: 0, likely: 0 };
  for (const p of built.picks) available[p.fit]++;
  const counts = bandCounts(available);
  const v2Shown = (["reach", "target", "likely"] as const).flatMap((f) => built.picks.filter((p) => p.fit === f).slice(0, counts[f]));

  const picked = pickShown(v1.picks, v2Shown, opts.sizes, V1_PER_TIER);
  return { studentKey: studentId, displayName: displayName(student.fullName, fallbackName), v1: shown(picked.v1), v2: shown(picked.v2) };
}

/** Every named student's two lists, one at a time. A student that fails is skipped and counted (never named). */
export async function liveStudents(svc: SupabaseClient, ids: readonly string[], opts: LiveOptions): Promise<{ students: StudentLists[]; failed: number }> {
  const request = { db: svc, log } as unknown as FastifyRequest;
  const deps = await matchDeps(svc, opts.embeddings);
  const students: StudentLists[] = [];
  let failed = 0;
  for (const [i, id] of ids.entries()) {
    try {
      students.push(await oneStudent(svc, request, id, `Student ${i + 1}`, opts, deps));
    } catch (err) {
      failed++;
      console.error(`Student #${i + 1} of ${ids.length}: couldn't build the lists (${err instanceof Error ? err.message.slice(0, 120) : "error"}); skipped.`);
    }
  }
  return { students, failed };
}
