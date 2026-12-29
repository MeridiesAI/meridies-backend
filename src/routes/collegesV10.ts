/**
 * Colleges, v8-v10 (registered under /colleges beside routes/colleges.ts).
 *
 *   GET    /colleges/search?q=            Search & research: ranked as the demo
 *                                          ranks it ("Co" -> Colgate, Columbia,
 *                                          Cornell), aliases included
 *   GET    /colleges/recommended          "Recommended based on your roster":
 *                                          schools on the caller's students'
 *                                          lists, with who put them there
 *   GET    /colleges/slug/:slug           a card by slug (the logo/photo key)
 *   GET    /colleges/compare?ids=a,b,...  Let's Compare: any number of schools
 *   GET    /colleges/photo-credits        every campus photo's attribution, for a
 *                                          credits page
 *   GET    /colleges/:id/extras           profile facts, the curated admitted
 *                                          shape, CDS, rounds, programs, webinar
 *                                          advice, and what the school's own site
 *                                          says (siteInfo)
 *   POST   /colleges/:id/lookup           "Look up info & photo": reads the school's
 *                                          site, saves what it says about applying,
 *                                          finds a campus picture
 *   GET    /colleges/:id/webinar-tips
 *   POST   /colleges/:id/webinar-tips
 *   PATCH  /colleges/webinar-tips/:tipId
 *   DELETE /colleges/webinar-tips/:tipId
 *   POST   /colleges/research/folder      where a pasted link or file goes:
 *                                          Policy & research › <School>
 *   GET    /colleges/list-builder/schools the schools the builder knows (map marks)
 *   POST   /colleges/list-builder         Build College Lists: Reach / Target /
 *                                          Safety for one student
 *
 * The catalog itself is served from this process's copy (lib/collegeCatalogStore.ts)
 * and read from the tables when there is none; everything about a caller or
 * their students is read each time, as them.
 *
 * Catalog reads are open to any signed-in user, like routes/colleges.ts. The
 * roster, the research folder, tips and the list builder are counselor-only.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLUMNS as ACCESSIBILITY_COLUMNS, loadMergedRecords, loadOverrides, mergeOverride, toRecord, type AccessibilityRecord } from "../lib/collegeAccessibility.js";
import { matchCatalogNames, programTitlesOf, searchCatalog, type Catalog, type CatalogSchool } from "../lib/collegeCatalog.js";
import { collegeCatalog, collegeCatalogChanged, collegeRecords, startCollegeCatalog, type CollegeRecord } from "../lib/collegeCatalogStore.js";
import { FAST_MODEL, enforceNoProse, runStructured } from "../lib/anthropic.js";
import { HttpError, badRequest, fromPostgrest, notFound, unavailable } from "../lib/errors.js";
import { PHOTO_COLUMNS, isMissingPhotoSchema, loadCollegePhotos, toCollegePhoto, type CollegePhoto, type CollegePhotoRow } from "../lib/collegePhotos.js";
import { requireRole, requireRoleIn, resolveStudentId } from "../lib/guards.js";
import { limit } from "../lib/limits.js";
import { logChoices, logImpressions } from "../lib/listLearning.js";
import { reasonCitesOnlyOwn, SCORING_VERSION_V1, studentWeights, type ExplainProgram, type MatchScore } from "../lib/listMatch.js";
import { defaultMatchDeps, listMatchEnabled, listMatchV2For, listMatchV2State, loadListMatchRun, type MatchRun } from "../lib/listMatchLoad.js";
import { bandCounts, buildListV2 } from "../lib/listV2.js";
import { hideLabels, studentHidesFit, studentsSeeLabels } from "../lib/listV2Labels.js";
import { attachHidden } from "../lib/fitColumns.js";
import { loadCdsOddsOverrides, loadListV2 } from "../lib/listV2Load.js";
import { applyCdsOdds } from "../lib/cds/cdsOdds.js";
import { loadLearnedWeights } from "../lib/listLearnedWeights.js";
import { planV2Scoring } from "../lib/listV2Plan.js";
import { reasonMentionsSensitive } from "../lib/listPrivacy.js";
import { OPPORTUNITY_CATEGORIES } from "../lib/listContract.js";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../lib/context/pack.js";
import { collegeLogoUrls, loadCollegeLogos, logoUrlOf } from "../lib/collegeLogos.js";
import { lookUpLogoOnly, lookUpMediaSoon } from "../lib/collegeMediaLookup.js";
import { lookUpCollege } from "../lib/collegeLookup.js";
import { runCollegeLookup } from "../lib/collegeLookupRun.js";
import { SITE_INFO_COLUMNS, buildSiteInfo, toSiteInfo, type AiCall, type SiteInfoRow } from "../lib/collegeSiteInfo.js";
import { fetchPageMeta, fetchSitePage, fileKindOf, linkError, normalizeLink } from "../lib/links.js";
import { schoolForResearch } from "../lib/collegeMatch.js";
import { supabasePhotoStore } from "../lib/ingest/collegePhotos.js";
import { wikimediaClient } from "../lib/ingest/wikimedia.js";
import { isResultsNotApplied } from "../lib/resultsAvailability.js";
import { serviceClient } from "../lib/supabase.js";
import { requireStudentAiTools } from "../lib/practiceSettings.js";
import { STAGE_STATUS } from "../lib/studentApplication.js";
import { fitsForSchools, stampFits } from "../lib/studentListFit.js";
import { addToList } from "./application.js";
import { findOrCreateChild, practiceFolder } from "../lib/practiceFolders.js";
import { fourPointGpa, gpaLabel } from "../lib/gpa.js";
import { toAidBandRating, toAidRating } from "../lib/serialize.js";
import {
  AID_FLOOR,
  AID_OPTIONS,
  COLLEGE_CARD_COLUMNS,
  DIVERSITY_OPTIONS,
  LIST_MILES,
  LOCATION_TYPES,
  SCHOOL_SIZES,
  buildList,
  decodeCursor,
  encodeCursor,
  roundsFrom,
  searchFilters,
  searchQuery,
  type SearchQuery,
  safeIlikeTerm,
  searchRank,
  sizeLabel,
  toAdmittedProfile,
  toCdsEdition,
  toCollegeCard,
  toAdmissionFactors,
  toApplicationRequirements,
  toCollegePolicies,
  toCollegeProgram,
  toFieldOfStudy,
  toListSchool,
  listSchoolFromCatalog,
  toMajorAdmitRate,
  toOfficialStats,
  toSearchStats,
  toProfileFacts,
  toWebinarTip,
  listPickDto,
  type Fit,
  type ListCriteria,
  type ListPick,
  type ListSchool,
} from "../lib/collegesV10.js";

type Row = Record<string, unknown>;

const idParam = z.object({ id: z.string().uuid() });
const tipParam = z.object({ tipId: z.string().uuid() });
/** An empty body is a plain lookup; `refresh` reads the school's site again whatever is saved. */
const lookupBody = z.object({ refresh: z.boolean().optional() }).strict();

const tipBody = z
  .object({
    source: z.string().trim().min(1).max(200),
    sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    tip: z.string().trim().min(1).max(600),
    sourceUrl: z.string().trim().url().max(2000).refine((u) => /^https?:\/\//i.test(u)).nullable().optional(),
    share: z.enum(["firm", "me"]).optional(),
  })
  .strict();

export const listCriteriaSchema = z
  .object({
    majors: z.array(z.string().trim().min(1).max(120)).max(12),
    sizes: z.array(z.enum(SCHOOL_SIZES.map((s) => s.label) as [string, ...string[]])).max(4),
    settings: z.array(z.enum(LOCATION_TYPES)).max(5),
    testOptional: z.enum(["Yes", "No"]).nullable(),
    miles: z.number().int().min(LIST_MILES.min).max(LIST_MILES.max),
    /** Where distance is measured from; null leaves distance out entirely. */
    origin: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        label: z.string().trim().min(1).max(120),
      })
      .strict()
      .nullable(),
    aid: z.enum(AID_OPTIONS),
    diversity: z.enum(DIVERSITY_OPTIONS),
    learningSupport: z.enum(["any", "enhanced", "comprehensive"]).optional(),
  })
  .strict();

/** These schools in the in-memory catalog, in the table's order (as `id in (...)` reads them), or null when one isn't there (added since it was loaded). */
function schoolsIn(cat: Catalog, ids: string[]): CatalogSchool[] | null {
  const out = ids.map((id) => cat.byId.get(id));
  return out.every((c) => c !== undefined) ? (out as CatalogSchool[]).sort((a, b) => a.storedAt - b.storedAt) : null;
}

/** Every school with a list profile, joined to its catalog row and Meridies need rating. */
export async function loadListSchools(request: FastifyRequest): Promise<ListSchool[]> {
  const cat = collegeCatalog();
  // New objects every time: the list builder writes the practice's own support level on them.
  if (cat) return cat.listed.map((c) => toListSchool(c.card as Row, c.list as Row, c.needRating));
  const { data: lists, error } = await request.db.from("college_list_profiles").select("*").limit(5000);
  if (error) throw fromPostgrest(error);
  const listRows = (lists ?? []) as Row[];
  if (!listRows.length) return [];
  const ids = listRows.map((r) => String(r.college_id));
  const [colleges, ratings] = await Promise.all([
    request.db.from("colleges").select(COLLEGE_CARD_COLUMNS).in("id", ids),
    request.db.from("college_aid_ratings").select("college_id, rating").eq("kind", "need-based").in("college_id", ids),
  ]);
  if (colleges.error) throw fromPostgrest(colleges.error);
  if (ratings.error) throw fromPostgrest(ratings.error);
  const byId = new Map(((colleges.data ?? []) as unknown as Row[]).map((c) => [String(c.id), c]));
  const need = new Map(((ratings.data ?? []) as Row[]).map((r) => [String(r.college_id), Number(r.rating)]));
  return listRows
    .filter((l) => byId.has(String(l.college_id)))
    .map((l) => toListSchool(byId.get(String(l.college_id))!, l, need.get(String(l.college_id)) ?? null));
}

/** Schools by catalog id in the builder's shape: the curated list profiles first, then the rest of the catalog. */
export async function listSchoolsByIds(request: FastifyRequest, ids: string[]): Promise<ListSchool[]> {
  const want = new Set(ids);
  const curated = (await loadListSchools(request)).filter((s) => want.has(s.collegeId));
  const have = new Set(curated.map((s) => s.collegeId));
  const rest = ids.filter((id) => !have.has(id));
  return [...curated, ...(rest.length ? await catalogSchoolsByIds(request, rest) : [])];
}

/**
 * Schools from the whole catalog that fit the builder's hard criteria (distance,
 * majors, test-optional), through the search RPC, in the builder's shape. The
 * curated list-profile schools come from loadListSchools; these add the rest.
 */
export async function catalogListCandidates(request: FastifyRequest, c: ListCriteria, have: Set<string>): Promise<ListSchool[]> {
  const filters: Record<string, unknown> = {};
  const majors = c.majors.map((m) => safeIlikeTerm(m)).filter(Boolean);
  if (majors.length) filters.majors = majors;
  if (c.origin) filters.near = { lat: c.origin.lat, lng: c.origin.lng, miles: c.miles };
  if (c.testOptional === "Yes") filters.testPolicy = ["optional", "blind"];
  if (!Object.keys(filters).length) return [];
  const cat = collegeCatalog();
  const found = cat && searchCatalog(cat, { q: "", filters, sort: "enrollment", limit: 100 });
  if (found) return catalogSchoolsByIds(request, found.hits.map((h) => h.school.id).filter((id) => !have.has(id)));
  const { data, error } = await request.db.rpc("search_colleges", { p_q: "", p_filters: filters, p_sort: "enrollment", p_limit: 100, p_offset: 0 });
  if (error) throw fromPostgrest(error);
  const ids = ((data ?? []) as Row[]).map((r) => String(r.college_id)).filter((id) => !have.has(id));
  if (!ids.length) return [];
  return catalogSchoolsByIds(request, ids);
}

/**
 * List builder v2's catalog candidates (review follow-up 2). v1's search keeps only catalog schools that pass distance,
 * a program title and the test policy, so a school outside the radius never reaches v2 (relaxing Region found nothing
 * new) and one with unknown programs, policy or location was dropped instead of kept as "not verified". v2 asks for the
 * union of: v1's search (the best fits), the schools near the origin whatever their programs or policy (unknown data
 * kept), the schools with the majors wherever they are (Region can be relaxed), and with only Test optional set, the
 * largest schools whatever their policy. Each search is capped at 100, like v1's. v1 is unchanged.
 */
export async function catalogListCandidatesV2(request: FastifyRequest, c: ListCriteria, have: Set<string>): Promise<ListSchool[]> {
  const majors = c.majors.map((m) => safeIlikeTerm(m)).filter(Boolean);
  const near = c.origin ? { lat: c.origin.lat, lng: c.origin.lng, miles: c.miles } : null;
  const strict: Record<string, unknown> = {};
  if (majors.length) strict.majors = majors;
  if (near) strict.near = near;
  if (c.testOptional === "Yes") strict.testPolicy = ["optional", "blind"];
  if (!Object.keys(strict).length) return [];
  const searches: Record<string, unknown>[] = [strict];
  if (near && (majors.length || c.testOptional === "Yes")) searches.push({ near });
  if (majors.length && (near || c.testOptional === "Yes")) searches.push({ majors });
  if (!majors.length && !near) searches.push({});
  const cat = collegeCatalog();
  const ids: string[] = [];
  for (const filters of searches) {
    const found = cat && searchCatalog(cat, { q: "", filters, sort: "enrollment", limit: 100 });
    if (found) ids.push(...found.hits.map((h) => h.school.id));
    else {
      const { data, error } = await request.db.rpc("search_colleges", { p_q: "", p_filters: filters, p_sort: "enrollment", p_limit: 100, p_offset: 0 });
      if (error) throw fromPostgrest(error);
      ids.push(...((data ?? []) as Row[]).map((r) => String(r.college_id)));
    }
  }
  const unique = [...new Set(ids)].filter((id) => !have.has(id));
  // 100 ids a read: the SQL fallback names them in the address (the gateway answers 414 past 8 KB).
  const parts = Array.from({ length: Math.ceil(unique.length / 100) }, (_, i) => unique.slice(i * 100, i * 100 + 100));
  return (await Promise.all(parts.map((part) => catalogSchoolsByIds(request, part)))).flat();
}

/** One school of the in-memory catalog in the builder's shape, as catalogSchoolsByIds reads it. */
const listSchoolOf = (cat: Catalog, c: CatalogSchool): ListSchool | null =>
  c.stats &&
  listSchoolFromCatalog(c.card as Row, c.stats as Row, c.factorPolicy ?? ((c.card.test_policy as string | null) ?? null), c.needRating, programTitlesOf(cat, c));

/** Catalog schools (Scorecard facts) by id, in the builder's shape; one with no stats row is left out. */
export async function catalogSchoolsByIds(request: FastifyRequest, ids: string[]): Promise<ListSchool[]> {
  const cat = collegeCatalog();
  const known = cat && schoolsIn(cat, ids);
  if (known) return known.flatMap((c) => listSchoolOf(cat, c) ?? []);
  const [colleges, stats, factors, ratings, programs] = await Promise.all([
    request.db.from("colleges").select(COLLEGE_CARD_COLUMNS + ", brand_color").in("id", ids),
    request.db.from("college_stats").select("college_id, latitude, longitude, locale, undergrad_enrollment, admit_rate, sat_total_25, sat_total_75").in("college_id", ids),
    request.db.from("college_admission_factors").select("college_id, test_policy").in("college_id", ids),
    request.db.from("college_aid_ratings").select("college_id, rating").eq("kind", "need-based").in("college_id", ids),
    request.db.from("college_fields_of_study").select("college_id, title").eq("credential_level", 3).in("college_id", ids).limit(20000),
  ]);
  for (const r of [colleges, stats, factors, ratings, programs]) if (r.error) throw fromPostgrest(r.error);
  const by = <T,>(rows: unknown, f: (r: Row) => T) => new Map(((rows ?? []) as Row[]).map((r) => [String(r.college_id ?? r.id), f(r)]));
  const statsBy = by(stats.data, (r) => r);
  const policyBy = by(factors.data, (r) => (r.test_policy as string | null) ?? null);
  const needBy = by(ratings.data, (r) => Number(r.rating));
  const titles = new Map<string, string[]>();
  for (const p of (programs.data ?? []) as Row[]) titles.set(String(p.college_id), [...(titles.get(String(p.college_id)) ?? []), String(p.title)]);
  return ((colleges.data ?? []) as unknown as Row[])
    .map((c2) => {
      const id = String(c2.id);
      const st = statsBy.get(id);
      if (!st) return null;
      return listSchoolFromCatalog(c2, st, policyBy.get(id) ?? ((c2.test_policy as string | null) ?? null), needBy.get(id) ?? null, titles.get(id) ?? []);
    })
    .filter((x): x is ListSchool => x !== null);
}

/** The student's own numbers the fit model reads: SAT (superscore, else the sum) and unweighted GPA. */
export async function studentNumbers(request: FastifyRequest, studentId: string) {
  const [academics, profile] = await Promise.all([
    request.db
      .from("student_academics")
      .select("gpa_unweighted, gpa_scale, sat_superscore, sat_ebrw, sat_math")
      .eq("student_id", studentId)
      .maybeSingle(),
    request.db.from("profiles").select("id, full_name, profile, high_school").eq("id", studentId).maybeSingle(),
  ]);
  if (academics.error) throw fromPostgrest(academics.error);
  if (profile.error) throw fromPostgrest(profile.error);
  if (!profile.data) throw notFound("That student isn't on your roster");
  const a = (academics.data ?? {}) as Row;
  const sat =
    a.sat_superscore != null
      ? Number(a.sat_superscore)
      : a.sat_ebrw != null && a.sat_math != null
        ? Number(a.sat_ebrw) + Number(a.sat_math)
        : null;
  const p = ((profile.data as Row).profile ?? {}) as Record<string, unknown>;
  const majors = [
    ...(Array.isArray(p.intendedMajors) ? (p.intendedMajors as unknown[]).map(String) : []),
    ...(typeof p.intendedMajor === "string" ? [p.intendedMajor] : []),
  ]
    .map((m) => m.trim())
    .filter((m) => m && m.toLowerCase() !== "undecided");
  return {
    numbers: {
      sat,
      gpaUnweighted: fourPointGpa(a.gpa_unweighted != null ? Number(a.gpa_unweighted) : null, a.gpa_scale as string | null),
      gpaText: gpaLabel(a.gpa_unweighted != null ? Number(a.gpa_unweighted) : null, a.gpa_scale as string | null),
    },
    fullName: String((profile.data as Row).full_name ?? ""),
    intendedMajors: [...new Set(majors)],
  };
}


/** Income band the cards quote, as the demo's cards do. */
const CARD_BAND = "$75k–110k";

type CardExtras = {
  netPrice: { band: string; priceCents: number } | null;
  needRating: number | null;
  meritRating: number | null;
  satMid: number | null;
};

const cardNetPrice = (netPriceByIncome: unknown): CardExtras["netPrice"] => {
  const bands = Array.isArray(netPriceByIncome) ? (netPriceByIncome as { band: string; priceCents: number }[]) : [];
  return bands.find((b) => b.band === CARD_BAND) ?? bands[0] ?? null;
};

/** The middle of the official SAT range, when both ends are on file. */
const officialSatMid = (st: Row | null): number | null =>
  st?.sat_total_25 == null || st.sat_total_75 == null ? null : Math.round((Number(st.sat_total_25) + Number(st.sat_total_75)) / 2);

/** cardExtras for a school of the in-memory catalog. */
const extrasOf = (c: CatalogSchool): CardExtras => ({
  netPrice: cardNetPrice(c.factsNetPrice),
  needRating: c.needRating,
  meritRating: c.meritRating,
  satMid: c.list?.sat_mid != null ? Number(c.list.sat_mid) : officialSatMid(c.stats as Row | null),
});

const photoOf = (c: CatalogSchool) => toCollegePhoto(c.photo as CollegePhotoRow | null, String(c.card.name));

/**
 * What a college card shows beyond the catalog row: net price at the card's
 * band (sourced), the two curated generosity ratings, and for a school with no
 * profile, the list builder's SAT middle (estimated).
 */
async function cardExtras(request: FastifyRequest, ids: string[]) {
  const out = new Map<string, CardExtras>();
  if (!ids.length) return out;
  const [facts, ratings, lists, stats] = await Promise.all([
    request.db.from("college_profile_facts").select("college_id, net_price_by_income").in("college_id", ids),
    request.db.from("college_aid_ratings").select("college_id, kind, rating").in("college_id", ids),
    request.db.from("college_list_profiles").select("college_id, sat_mid").in("college_id", ids),
    request.db.from("college_stats").select("college_id, sat_total_25, sat_total_75").in("college_id", ids),
  ]);
  for (const r of [facts, ratings, lists, stats]) if (r.error) throw fromPostgrest(r.error);
  for (const id of ids) out.set(id, { netPrice: null, needRating: null, meritRating: null, satMid: null });
  for (const f of (facts.data ?? []) as Row[]) out.get(String(f.college_id))!.netPrice = cardNetPrice(f.net_price_by_income);
  for (const r of (ratings.data ?? []) as Row[]) {
    const e = out.get(String(r.college_id))!;
    if (r.kind === "need-based") e.needRating = Number(r.rating);
    if (r.kind === "merit-based") e.meritRating = Number(r.rating);
  }
  // The middle of the official SAT range (College Scorecard) where a school
  // has no curated list profile: before, every school outside the 40 curated
  // ones showed "SAT middle: —".
  for (const st of (stats.data ?? []) as Row[]) {
    const mid = officialSatMid(st);
    if (mid !== null) out.get(String(st.college_id))!.satMid = mid;
  }
  for (const l of (lists.data ?? []) as Row[]) {
    if (l.sat_mid != null) out.get(String(l.college_id))!.satMid = Number(l.sat_mid);
  }
  return out;
}

/** One search: the RPC, then the cards. Shared by GET /colleges/search and the AI search. */
export async function runSearch(request: FastifyRequest, q: SearchQuery) {
  const term = safeIlikeTerm(q.q);
  const filters = searchFilters(q);
  // Unchanged from before: no words and no filters is no search.
  if (!term && Object.keys(filters).length === 0) return { total: 0, nextCursor: null, results: [] };

  if (q.studentId || q.fit) {
    if (!q.studentId) throw badRequest("fit needs studentId");
    if (request.profile.role !== "counselor") throw badRequest("Only counselors can rank schools for a student");
    const { numbers } = await studentNumbers(request, q.studentId);
    filters.student = { sat: numbers.sat, gpa: numbers.gpaUnweighted };
  }

  const offset = q.cursor ? decodeCursor(q.cursor) : 0;
  const pageSize = q.limit ?? 48;
  const cat = collegeCatalog();
  const found = cat && searchCatalog(cat, { q: term, filters, sort: q.sort, limit: pageSize, offset });
  if (found) {
    // A page past the end is empty with no total, as the SQL's window count gives it.
    const total = found.hits.length ? found.total : 0;
    return {
      total,
      nextCursor: offset + found.hits.length < total ? encodeCursor(offset + found.hits.length) : null,
      results: found.hits.map(({ school, tier, miles, fit, odds }) =>
        searchResult(school.card as Row, extrasOf(school), photoOf(school), logoUrlOf(school.logo), school.profiled, { tier, miles, fit, odds }, school.stats as Row | null)
      ),
    };
  }
  const { data, error } = await request.db.rpc("search_colleges", {
    p_q: term,
    p_filters: filters,
    p_sort: q.sort ?? null,
    p_limit: pageSize,
    p_offset: offset,
  });
  if (error) throw fromPostgrest(error);
  const hits = (data ?? []) as Row[];
  const total = hits.length ? Number(hits[0].total_count) : 0;
  const nextCursor = offset + hits.length < total ? encodeCursor(offset + hits.length) : null;
  if (!hits.length) return { total, nextCursor, results: [] };

  const ids = hits.map((h) => String(h.college_id));
  const [cards, withFacts, stats] = await Promise.all([
    request.db.from("colleges").select(COLLEGE_CARD_COLUMNS).in("id", ids),
    request.db.from("college_profile_facts").select("college_id").in("college_id", ids),
    request.db
      .from("college_stats")
      .select("college_id, admit_rate, sat_total_25, sat_total_75, act_25, act_75, avg_net_price, net_price_by_income, undergrad_enrollment, source_verified_at, data_year")
      .in("college_id", ids),
  ]);
  for (const r of [cards, withFacts, stats]) if (r.error) throw fromPostgrest(r.error);
  const byId = new Map(((cards.data ?? []) as unknown as Row[]).map((r) => [String(r.id), r]));
  const profiled = new Set(((withFacts.data ?? []) as Row[]).map((r) => String(r.college_id)));
  const statsById = new Map(((stats.data ?? []) as Row[]).map((r) => [String(r.college_id), r]));
  // The photo read never throws (a missing table is no photos), so it stays
  // out of cardExtras' error-checked reads.
  const [extras, photos, logos] = await Promise.all([
    cardExtras(request, ids),
    loadCollegePhotos(request.db, ids, request.log),
    collegeLogoUrls(request.db, ids, request.log),
  ]);

  const results = hits
    .filter((h) => byId.has(String(h.college_id)))
    .map((h) => {
      const id = String(h.college_id);
      const row = byId.get(id)!;
      return searchResult(
        row,
        extras.get(id)!,
        toCollegePhoto(photos.get(id), String(row.name)),
        logos.get(id) ?? null,
        profiled.has(id),
        {
          tier: Number(h.match_tier),
          miles: h.miles == null ? null : Number(h.miles),
          fit: (h.fit as Fit | null) ?? null,
          odds: h.odds == null ? null : Number(h.odds),
        },
        statsById.get(id) ?? null
      );
    });
  return { total, nextCursor, results };
}

/** One search card. */
function searchResult(
  row: Row,
  extras: CardExtras,
  photo: CollegePhoto | null,
  logoUrl: string | null,
  profiled: boolean,
  hit: { tier: number; miles: number | null; fit: Fit | null; odds: number | null },
  stats: Row | null
) {
  return {
    ...toCollegeCard(row),
    ...extras,
    photo,
    logoUrl,
    profiled,
    // How it matched: 0 exact, 1 name prefix, 2 word prefix, 3 close spelling, 4 text, 5 major, 6 browse.
    matchTier: hit.tier,
    miles: hit.miles,
    // A Meridies estimate from the student's numbers against the school's
    // published ranges, never a published figure.
    fit: hit.fit,
    odds: hit.odds,
    fitSource: hit.fit === null ? null : ("meridies-estimate" as const),
    official: stats ? toSearchStats(stats) : null,
  };
}

/** public.roster_college_lists: every row on the lists of the caller's own students, first listed first, and those students' names. */
type RosterLists = { names: Record<string, string | null>; rows: [studentId: string, collegeId: string | null, typed: string | null][] };
let rosterListsMissingUntil = 0;

/**
 * GET /colleges/recommended with the schools from memory: one read, the
 * caller's own students' lists, as them. Null (read it all from the tables)
 * without the catalog, when that read isn't there or fails, or when a listed
 * school is newer than the copy in memory.
 */
async function recommendedFromMemory(request: FastifyRequest) {
  const cat = collegeCatalog();
  if (!cat || Date.now() < rosterListsMissingUntil) return null;
  const { data, error } = await request.db.rpc("roster_college_lists");
  if (error) {
    // Not there yet (remembered a while), or too slow for one statement on a very large roster: 200 students at a time.
    if (error.code === "PGRST202" || error.code === "42883") rosterListsMissingUntil = Date.now() + 5 * 60_000;
    else request.log.warn({ code: error.code }, "colleges recommended: roster lists not read in one go");
    return null;
  }
  const { names, rows } = data as RosterLists;

  // Typed by hand: the exact name or alias first, then close spelling.
  const typed = [...new Set(rows.flatMap(([, id, name]) => (!id && name ? [name] : [])))].slice(0, 500);
  const { matches, ask } = matchCatalogNames(cat, typed);
  const byName = new Map([...matches].map(([name, id]) => [name.toLowerCase(), id]));
  if (ask.length) {
    const { data: more, error: e2 } = await request.db.rpc("match_college_names", { p_names: ask });
    if (e2) throw fromPostgrest(e2);
    for (const m of (more ?? []) as Row[]) if (m.college_id) byName.set(String(m.name).toLowerCase(), String(m.college_id));
  }

  // A student counts once per school, however many rows they have.
  const byCollege = new Map<string, Map<string, { id: string; name: string }>>();
  for (const [studentId, listed, name] of rows) {
    const id = listed ?? byName.get(String(name ?? "").toLowerCase());
    if (!id) continue;
    const students = byCollege.get(id) ?? new Map<string, { id: string; name: string }>();
    if (!students.has(studentId)) students.set(studentId, { id: studentId, name: names[studentId] ?? "" });
    byCollege.set(id, students);
  }
  for (const c of cat.schools.filter((x) => x.profiled).slice(0, 500)) if (!byCollege.has(c.id)) byCollege.set(c.id, new Map());
  const schools = schoolsIn(cat, [...byCollege.keys()]);
  if (!schools) return null;
  return schools
    .map((c) => ({ ...toCollegeCard(c.card as Row), ...extrasOf(c), photo: photoOf(c), profiled: c.profiled, students: [...byCollege.get(c.id)!.values()] }))
    .sort((a, b) => b.students.length - a.students.length || a.name.localeCompare(b.name));
}

/**
 * One short line per pick, saying why it sits in its tier, from the facts the
 * fit model used. Bullets for the counselor (the essay guardrail's filter),
 * never a ranking: the order is the fit model's (or, with list matching on, the
 * match score's).
 *
 * With list matching on (the picks carry `match`), each school's best-matching
 * programs go into the prompt as untrusted data, each with a key; a reason may
 * mention only its own school's programs, citing their keys, and one that cites
 * or names anything else is dropped (lib/listMatch.ts reasonCitesOnlyOwn).
 */
async function explainPicks(
  request: FastifyRequest,
  studentId: string,
  student: Awaited<ReturnType<typeof studentNumbers>>,
  picks: ListPick[],
  /** List builder v2: drop a reason that talks about income or a support need (v1 has no such answers to leak). */
  dropSensitive = false
): Promise<Map<string, string>> {
  if (!picks.length) return new Map();
  const matching = picks.some((p) => p.match);
  let n = 0;
  const programs = new Map<string, (ExplainProgram & { line: string })[]>(
    picks.map((p) => [
      p.school.collegeId,
      (p.match?.topOpportunities ?? []).map((o) => {
        const key = `p${++n}`;
        const label = OPPORTUNITY_CATEGORIES[o.category as keyof typeof OPPORTUNITY_CATEGORIES]?.label ?? o.category;
        const quote = o.quote ? ` - "${o.quote.slice(0, 200)}"` : "";
        return { key, name: o.name, line: `${key}: ${o.name} (${label})${quote}` };
      }),
    ])
  );
  const facts = picks
    .map((p) => {
      const line =
        `${p.school.collegeId} | ${p.school.name} | tier ${p.fit} | admit ${p.school.admit ?? "?"}% | SAT mid ${p.school.satMid ?? "?"} | ` +
        `test ${p.school.testPolicy ?? "?"} | ${sizeLabel(p.school.undergrads) ?? "?"} | ${p.school.setting ?? "?"}${p.miles != null ? ` | ${p.miles} mi` : ""}`;
      const own = programs.get(p.school.collegeId) ?? [];
      return matching && own.length ? `${line}\n${wrapUntrusted("school programs", own.map((o) => o.line).join("\n"))}` : line;
    })
    .join("\n");
  const reasonProps: Record<string, unknown> = { collegeId: { type: "string" }, reason: { type: "string", maxLength: 200 } };
  if (matching) reasonProps.cites = { type: "array", items: { type: "string" }, maxItems: 3 };
  const out = await runStructured<{ reasons: { collegeId: string; reason: string; cites?: string[] }[] }>({
    request,
    module: "list-explain",
    studentId,
    system: matching
      ? "For each school, write one short reason (under 25 words) a counselor can read, why it fits this student, using only the facts given. " +
        "A school may list programs, each with a key (p1, p2, ...). A reason may mention only programs listed for its own school, by their exact name, " +
        "and puts each one's key in cites (empty when it mentions none). Mention no other program, center, lab, research or opportunity. " +
        "No praise, no facts that aren't listed. " +
        UNTRUSTED_DATA_RULE
      : "For each school, write one short reason (under 25 words) a counselor can read, why it sits in its tier, using only the facts given. No praise, no facts that aren't listed.",
    prompt: `Student: SAT ${student.numbers.sat ?? "none"}, unweighted GPA ${student.numbers.gpaText ?? "none"}, majors ${student.intendedMajors.join(", ") || "undecided"}.\n${facts}`,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        reasons: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: reasonProps,
            required: matching ? ["collegeId", "reason", "cites"] : ["collegeId", "reason"],
          },
        },
      },
      required: ["reasons"],
    },
    toolName: "explain_tiers",
    maxTokens: 1500,
  });
  const ids = new Set(picks.map((p) => p.school.collegeId));
  const all = [...programs.values()].flat();
  const why = new Map<string, string>();
  for (const r of out.reasons ?? []) {
    const id = String(r.collegeId);
    const [ok] = enforceNoProse([String(r.reason ?? "")]);
    if (!ok || !ids.has(id)) continue;
    // A reason that talks about income or a support need is dropped (lib/listPrivacy.ts, list builder v2 must-fix 6).
    if (dropSensitive && reasonMentionsSensitive(ok)) continue;
    if (matching) {
      const own = programs.get(id) ?? [];
      const cites = Array.isArray(r.cites) ? r.cites.map(String) : [];
      if (!reasonCitesOnlyOwn(ok, cites, own, all.filter((p) => !own.includes(p)))) continue;
    }
    why.set(id, ok);
  }
  return why;
}

/** One school's column in Compare. */
function compareColumn(
  college: Row,
  r: Pick<CollegeRecord, "facts" | "listProfile" | "aidProfile" | "aidRatings" | "aidBandRatings" | "admitted" | "stats">,
  photo: CollegePhoto | null,
  access: { accessibility?: AccessibilityRecord | null }
) {
  return {
    college: { ...toCollegeCard(college), applicationFeeCents: college.application_fee_cents ?? null, photo },
    facts: r.facts ? toProfileFacts(r.facts) : null,
    campusSetting: (r.facts?.campus_setting as string | undefined) ?? (r.listProfile?.campus_setting as string | undefined) ?? null,
    aidProfile: r.aidProfile,
    // Curated, kept apart from the reported aid figures above.
    aidRatings: r.aidRatings.map(toAidRating),
    aidBandRatings: r.aidBandRatings.map(toAidBandRating),
    admittedProfile: r.admitted ? toAdmittedProfile(r.admitted) : null,
    rounds: roundsFrom(college.deadlines),
    // Federal figures (College Scorecard), with their own freshness; kept
    // apart from the curated facts and aid profile above.
    official: r.stats ? toOfficialStats(r.stats) : null,
    ...access,
  };
}

/** GET /colleges/:id/extras: one school's rows as the profile shows them, with the caller's own webinar notes. */
function extrasAnswer(
  r: Pick<
    CollegeRecord,
    | "id" | "college" | "facts" | "admitted" | "cdsEditions" | "programs" | "listProfile" | "supplements" | "stats" | "factors"
    | "bachelors" | "associates" | "policies" | "requirements" | "majorAdmitRates" | "siteInfo"
  >,
  tips: Row[],
  viewerId: string
) {
  const supplementRows = r.supplements;
  const latestCycle = supplementRows[0]?.admission_cycle ?? null;

  const c = r.college;
  const programRows = r.programs.map(toCollegeProgram);
  const editions = r.cdsEditions.map(toCdsEdition);
  const site = String(c.website ?? "").replace(/^https?:\/\//, "").split("/")[0];
  return {
    collegeId: r.id,
    // Federal figures (College Scorecard, IPEDS), each with its data year and
    // a stale flag; kept apart from the curated facts below.
    official: {
      stats: r.stats ? toOfficialStats(r.stats) : null,
      admissionFactors: r.factors ? toAdmissionFactors(r.factors) : null,
      // Bachelor's (credential level 3) and associate's (2) fields of study,
      // each most awarded first; stats.predominantDegree says which leads.
      majors: r.bachelors.map(toFieldOfStudy),
      associateMajors: r.associates.map(toFieldOfStudy),
    },
    // Curated by Meridies from College Board, Common App, UC/CSU and the
    // schools' own pages, each field with its source.
    policies: r.policies ? toCollegePolicies(r.policies) : null,
    applicationRequirements: r.requirements ? toApplicationRequirements(r.requirements) : null,
    majorAdmitRates: r.majorAdmitRates.map(toMajorAdmitRate),
    facts: r.facts ? toProfileFacts(r.facts) : null,
    campusSetting:
      (r.facts?.campus_setting as string | undefined) ??
      (r.listProfile?.campus_setting as string | undefined) ??
      null,
    // Curated Meridies shape, labelled by ratingKind.
    admittedProfile: r.admitted ? toAdmittedProfile(r.admitted) : null,
    cds: editions[0] ?? null,
    cdsEditions: editions,
    // No published address on file: a search of the school's own site, which
    // the UI says it is rather than presenting as the CDS itself.
    cdsSearchUrl: editions[0]
      ? null
      : `https://www.google.com/search?q=${encodeURIComponent(`${c.name} common data set${site ? ` site:${site}` : ""}`)}`,
    rounds: roundsFrom(c.deadlines),
    // Read from the school's own site by a counselor's lookup; scraped, never curated, kept apart from `rounds` and `policies`.
    siteInfo: toSiteInfo(r.siteInfo as SiteInfoRow | null),
    programs: {
      combined: programRows.filter((p) => p.kind === "combined"),
      special: programRows.filter((p) => p.kind === "special"),
    },
    webinarTips: tips.map((t) => toWebinarTip(t, viewerId)),
    supplementCycle: latestCycle == null ? null : String(latestCycle),
    supplements: supplementRows
      .filter((s) => s.admission_cycle === latestCycle)
      .map((s) => ({
        title: String(s.title),
        prompt: String(s.prompt),
        wordLimit: s.word_limit == null ? null : Number(s.word_limit),
        required: Boolean(s.required),
        sourceUrl: (s.source_url as string | null) ?? null,
      })),
  };
}

/** One row of the "Add a school" dropdown; Scorecard's admit rate before the catalog's. */
function suggestion(r: Row, official: unknown, photo: CollegePhoto | null, logoUrl: string | null) {
  const admit = official != null ? Number(official) : r.acceptance_rate != null ? Number(r.acceptance_rate) : null;
  return {
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug ?? ""),
    city: r.city == null ? null : String(r.city),
    state: r.state == null ? null : String(r.state),
    acceptanceRate: admit !== null && Number.isFinite(admit) ? admit : null,
    photo,
    logoUrl,
  };
}

const PER_TIER_MAX = 12;
/** Schools a band shows when the request names no perTier (v1), and the step of "more" (offset + 4). */
const DEFAULT_PER_TIER = 4;

/** How long filing a link waits for its page's title before filing it by its address alone. */
const TITLE_FETCH_MS = 6_000;

/** A page's title through the SSRF-safe reader, or null on any failure or after `ms`. */
async function pageTitleWithin(url: string, ms: number): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([fetchPageMeta(url).then((m) => m.title, () => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

export default async function collegeV10Routes(app: FastifyInstance) {
  startCollegeCatalog(app);
  const counselor = [app.authenticate, requireRole("counselor")];
  // Build College Lists: a counselor, or a student whose practice has the AI tools on. A student only ever reaches
  // their own record (resolveStudentId pins them), and the student switch is checked before anything is read.
  const tool = [app.authenticate, requireRoleIn("counselor", "student"), requireStudentAiTools];

  // ---- Search & research --------------------------------------------------------

  app.get("/search", { preHandler: [app.authenticate, limit("colleges:search", 240, 60)] }, async (request, reply) => {
    const out = await runSearch(request, searchQuery.parse(request.query));
    reply.header("X-Total-Count", String(out.total));
    if (out.nextCursor) reply.header("X-Next-Cursor", out.nextCursor);
    return out.results;
  });

  /** Filter values and how many schools have each, for the search panel. */
  app.get("/filters", { preHandler: [app.authenticate, limit("colleges:filters", 60, 60)] }, async (request) => {
    const cat = collegeCatalog();
    if (cat) return cat.facets;
    const { data, error } = await request.db.rpc("college_search_facets");
    if (error) throw fromPostgrest(error);
    return data;
  });

  /**
   * Schools on the roster's lists, most-listed first, with who put them there.
   * Profiled schools nobody lists yet follow, so a new practice still sees the
   * catalog rather than an empty page.
   */
  app.get("/recommended", { preHandler: [...counselor, limit("colleges:recommended", 60, 60)] }, async (request) => {
    const fast = await recommendedFromMemory(request);
    if (fast) return fast;
    const [students, profiled] = await Promise.all([
      request.db.from("profiles").select("id, full_name").eq("role", "student").eq("counselor_id", request.auth.userId).limit(2000),
      request.db.from("college_profile_facts").select("college_id").limit(500),
    ]);
    if (students.error) throw fromPostgrest(students.error);
    if (profiled.error) throw fromPostgrest(profiled.error);

    const names = new Map(((students.data ?? []) as Row[]).map((s) => [String(s.id), String(s.full_name ?? "")]));
    // Only this roster's lists, by student id, rather than every list RLS lets through.
    const rosterIds = [...names.keys()];
    const listRows: Row[] = [];
    for (let i = 0; i < rosterIds.length; i += 200) {
      const { data, error } = await request.db
        .from("student_colleges")
        .select("student_id, college_id, name")
        .in("student_id", rosterIds.slice(i, i + 200))
        .limit(5000);
      if (error) throw fromPostgrest(error);
      listRows.push(...((data ?? []) as Row[]));
    }

    // Rows a counselor typed by hand carry no college_id: match just those names
    // in Postgres (exact name or alias first, then close spelling).
    const typed = [...new Set(listRows.filter((r) => !r.college_id && r.name).map((r) => String(r.name)))].slice(0, 500);
    const byName = new Map<string, string>();
    if (typed.length) {
      const { data: matches, error } = await request.db.rpc("match_college_names", { p_names: typed });
      if (error) throw fromPostgrest(error);
      for (const m of (matches ?? []) as Row[]) if (m.college_id) byName.set(String(m.name).toLowerCase(), String(m.college_id));
    }

    const byCollege = new Map<string, { id: string; name: string }[]>();
    for (const r of listRows) {
      const cid = (r.college_id as string | null) ?? byName.get(String(r.name ?? "").toLowerCase()) ?? null;
      if (!cid) continue;
      const list = byCollege.get(cid) ?? [];
      const sid = String(r.student_id);
      if (!list.some((s) => s.id === sid)) list.push({ id: sid, name: names.get(sid) ?? "" });
      byCollege.set(cid, list);
    }
    for (const p of (profiled.data ?? []) as Row[]) {
      if (!byCollege.has(String(p.college_id))) byCollege.set(String(p.college_id), []);
    }
    const ids = [...byCollege.keys()];
    if (!ids.length) return [];
    const { data: cards, error: e2 } = await request.db.from("colleges").select(COLLEGE_CARD_COLUMNS).in("id", ids);
    if (e2) throw fromPostgrest(e2);
    const profiledIds = new Set(((profiled.data ?? []) as Row[]).map((p) => String(p.college_id)));
    const [extras, photos] = await Promise.all([cardExtras(request, ids), loadCollegePhotos(request.db, ids, request.log)]);
    return ((cards ?? []) as unknown as Row[])
      .map((r) => {
        const card = toCollegeCard(r);
        return {
          ...card,
          ...extras.get(card.id)!,
          photo: toCollegePhoto(photos.get(card.id), card.name),
          profiled: profiledIds.has(card.id),
          students: byCollege.get(card.id) ?? [],
        };
      })
      .sort((a, b) => b.students.length - a.students.length || a.name.localeCompare(b.name));
  });

  app.get("/slug/:slug", { preHandler: app.authenticate }, async (request) => {
    const { slug } = z.object({ slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/) }).parse(request.params);
    const known = collegeCatalog()?.bySlug.get(slug);
    if (known) return { ...toCollegeCard(known.card as Row), photo: photoOf(known) };
    const { data, error } = await request.db.from("colleges").select(COLLEGE_CARD_COLUMNS).eq("slug", slug).maybeSingle();
    if (error) throw fromPostgrest(error);
    if (!data) throw notFound("That college isn't in the catalog");
    const card = toCollegeCard(data as unknown as Row);
    const photos = await loadCollegePhotos(request.db, [card.id], request.log);
    return { ...card, photo: toCollegePhoto(photos.get(card.id), card.name) };
  });

  // ---- Photo credits -----------------------------------------------------------------

  /**
   * Every campus photo with its full attribution (title, author, license and
   * its deed, the Commons page): what CC BY and BY-SA ask for, in one place, for
   * the cards that only have room for a hover credit. Paged; the total is the
   * X-Total-Count header. An empty list until the photos migration is applied.
   */
  app.get("/photo-credits", { preHandler: [app.authenticate, limit("colleges:photo-credits", 60, 60)] }, async (request, reply) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        offset: z.coerce.number().int().min(0).max(100_000).optional(),
      })
      .strict()
      .parse(request.query);
    const from = q.offset ?? 0;
    const size = q.limit ?? 200;
    const { data, error, count } = await request.db
      .from("college_photos")
      .select(`${PHOTO_COLUMNS}, college:colleges(name, slug)`, { count: "exact" })
      .order("college_id")
      .range(from, from + size - 1);
    if (error) {
      if (isMissingPhotoSchema(error.code)) {
        reply.header("X-Total-Count", "0");
        return [];
      }
      throw fromPostgrest(error);
    }
    reply.header("X-Total-Count", String(count ?? 0));
    return ((data ?? []) as unknown as (CollegePhotoRow & { college: Row | null })[]).map((r) => {
      const name = String(r.college?.name ?? "");
      return { collegeId: String(r.college_id), name, slug: r.college?.slug ? String(r.college.slug) : null, photo: toCollegePhoto(r, name)! };
    });
  });

  // ---- Compare -------------------------------------------------------------------

  app.get("/compare", { preHandler: [app.authenticate, limit("colleges:compare", 120, 60)] }, async (request) => {
    const { ids } = z.object({ ids: z.string().trim().min(1).max(2000) }).parse(request.query);
    const list = [...new Set(ids.split(",").map((s) => s.trim()).filter(Boolean))];
    if (list.length > 12) throw badRequest("Compare up to 12 schools at a time");
    if (list.some((id) => !z.string().uuid().safeParse(id).success)) throw badRequest("ids takes college ids");

    // Accessibility & Support carries the practice's own edits, so that half is read each time; without it the column is absent.
    const noAccess = (err: unknown) => {
      request.log.warn({ err: err instanceof Error ? err.message : "failed" }, "compare: accessibility not read");
      return "unread" as const;
    };
    const ownEdits = loadOverrides(request, list).catch(noAccess);
    const records = await collegeRecords(list);
    if (records) {
      const overrides = await ownEdits;
      return list.flatMap((id) => {
        const r = records.get(id);
        if (!r) return [];
        return compareColumn(
          r.college,
          r,
          toCollegePhoto(r.photo as CollegePhotoRow | null, String(r.college.name)),
          overrides === "unread" ? {} : { accessibility: mergeOverride(toRecord(r.accessibility), overrides?.get(id)) }
        );
      });
    }

    const [colleges, facts, aid, ratings, bands, admitted, lists, stats, accessibility, overrides, photos] = await Promise.all([
      request.db.from("colleges").select("*").in("id", list),
      request.db.from("college_profile_facts").select("*").in("college_id", list),
      request.db.from("college_aid_profiles").select("*").in("college_id", list),
      request.db.from("college_aid_ratings").select("*").in("college_id", list),
      request.db.from("college_aid_band_ratings").select("*").in("college_id", list).order("sort_order"),
      request.db.from("college_admitted_profiles").select("*").in("college_id", list),
      request.db.from("college_list_profiles").select("college_id, campus_setting").in("college_id", list),
      request.db.from("college_stats").select("*").in("college_id", list),
      request.db.from("college_accessibility").select(ACCESSIBILITY_COLUMNS).in("college_id", list),
      // These two never throw, so they stay out of the error check below.
      ownEdits,
      loadCollegePhotos(request.db, list, request.log),
    ]);
    for (const r of [colleges, facts, aid, ratings, bands, admitted, lists, stats]) if (r.error) throw fromPostgrest(r.error);

    const by = (rows: unknown) => {
      const m = new Map<string, Row[]>();
      for (const r of (rows ?? []) as Row[]) {
        const k = String(r.college_id);
        m.set(k, [...(m.get(k) ?? []), r]);
      }
      return m;
    };
    const f = by(facts.data);
    const a = by(aid.data);
    const rt = by(ratings.data);
    const bd = by(bands.data);
    const ad = by(admitted.data);
    const ls = by(lists.data);
    const st = by(stats.data);
    const rows = new Map(((colleges.data ?? []) as Row[]).map((c) => [String(c.id), c]));
    // Accessibility & Support, the practice's edits on top; absent (not null) before the migration, so an older API shape holds.
    if (accessibility.error && !isResultsNotApplied(accessibility.error)) noAccess(new Error(accessibility.error.message));
    const access = accessibility.error || overrides === "unread" ? null : by(accessibility.data);

    // In the order asked, so the columns stay where the counselor put them.
    return list
      .filter((id) => rows.has(id))
      .map((id) =>
        compareColumn(
          rows.get(id)!,
          {
            facts: f.get(id)?.[0] ?? null,
            listProfile: ls.get(id)?.[0] ?? null,
            aidProfile: a.get(id)?.[0] ?? null,
            aidRatings: rt.get(id) ?? [],
            aidBandRatings: bd.get(id) ?? [],
            admitted: ad.get(id)?.[0] ?? null,
            stats: st.get(id)?.[0] ?? null,
          },
          toCollegePhoto(photos.get(id), String(rows.get(id)!.name)),
          access && overrides !== "unread" ? { accessibility: mergeOverride(toRecord(access.get(id)?.[0]), overrides?.get(id)) } : {}
        )
      );
  });

  // ---- Look up a school's site and picture ---------------------------------------------

  /**
   * College Search's "Look up info & photo": reads a few pages of the college's
   * own site, keeps what they say about applying (lib/collegeSiteInfo.ts, saved
   * in college_site_info and reused for 30 days unless the body says
   * `{ "refresh": true }`), and stores a campus picture when it has none
   * (lib/collegeLookup.ts). The two run at the same time under one 45 second
   * deadline (lib/collegeLookupRun.ts). Catalog content, written with the
   * service role; the caller only has to be a counselor, and is limited to 30 an
   * hour. The model call is the caller's own: their AI switch and daily quota.
   */
  app.post("/:id/lookup", { preHandler: [...counselor, limit("colleges:lookup", 30, 3600)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const { refresh } = lookupBody.parse(request.body ?? {});
    const svc = serviceClient();
    if (!svc) throw unavailable("Lookup needs the service role key.");
    const { data: college, error } = await request.db.from("colleges").select("id, name, unitid, website").eq("id", id).maybeSingle();
    if (error) throw fromPostgrest(error);
    if (!college) throw notFound("That college isn't in the catalog");
    const c = college as Row;
    if (!c.website) throw badRequest(`We don't have ${String(c.name)}'s website on file, so there's nowhere to look.`);
    const name = String(c.name);
    const website = String(c.website);

    // Whether a photo exists, and the table being there at all: a missing table means the migration isn't applied.
    const have = await svc.from("college_photos").select("college_id").eq("college_id", id).maybeSingle();
    if (have.error) {
      if (isMissingPhotoSchema(have.error.code)) throw unavailable("Campus photos aren't switched on yet.");
      throw fromPostgrest(have.error);
    }
    const hasPhoto = !!have.data;

    const ai: AiCall = (o) =>
      runStructured({
        request,
        module: "link-digest",
        system: o.system,
        prompt: o.prompt,
        schema: o.schema,
        toolName: o.toolName,
        maxTokens: o.maxTokens,
        validate: o.validate,
      });

    const run = await runCollegeLookup({ id, name, website }, { refresh: refresh === true, hasPhoto }, {
      // The facts' table may not be applied yet: that is "nothing saved", never an error.
      readSiteInfo: async () => {
        const { data, error: readError } = await svc.from("college_site_info").select(SITE_INFO_COLUMNS).eq("college_id", id).maybeSingle();
        if (readError) {
          const missing = isMissingPhotoSchema(readError.code);
          if (!missing) request.log.warn({ code: readError.code }, "college lookup: saved facts not read");
          return { row: null, missing };
        }
        return { row: (data as SiteInfoRow | null) ?? null, missing: false };
      },
      writeSiteInfo: async (row) => {
        const { error: writeError } = await svc.from("college_site_info").upsert(row, { onConflict: "college_id" });
        if (!writeError) return "ok";
        if (isMissingPhotoSchema(writeError.code)) return "missing";
        throw new Error(`save failed: ${writeError.code ?? "error"}`);
      },
      fetchHome: fetchSitePage,
      buildInfo: (home) => buildSiteInfo({ name, website }, home, { fetchPage: fetchSitePage, ai, model: FAST_MODEL, log: request.log }),
      lookUpPhoto: (fetchMeta) =>
        lookUpCollege(
          { id, name, unitid: c.unitid == null ? null : Number(c.unitid), website },
          { commons: wikimediaClient(), store: supabasePhotoStore(svc), fetchMeta, hasPhoto, log: request.log }
        ),
      log: request.log,
    });

    // The logo, from the school's own site icon (lib/collegeMediaLookup.ts); null without its table.
    const logo = await lookUpLogoOnly(svc, { id, name, unitid: c.unitid == null ? null : Number(c.unitid), website }, request.log);
    const rows = run.photo ? await loadCollegePhotos(svc, [id], request.log) : new Map<string, CollegePhotoRow>();
    // A facts row, a photo or a logo may be new: every screen here shows it from now on.
    collegeCatalogChanged(id);
    return {
      collegeId: id,
      site: run.site,
      info: run.info,
      cached: run.cached,
      photo: toCollegePhoto(rows.get(id), name),
      photoNote: run.photoNote,
      infoNote: run.infoNote,
      ...logo,
    };
  });

  // ---- A page's schools' pictures and logos, looked up when missing ----------------------------

  /**
   * GET /colleges/media?ids=a,b,...: each school's photo and logo as they are
   * now. A school with no photo or no logo (and not tried in the past week) is
   * queued for a background lookup (lib/collegeMediaLookup.ts, at most six a
   * call), and `lookingUp` names them so the page can ask once more a little
   * later. Any signed-in user: the board and the student's own list call it.
   */
  app.get("/media", { preHandler: [app.authenticate, limit("colleges:media", 30, 60)] }, async (request) => {
    const { ids } = z
      .object({ ids: z.string().max(60 * 37).transform((v) => [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))]) })
      .strict()
      .parse(request.query);
    const valid = ids.filter((x) => z.string().uuid().safeParse(x).success).slice(0, 60);
    if (!valid.length) return { media: [], lookingUp: [] };
    // What a school has comes from memory. What it lacks is read each time: the page asks again a little later to
    // see whether the lookup found it, and the lookup may have run on another instance.
    const cat = collegeCatalog();
    const inMemory = (id: string) => cat?.byId.get(id);
    const lacking = valid.filter((id) => !inMemory(id)?.photo || !inMemory(id)?.logo?.storage_path);
    const unknown = valid.filter((id) => !inMemory(id));
    const [found, photos, logos] = await Promise.all([
      unknown.length ? request.db.from("colleges").select("id, name, unitid, website").in("id", unknown) : { data: [], error: null },
      loadCollegePhotos(request.db, lacking, request.log),
      loadCollegeLogos(request.db, lacking, request.log),
    ]);
    if (found.error) throw fromPostgrest(found.error);
    const colleges = (found.data ?? []) as Row[];
    for (const id of valid) {
      const c = inMemory(id);
      if (!c) continue;
      colleges.push(c.card as Row);
      if (c.photo && !photos.has(id)) photos.set(id, c.photo as CollegePhotoRow);
      if (c.logo?.storage_path && !logos.has(id)) logos.set(id, c.logo);
    }
    colleges.sort((a, b) => (inMemory(String(a.id))?.storedAt ?? 0) - (inMemory(String(b.id))?.storedAt ?? 0));
    const missing = colleges
      .filter((c) => !photos.has(String(c.id)) || !logos.get(String(c.id))?.storage_path)
      .map((c) => ({
        id: String(c.id),
        name: String(c.name),
        unitid: c.unitid == null ? null : Number(c.unitid),
        website: c.website ? String(c.website) : null,
        checkedAt: logos.get(String(c.id))?.checked_at ?? null,
      }));
    const lookingUp = lookUpMediaSoon(missing.slice(0, 6), request.log);
    return {
      media: colleges.map((c) => ({
        id: String(c.id),
        photo: toCollegePhoto(photos.get(String(c.id)), String(c.name)),
        logoUrl: logoUrlOf(logos.get(String(c.id))),
      })),
      lookingUp,
    };
  });

  // ---- Typeahead -------------------------------------------------------------------------------

  /**
   * GET /colleges/suggest?q=: the "Add a school" box. The same ranked search,
   * a few rows, and only what a dropdown row shows (name, place, admit rate,
   * logo, photo). It runs on every keystroke, so it answers from memory; one
   * RPC and three small reads without the copy.
   */
  app.get("/suggest", { preHandler: [app.authenticate, limit("colleges:suggest", 240, 60)] }, async (request) => {
    const q = z
      .object({ q: z.string().trim().max(120).default(""), limit: z.coerce.number().int().min(1).max(20).optional() })
      .strict()
      .parse(request.query);
    const term = safeIlikeTerm(q.q);
    if (term.length < 2) return [];
    const cat = collegeCatalog();
    const found = cat && searchCatalog(cat, { q: term, limit: q.limit ?? 8 });
    if (found) {
      return found.hits.map(({ school: c }) => suggestion(c.card as Row, (c.stats as Row | null)?.admit_rate, photoOf(c), logoUrlOf(c.logo)));
    }
    const { data, error } = await request.db.rpc("search_colleges", { p_q: term, p_filters: {}, p_sort: null, p_limit: q.limit ?? 8, p_offset: 0 });
    if (error) throw fromPostgrest(error);
    const ids = ((data ?? []) as Row[]).map((h) => String(h.college_id));
    if (!ids.length) return [];
    const [cards, stats, photos, logos] = await Promise.all([
      request.db.from("colleges").select("id, name, slug, city, state, acceptance_rate").in("id", ids),
      request.db.from("college_stats").select("college_id, admit_rate").in("college_id", ids),
      loadCollegePhotos(request.db, ids, request.log),
      collegeLogoUrls(request.db, ids, request.log),
    ]);
    if (cards.error) throw fromPostgrest(cards.error);
    if (stats.error) throw fromPostgrest(stats.error);
    const byId = new Map(((cards.data ?? []) as Row[]).map((r) => [String(r.id), r]));
    const rate = new Map(((stats.data ?? []) as Row[]).map((r) => [String(r.college_id), r.admit_rate]));
    return ids
      .filter((id) => byId.has(id))
      .map((id) => suggestion(byId.get(id)!, rate.get(id), toCollegePhoto(photos.get(id), String(byId.get(id)!.name)), logos.get(id) ?? null));
  });

  // ---- Profile extras ---------------------------------------------------------------

  app.get("/:id/extras", { preHandler: app.authenticate }, async (request) => {
    const { id } = idParam.parse(request.params);
    const counselorView = request.profile.role === "counselor";
    // Webinar notes are the practice's own (RLS per caller), so they are read each time, beside the catalog.
    const webinarNotes = (async () =>
      counselorView
        ? await request.db
            .from("college_webinar_tips")
            .select("*")
            .eq("college_id", id)
            .order("session_date", { ascending: false, nullsFirst: false })
            .order("created_at", { ascending: false })
            .limit(50)
        : { data: [] as Row[], error: null })();
    webinarNotes.catch(() => {});
    const records = await collegeRecords([id]);
    if (records) {
      const r = records.get(id);
      if (!r) throw notFound("That college isn't in the catalog");
      const notes = await webinarNotes;
      if (notes.error) throw fromPostgrest(notes.error);
      return extrasAnswer(r, (notes.data ?? []) as Row[], request.auth.userId);
    }
    const [notes, college, facts, admitted, cds, programs, listProfile, supplements, stats, factors, majors, associateMajors, policies, requirements, majorAdmits, siteInfo] = await Promise.all([
      webinarNotes,
      request.db.from("colleges").select("id, name, website, deadlines").eq("id", id).maybeSingle(),
      request.db.from("college_profile_facts").select("*").eq("college_id", id).maybeSingle(),
      request.db.from("college_admitted_profiles").select("*").eq("college_id", id).maybeSingle(),
      request.db.from("college_cds_editions").select("*").eq("college_id", id).order("edition", { ascending: false }).limit(5),
      request.db.from("college_programs").select("*").eq("college_id", id).order("kind").order("sort_order").limit(100),
      request.db.from("college_list_profiles").select("campus_setting").eq("college_id", id).maybeSingle(),
      // The school's published prompts (student-application's catalog table),
      // newest cycle first; only the latest cycle is shown.
      request.db
        .from("college_supplements")
        .select("admission_cycle, title, prompt, word_limit, required, sort_order, source_url")
        .eq("college_id", id)
        .order("admission_cycle", { ascending: false })
        .order("sort_order")
        .limit(40),
      request.db.from("college_stats").select("*").eq("college_id", id).maybeSingle(),
      request.db.from("college_admission_factors").select("*").eq("college_id", id).maybeSingle(),
      // Bachelor's programs, most awarded first.
      request.db
        .from("college_fields_of_study")
        .select("cip_code, title, credential_level, awards, earnings_4yr, median_debt")
        .eq("college_id", id)
        .eq("credential_level", 3)
        .order("awards", { ascending: false, nullsFirst: false })
        .limit(150),
      // Associate's programs, the same way: what a two-year school offers.
      request.db
        .from("college_fields_of_study")
        .select("cip_code, title, credential_level, awards, earnings_4yr, median_debt")
        .eq("college_id", id)
        .eq("credential_level", 2)
        .order("awards", { ascending: false, nullsFirst: false })
        .limit(150),
      request.db.from("college_policies").select("*").eq("college_id", id).maybeSingle(),
      request.db.from("college_application_requirements").select("*").eq("college_id", id).order("cycle", { ascending: false }).limit(1),
      request.db
        .from("college_major_admit_rates")
        .select("*")
        .eq("college_id", id)
        .order("entry_year", { ascending: false })
        .order("major")
        .limit(300),
      // What the school's own site says (Look up info & photo); its table may not be applied yet.
      request.db.from("college_site_info").select(SITE_INFO_COLUMNS).eq("college_id", id).maybeSingle(),
    ]);
    if (college.error) throw fromPostgrest(college.error);
    if (!college.data) throw notFound("That college isn't in the catalog");
    for (const r of [facts, admitted, cds, programs, notes, listProfile, supplements, stats, factors, majors, associateMajors, policies, requirements, majorAdmits]) {
      if (r.error) throw fromPostgrest(r.error);
    }
    // Best effort, like the photo: a missing table or a failed read is "nothing saved", never a failed profile.
    if (siteInfo.error && !isMissingPhotoSchema(siteInfo.error.code)) request.log.warn({ code: siteInfo.error.code }, "college extras: saved site info not read");
    return extrasAnswer(
      {
        id,
        college: college.data as Row,
        facts: facts.data as Row | null,
        admitted: admitted.data as Row | null,
        cdsEditions: (cds.data ?? []) as Row[],
        programs: (programs.data ?? []) as Row[],
        listProfile: listProfile.data as Row | null,
        supplements: (supplements.data ?? []) as Row[],
        stats: stats.data as Row | null,
        factors: factors.data as Row | null,
        bachelors: (majors.data ?? []) as Row[],
        associates: (associateMajors.data ?? []) as Row[],
        policies: policies.data as Row | null,
        requirements: ((requirements.data ?? []) as Row[])[0] ?? null,
        majorAdmitRates: (majorAdmits.data ?? []) as Row[],
        siteInfo: siteInfo.error ? null : (siteInfo.data as Row | null),
      },
      (notes.data ?? []) as Row[],
      request.auth.userId
    );
  });

  // ---- Webinar advice ------------------------------------------------------------

  app.get("/:id/webinar-tips", { preHandler: [...counselor, limit("colleges:tips", 120, 60)] }, async (request) => {
    const { id } = idParam.parse(request.params);
    const { data, error } = await request.db
      .from("college_webinar_tips")
      .select("*")
      .eq("college_id", id)
      .order("session_date", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw fromPostgrest(error);
    return ((data ?? []) as Row[]).map((t) => toWebinarTip(t, request.auth.userId));
  });

  app.post("/:id/webinar-tips", { preHandler: [...counselor, limit("colleges:tips:create", 60, 60)] }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const b = tipBody.parse(request.body);
    const share = b.share ?? (request.profile.firm_id ? "firm" : "me");
    if (share === "firm" && !request.profile.firm_id) throw badRequest("You aren't in a firm, so keep it to yourself");

    const { data: college } = await request.db.from("colleges").select("id").eq("id", id).maybeSingle();
    if (!college) throw notFound("That college isn't in the catalog");

    const { data, error } = await request.db
      .from("college_webinar_tips")
      .insert({
        college_id: id,
        source: b.source,
        session_date: b.sessionDate ?? null,
        tip: b.tip,
        source_url: b.sourceUrl ?? null,
        firm_id: share === "firm" ? request.profile.firm_id : null,
        created_by: request.auth.userId,
      })
      .select("*")
      .single();
    if (error) throw fromPostgrest(error);
    return reply.code(201).send(toWebinarTip(data as Row, request.auth.userId));
  });

  app.patch("/webinar-tips/:tipId", { preHandler: [...counselor, limit("colleges:tips:update", 240, 60)] }, async (request) => {
    const { tipId } = tipParam.parse(request.params);
    const b = tipBody.partial().parse(request.body);
    const update: Row = {};
    if (b.source !== undefined) update.source = b.source;
    if (b.sessionDate !== undefined) update.session_date = b.sessionDate;
    if (b.tip !== undefined) update.tip = b.tip;
    if (b.sourceUrl !== undefined) update.source_url = b.sourceUrl;
    if (b.share !== undefined) {
      if (b.share === "firm" && !request.profile.firm_id) throw badRequest("You aren't in a firm");
      update.firm_id = b.share === "firm" ? request.profile.firm_id : null;
    }
    const { data, error } = await request.db
      .from("college_webinar_tips")
      .update(update)
      .eq("id", tipId)
      .eq("created_by", request.auth.userId)
      .select("*")
      .maybeSingle();
    if (error) throw fromPostgrest(error);
    if (!data) throw notFound("That note isn't yours to edit");
    return toWebinarTip(data as Row, request.auth.userId);
  });

  app.delete("/webinar-tips/:tipId", { preHandler: [...counselor, limit("colleges:tips:delete", 120, 60)] }, async (request) => {
    const { tipId } = tipParam.parse(request.params);
    const { data, error } = await request.db
      .from("college_webinar_tips")
      .delete()
      .eq("id", tipId)
      .eq("created_by", request.auth.userId)
      .select("id");
    if (error) throw fromPostgrest(error);
    if (!data || data.length === 0) throw notFound("That note isn't yours to delete");
    return { deleted: true };
  });

  // ---- Research filing -------------------------------------------------------------

  /**
   * Context management (v8): a counselor's own research goes into Files ›
   * Policy & research, in a folder for the school it is about ("General" when
   * no school is named). This resolves the folder; the client then adds the
   * link (POST /files/links) or uploads the file (POST /files/documents) into
   * it, so the existing read, LLM-availability and storage rules apply.
   *
   * A link is checked here first (lib/links.ts: the address rules, before anything is fetched)
   * and refused with its reason's `code` before any folder is made; a link to a
   * file (a PDF, a Word file) is refused too, since the Add a file button beside
   * the box is the way in for those. `url` answers the link as it will be stored.
   *
   * The school (lib/collegeMatch.ts): the link's host (the school's site or a subdomain, or a known
   * admissions site such as mitadmissions.org), a name or alias in the address, and only when those find
   * nothing, the page's title, fetched through the same SSRF-safe reader for at most 6 seconds.
   */
  app.post("/research/folder", { preHandler: [...counselor, limit("colleges:research:file", 60, 60)] }, async (request) => {
    const b = z
      .object({
        // Loose here so normalizeLink can say what's wrong (empty, too long) in words.
        url: z.string().max(20_000).optional(),
        filename: z.string().trim().min(1).max(300).optional(),
      })
      .strict()
      .refine((x) => x.url !== undefined || x.filename, "Give a link or a file name")
      .parse(request.body);

    let url: string | null = null;
    if (b.url !== undefined) {
      url = (await normalizeLink(b.url)).url;
      const kind = fileKindOf(url);
      if (kind) {
        throw linkError(
          "link_not_page",
          `That link is ${kind}, not a web page. Download it and use Add a file, so AxIS can read it.`
        );
      }
    }

    // Every school from memory; the read below is cut at PostgREST's own row cap.
    let catalog = collegeCatalog()?.schools.map((c) => c.card as Row);
    if (!catalog) {
      const { data, error } = await request.db.from("colleges").select("id, name, aka, website").limit(5000);
      if (error) throw fromPostgrest(error);
      catalog = (data ?? []) as Row[];
    }
    const school = await schoolForResearch(
      {
        url,
        filename: b.filename ?? null,
        // Only when the address names no school: the page's own title ("MIT First-Year Application
        // Deadlines & Requirements"). Bounded, and a failure is just no title (the link is still filed).
        pageTitle: url ? () => pageTitleWithin(url, TITLE_FETCH_MS) : undefined,
      },
      catalog.map((c) => ({
        id: String(c.id),
        name: String(c.name),
        aka: (c.aka as string[] | null) ?? [],
        website: (c.website as string | null) ?? null,
      }))
    );

    const root = await practiceFolder(request, "policy-research");
    const { folder, created } = await findOrCreateChild(request, String(root.id), school?.name ?? "General");
    return {
      school: school?.name ?? "General",
      collegeId: school?.id ?? null,
      folderId: String(folder.id),
      folderName: String(folder.name),
      parentFolderId: String(root.id),
      parentFolderName: String(root.name),
      created,
      url,
    };
  });

  // ---- Build College Lists ------------------------------------------------------------

  app.get("/list-builder/schools", { preHandler: [...tool, limit("colleges:list-schools", 60, 60)] }, async (request) => {
    const schools = await loadListSchools(request);
    return schools.map((s) => ({
      collegeId: s.collegeId,
      slug: s.slug,
      name: s.name,
      lat: s.lat,
      lng: s.lng,
    }));
  });

  /** The form's starting answers for one student: their own majors, nothing else assumed. */
  app.get("/list-builder/defaults", { preHandler: [...tool, limit("colleges:list-defaults", 120, 60)] }, async (request) => {
    const { studentId } = z.object({ studentId: z.string().uuid() }).parse(request.query);
    await resolveStudentId(request, studentId, "view");
    const s = await studentNumbers(request, studentId);
    const criteria: ListCriteria = {
      majors: s.intendedMajors,
      sizes: [],
      settings: [],
      testOptional: null,
      miles: 500,
      origin: null,
      aid: "No preference",
      diversity: "No preference",
    };
    return { criteria, student: { id: studentId, fullName: s.fullName, ...s.numbers } };
  });

  /**
   * Reach / Target / Safety for one student, re-run on every answer. The fit
   * is the school's published admit rate moved by where this student's SAT and
   * unweighted GPA sit against the school's middle; a school with no published
   * rate has no odds and sits under Reach. Constraints are loosened in a fixed
   * order when nothing matches, and the response says which.
   */
  app.post("/list-builder", { preHandler: [...tool, limit("colleges:list-builder", 240, 60)] }, async (request) => {
    const b = z
      .object({
        studentId: z.string().uuid(),
        criteria: listCriteriaSchema,
        perTier: z.number().int().min(1).max(PER_TIER_MAX).optional(),
        offset: z.number().int().min(0).max(1000).optional(),
        exclude: z.array(z.string().uuid()).max(200).optional(),
        // One AxIS line per school shown, from its facts. The order stays the fit model's.
        explain: z.boolean().optional(),
      })
      .strict()
      .parse(request.body);
    // The student's numbers are read (as the caller, under RLS) while the check runs; nothing is used until it passes.
    const reads = Promise.all([studentNumbers(request, b.studentId), loadListSchools(request)]);
    reads.catch(() => {});
    await resolveStudentId(request, b.studentId, "view");
    // List builder v2 (lib/listV2.ts), only for students of a counselor with profiles.list_match_v2 (and the
    // LIST_MATCH_ENABLED kill switch on). Everyone else gets v1 exactly as before.
    const [student, curated, v2] = await Promise.all([
      reads.then((r) => r[0]),
      reads.then((r) => r[1]),
      listMatchEnabled() ? listMatchV2State(serviceClient(), b.studentId, request.log) : Promise.resolve(false),
    ]);
    // The curated list-profile schools, plus the rest of the catalog that fits the hard criteria (v2: without
    // pre-filtering on what v2 relaxes or keeps as "not verified", catalogListCandidatesV2).
    const have = new Set(curated.map((s) => s.collegeId));
    const schools = [
      ...curated,
      ...(await (v2 ? catalogListCandidatesV2 : catalogListCandidates)(request, b.criteria as ListCriteria, have)),
    ];
    const excluded = new Set(b.exclude ?? []);
    const candidates = schools.filter((s) => !excluded.has(s.collegeId));
    // The Learning support filter reads each school's support level (shared record + this practice's edit).
    if (b.criteria.learningSupport === "enhanced" || b.criteria.learningSupport === "comprehensive") {
      const levels = await loadMergedRecords(request, candidates.map((s) => s.collegeId));
      for (const s of candidates) s.supportLevel = levels?.get(s.collegeId)?.supportLevel ?? null;
    }
    // List matching (LIST_MATCH_ENABLED): match data per school orders each band; null (off, or nothing could be
    // read) leaves the list exactly as before. It never throws.
    let matchRun: MatchRun | null = null;
    let picks: ListPick[];
    let relaxed: string[];
    let scoring: { version: string; weights: Record<string, number>; attributes: Map<string, Record<string, number>> } | null = null;
    let counts: Record<"reach" | "target" | "likely", number> | null = null;
    let loggedMatch: ReadonlyMap<string, MatchScore> | null = null;
    let formFlags: { uniformAnswers: boolean } | null = null;
    // v2: the request's criteria with the form's dealbreakers filled in (what the list was built and is logged with).
    let usedCriteria = b.criteria as ListCriteria;
    if (v2) {
      // crawlV2: v2 lists also read crawl v2's values and programs; v1 lists never do (review of PR #276).
      const deps = { ...(await defaultMatchDeps(request.db, request.log)), crawlV2: true };
      const load = await loadListV2(deps, b.studentId, b.criteria as ListCriteria, candidates);
      const opps = new Map([...(load.match?.inputs ?? new Map())].map(([id, m]) => [id, { raw: m.opportunityRaw, top: m.topOpportunities }]));
      // Learned weights (lib/listLearnedWeights.ts; LIST_LEARNED_WEIGHTS on AND a stored row, else null): applied in
      // planV2Scoring on the card path only, to features the student didn't state (student first). A form run never uses
      // them, so they aren't even read for one.
      const learned = load.prefs ? null : await loadLearnedWeights(serviceClient(), b.studentId, request.log);
      // The scoring wiring is lib/listV2Plan.ts (shared with the evals): the 17 parameters when the student has form
      // answers, else the card-sort path; what is logged leaves the private parameters out (review of #269). The shown
      // schools and their order still follow the full score, net cost included.
      const plan = planV2Scoring({
        student: load.student,
        schools: load.schools,
        cardWeights: load.match?.weights ?? studentWeights([]),
        cardStated: load.match?.stated ?? null,
        prefs: load.prefs,
        opportunities: opps,
        learned,
      });
      usedCriteria = load.criteria;
      // Reviewed CDS admit rate / SAT / GPA middles replace older official ones for v2 odds only (lib/cds/cdsOdds.ts).
      const built = buildListV2(student.numbers, applyCdsOdds(candidates, load.oddsOverrides), load.criteria, load.ctx, plan.score);
      loggedMatch = plan.loggedMatch();
      picks = built.picks;
      relaxed = built.relaxed;
      formFlags = load.prefs ? { uniformAnswers: load.prefs.uniform } : null;
      scoring = { version: plan.version, weights: plan.loggedWeights, attributes: plan.loggedAttributes() };
      if (b.perTier === undefined) {
        const available = { reach: 0, target: 0, likely: 0 };
        for (const p of picks) available[p.fit]++;
        counts = bandCounts(available);
      }
    } else {
      matchRun = listMatchEnabled()
        ? await loadListMatchRun(await defaultMatchDeps(request.db, request.log), b.studentId, candidates.map((s) => s.collegeId))
        : null;
      ({ picks, relaxed } = buildList(student.numbers, candidates, b.criteria as ListCriteria, matchRun?.inputs));
      if (matchRun) scoring = { version: SCORING_VERSION_V1, weights: matchRun.weights, attributes: matchRun.values as Map<string, Record<string, number>> };
    }

    const perTier = b.perTier ?? DEFAULT_PER_TIER;
    const bands = (["reach", "target", "likely"] as const).map((fit) => {
      const all = picks.filter((p) => p.fit === fit);
      const size = counts ? counts[fit] : perTier;
      // v2's quotas (4/5/4): the offset steps by DEFAULT_PER_TIER pages, each band moving by its own size, so "more"
      // (offset + 4) never shows a 5-school band's last school again (review follow-up 3). v1: as before.
      const offset = b.offset ?? 0;
      const step = counts ? Math.floor(offset / DEFAULT_PER_TIER) * size + (offset % DEFAULT_PER_TIER) : offset;
      const start = all.length > size && size > 0 ? step % all.length : 0;
      const shown = [...all.slice(start), ...all.slice(0, start)].slice(0, size);
      return { fit, all, start, shown };
    });
    const tiers = bands.map(({ fit, all, shown }) => {
      return {
        fit,
        heading: fit === "likely" ? "Safety" : fit === "reach" ? "Reach" : "Target",
        total: all.length,
        schools: shown.map(listPickDto),
      };
    });

    let why = new Map<string, string>();
    // The one-line AxIS reasons are the counselor's; a student's run is the deterministic list alone (and spends no model call).
    if (b.explain && request.profile.role !== "student") {
      const shown = picks.filter((p) => tiers.some((t) => t.schools.some((x) => x.collegeId === p.school.collegeId)));
      why = await explainPicks(request, b.studentId, student, shown, v2 === true);
    }

    // What this answer shows, for list-builder learning (lib/listLearning.ts). Never awaited, never throws.
    void logImpressions(request, {
      studentId: b.studentId,
      criteria: usedCriteria,
      relaxed,
      // v2's quotas log the real per-band counts (4/5/4), not a perTier it didn't use.
      view: { offset: b.offset ?? 0, perTier, excluded: b.exclude ?? [], ...(counts ? { perBand: counts } : {}) },
      curatedIds: new Set(curated.map((s) => s.collegeId)),
      bands: bands.map(({ fit, all, start, shown }) => ({
        fit,
        total: all.length,
        shown: shown.map((pick, i) => ({
          pick: loggedMatch ? { ...pick, match: loggedMatch.get(pick.school.collegeId) ?? undefined } : pick,
          bandRank: ((start + i) % all.length) + 1,
        })),
      })),
      ...(scoring ? { scoring } : {}),
    });

    // v2, a student's own run: the labels only when their counselor lets students see them (default hidden). The same
    // when the v2 switch couldn't be read (null): the list is v1's then, and still mustn't show a hidden label.
    const labelsHidden = v2 !== false && request.profile.role === "student" && !(await studentsSeeLabels(serviceClient(), b.studentId, request.log));
    const tiersOut = tiers.map((t) => ({ ...t, schools: t.schools.map((x) => ({ ...x, why: why.get(x.collegeId) ?? null })) }));
    return {
      student: { id: b.studentId, fullName: student.fullName },
      // List builder v2 only, so a v1 answer is exactly what it was.
      ...(v2 ? { version: "v2" as const, labelsHidden } : labelsHidden ? { labelsHidden } : {}),
      // v2 with form answers only: nearly every answer the same (shown to the counselor, never corrected).
      ...(formFlags ? { form: formFlags } : {}),
      matched: picks.length,
      relaxed,
      aidNote:
        b.criteria.aid in AID_FLOOR && !relaxed.includes("Financial aid")
          ? `Aid is read from the Meridies need-based rating (${AID_FLOOR[b.criteria.aid]} or higher).`
          : null,
      // v2 can relax Region (the miles limit); then the distance no longer applies. v1 is unchanged.
      distanceApplied: b.criteria.origin !== null && !(v2 && relaxed.includes("Region")),
      tiers: labelsHidden ? hideLabels(tiersOut) : tiersOut,
    };
  });

  /**
   * "Add to my list" for a student, from a Build College Lists run: the schools go onto their own list as
   * Interested (status not-started, added by them), where the counselor sees them on the same board. The student
   * picks schools and nothing else: the body is strict, so no stage, no tag and no student id can be sent. The
   * Reach / Target / Safety tag is the server's (lib/studentListFit.ts), written on the rows just added; a school
   * already on the list is skipped, and the batch carries on.
   */
  app.post(
    "/list-builder/add",
    { preHandler: [app.authenticate, requireRole("student"), requireStudentAiTools, limit("colleges:list-builder-add", 30, 60)] },
    async (request) => {
      const b = z
        .object({ collegeIds: z.array(z.string().uuid()).min(1).max(36) })
        .strict()
        .parse(request.body);
      const studentId = request.auth.userId;

      const added: { rowId: string; collegeId: string }[] = [];
      const skipped: { collegeId: string; reason: "already-on-list" | "not-found" }[] = [];
      for (const collegeId of [...new Set(b.collegeIds)]) {
        try {
          // Logged below as one batch, source list_builder.
          const row = await addToList(request, studentId, { collegeId, status: STAGE_STATUS.interested }, { choice: null });
          added.push({ rowId: String(row.id), collegeId });
        } catch (err) {
          if (err instanceof HttpError && err.statusCode === 409) skipped.push({ collegeId, reason: "already-on-list" });
          else if (err instanceof HttpError && err.statusCode === 404) skipped.push({ collegeId, reason: "not-found" });
          else throw err;
        }
      }

      if (added.length) {
        // For list-builder learning (lib/listLearning.ts), one batch. Never awaited, never throws.
        void logChoices(
          request,
          added.map((a) => ({ studentId, collegeId: a.collegeId, action: "added" as const, source: "list_builder" as const }))
        );
        // The tag is a nicety on top of a school that is already on the list: if reading the numbers fails the
        // schools stay, untagged, and the counselor can set it.
        try {
          const ids = added.map((a) => a.collegeId);
          const [{ numbers }, schools, v2] = await Promise.all([
            studentNumbers(request, studentId),
            listSchoolsByIds(request, ids),
            listMatchEnabled() ? listMatchV2For(serviceClient(), studentId, request.log) : Promise.resolve(false),
          ]);
          const bySchool = new Map(schools.map((sc) => [sc.collegeId, sc]));
          // v2: v2's odds and bands over the same reviewed CDS odds the v2 list used (loadListV2), so the tag matches
          // the band shown. v1: v1's rules, no overrides.
          const oddsOverrides = v2 ? await loadCdsOddsOverrides(request.db, request.log, ids) : undefined;
          await stampFits(serviceClient(), {
            studentId,
            numbers,
            rows: added.map((a) => ({ rowId: a.rowId, school: bySchool.get(a.collegeId) ?? null })),
            log: request.log,
            v2,
            ...(oddsOverrides ? { oddsOverrides } : {}),
          });
        } catch (err) {
          request.log.warn({ err: err instanceof Error ? err.message : String(err) }, "Couldn't tag the schools a student added; they stay untagged");
        }
      }

      // Answer with what is stored, not what was meant to be.
      // `fit` isn't client-readable (20261230100001): the rows as the student's own client sees them, then the tag
      // put back for exactly those rows (lib/fitColumns.ts).
      const { data } = added.length
        ? await request.db.from("student_colleges").select("id, name").in("id", added.map((a) => a.rowId))
        : { data: [] as Row[] };
      // v2: the student sees the Reach / Target / Safety tag only when their counselor lets students see labels.
      const hideFit = added.length > 0 && (await studentHidesFit(serviceClient(), request.profile.role, studentId, request.log));
      const visible = await attachHidden(serviceClient(), "student_colleges", (data ?? []) as Row[], request.log, hideFit);
      const stored = new Map(visible.map((r) => [String(r.id), r]));
      return {
        added: added.map((a) => ({
          id: a.rowId,
          collegeId: a.collegeId,
          name: (stored.get(a.rowId)?.name as string | undefined) ?? null,
          fit: hideFit ? null : ((stored.get(a.rowId)?.fit as string | null | undefined) ?? null),
        })),
        skipped,
      };
    }
  );
}
