/**
 * List builder v2's reads for one Build College Lists run (lib/listV2.ts decides; this only reads). Called by
 * POST /colleges/list-builder when `listMatchV2For` says this student's counselor has v2.
 *
 *   the student   the ranked majors (the request's criteria, up to 3, mapped to CIP groups in code), the income range
 *                 (student_list_private_answers) and home state (student_list_preferences), BOTH read on the caller's
 *                 own client: only the student and their primary counselor can read the range, so for anyone else it
 *                 is simply unknown and the school's average net price is used. The range stays in this process: it
 *                 is never logged, sent to a model or returned.
 *   the schools   college_stats (control, net price, graduation, retention), as the caller, and, in ONE call for every
 *                 candidate, list_v2_programs (20261227000001): each school's total bachelor's degrees and the rows for
 *                 the student's own CIP groups only (degrees awarded, earnings). A school with no bachelor's rows is
 *                 absent (unknown); before the migration every school's programs are unknown.
 *   6-digit      when a ranked major names a specific 6-digit program (lib/cipMatch.ts majorToCip6s), ONE
 *                 list_v2_completions call (20261229400002, lib/listV2Completions.ts) for those codes and the other
 *                 programs of their groups: which of them each candidate reported (IPEDS completions, newest year). No
 *                 6-digit major = no call; a school with no completions rows (or before the data is loaded) is
 *                 unknown and keeps the 4-digit match exactly as before (lib/listV2Score.ts majorMatchOf).
 *   CDS odds      the 'cds' (and official) college_feature_values rows admit_rate / sat_mid / gpa_mid, as the caller, in
 *                 parts of 100 colleges (lib/cds/cdsOdds.ts): the route applies them to the v2 candidates' odds inputs
 *                 where the CDS is newer than the official data. Absent before 20261222000001 or any import (none used).
 *   the form      student_list_preferences.answers (lib/listV2Form.ts parseFormAnswers; no usable form = the
 *                 card-sort path) and the support services picked (student_list_private_answers, the caller's client:
 *                 the student and their primary counselor only). Preferences are made here; nothing is logged.
 *   attributes    every 17-parameter feature key (lib/listV2Params.ts PARAM_FEATURE_KEYS) plus every core feature key
 *                 (the card path's), from college_feature_values in one list_v2_feature_rows call (20261229800002;
 *                 plain selects before it), with the practice's counselor notes (college_counselor_notes, as the
 *                 caller, scoped to the caller's current workspace: the firm's notes, else the solo counselor's; a
 *                 student's own run reads none) through lib/featurePrecedence.ts pickFeature;
 *                 before that table exists, the core features as v1 reads them
 *   the rest      v1's loader (lib/listMatchLoad.ts loadListMatchRun) WITHOUT its feature read: card weights and the
 *                 opportunity scores, the top 3 by cosine x category weight (the spec), with the form's free text in
 *                 the interest paragraph
 *
 * Never throws: a read that fails leaves that part unknown (logged by code only).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isSchemaMissing } from "./axis/failsafe.js";
import { cip6InGroup } from "./cip6.js";
import { majorToCip6s, majorToCips, trackOf } from "./cipMatch.js";
import type { ListCriteria, ListSchool } from "./collegesV10.js";
import { isSourceType, pickFeature, type FeatureRow } from "./featurePrecedence.js";
import { CORE_FEATURE_KEYS } from "./listContract.js";
import type { FeatureValues } from "./listMatch.js";
import { loadListMatchRun, readFeatureRows, readFeatures, type MatchLoadDeps, type MatchRun } from "./listMatchLoad.js";
import { applyFormDealbreakers, type V2Context } from "./listV2.js";
import { formAnswersToPreferences, formInterestText, parseFormAnswers, parsePrivateAnswers, type ListFormAnswers, type ListPreferences } from "./listV2Form.js";
import { COMPLETIONS_CIPS_MAX, readCompletions, type SchoolCompletions } from "./listV2Completions.js";
import { PARAM_FEATURE_KEYS } from "./listV2Params.js";
import { netPriceFor, type V2School, type V2Student } from "./listV2Score.js";
import { CDS_ODDS_KEYS } from "./cds/cdsDerive.js";
import { cdsOddsOverrides, type OddsRow, type SchoolOddsOverrides } from "./cds/cdsOdds.js";

type Row = Record<string, unknown>;
type Db = Pick<SupabaseClient, "from" | "rpc">;
type Log = { warn(obj: unknown, msg?: string): void };

/** Colleges per college_stats read: 100 ids keep the request address under the gateway's 8 KB (414 past it). */
const STATS_CHUNK = 100;
/** Colleges per list_v2_programs call (the function refuses more than 2,000; one run has about 350). */
const PROGRAM_CALL_MAX = 2000;
export const MAX_RANKED_MAJORS = 3;

const codeOf = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown");
const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export type V2Load = {
  student: V2Student;
  ctx: V2Context;
  schools: ReadonlyMap<string, V2School>;
  /** v1's run (card weights, opportunities; no feature values in v2); null when nothing could be read. */
  match: MatchRun | null;
  /** The form's preferences, or null without a usable form (the card-sort path). Holds the private support picks: never log it. */
  prefs: ListPreferences | null;
  /** The request's criteria with the form's dealbreakers filled in where the request left them open (applyFormDealbreakers). */
  criteria: ListCriteria;
  /** Per school, the reviewed CDS odds inputs (lib/cds/cdsOdds.ts); empty when none were read. */
  oddsOverrides: ReadonlyMap<string, SchoolOddsOverrides>;
};

async function soft<T>(log: Log, part: string, q: PromiseLike<{ data: unknown; error: unknown }>, fallback: T): Promise<T | unknown> {
  try {
    const { data, error } = await q;
    if (error) {
      log.warn({ part, code: codeOf(error) }, "List builder v2: a read failed; that part is unknown");
      return fallback;
    }
    return data;
  } catch (err) {
    log.warn({ part, code: codeOf(err) }, "List builder v2: a read failed; that part is unknown");
    return fallback;
  }
}

type SchoolPrograms = {
  totalAwards: number | null;
  programs: Map<string, { awards: number | null; earnings: number | null }>;
  /** Every 2-digit family the school has (20261229800001); null before that migration. */
  families: Set<string> | null;
};

/** Each school's bachelor's programs for these CIP groups and its total degrees, from list_v2_programs; empty on failure. */
async function readPrograms(db: Db, log: Log, ids: string[], cips: string[]): Promise<Map<string, SchoolPrograms>> {
  const out = new Map<string, SchoolPrograms>();
  const parts = await Promise.all(
    chunks(ids, PROGRAM_CALL_MAX).map((part) => soft(log, "list_v2_programs", db.rpc("list_v2_programs", { p_college_ids: part, p_cips: cips }), []))
  );
  for (const part of parts) {
    for (const r of (Array.isArray(part) ? part : []) as Row[]) {
      const programs = new Map<string, { awards: number | null; earnings: number | null }>();
      for (const p of (Array.isArray(r.programs) ? r.programs : []) as Row[]) programs.set(String(p.cip), { awards: num(p.awards), earnings: num(p.earnings) });
      const families = Array.isArray(r.families) ? new Set(r.families.filter((f): f is string => typeof f === "string" && /^[0-9]{2}$/.test(f))) : null;
      out.set(String(r.college_id), { totalAwards: num(r.total_awards), programs, families });
    }
  }
  return out;
}

/** Every key v2 reads: the 17 parameters' attributes plus every core (card-sort) feature, so the card path loses none. */
export const V2_ATTRIBUTE_KEYS: readonly string[] = [...new Set<string>([...PARAM_FEATURE_KEYS, ...CORE_FEATURE_KEYS])];
/** Colleges per list_v2_feature_rows call (the function refuses more than 2,000; one run has about 350). */
const FEATURE_CALL_MAX = 2000;

/**
 * Every per-source row for these colleges and keys, in one list_v2_feature_rows call per 2,000 colleges (20261229800002;
 * review of #278: the plain selects took about 50 requests a run). Before that function exists (PGRST202), the plain
 * selects (lib/listMatchLoad.ts readFeatureRows). Throws what the read throws; the caller decides.
 */
async function readV2FeatureRows(db: Db, ids: string[], keys: readonly string[]): Promise<FeatureRow[]> {
  const answers = await Promise.all(chunks(ids, FEATURE_CALL_MAX).map((part) => db.rpc("list_v2_feature_rows", { p_college_ids: part, p_keys: keys })));
  if (answers.some((a) => a.error && codeOf(a.error) === "PGRST202")) return readFeatureRows(db, ids, keys, true);
  const rows: FeatureRow[] = [];
  for (const { data, error } of answers) {
    if (error) throw error;
    for (const school of (Array.isArray(data) ? data : []) as Row[]) {
      for (const r of (Array.isArray(school.r) ? school.r : []) as unknown[][]) {
        if (!Array.isArray(r) || !isSourceType(r[1])) continue;
        const value = num(r[3]);
        rows.push({
          collegeId: String(school.c),
          featureKey: String(r[0]),
          sourceType: r[1],
          sourceYear: num(r[2]),
          value,
          extractedAt: String(r[4] ?? ""),
        });
      }
    }
  }
  return rows;
}

/** The caller's practice workspace (crm_my_workspace), or null for a non-counselor or on any error (then no notes). */
async function noteWorkspace(db: Db, log: Log): Promise<{ firmId: string | null } | null> {
  try {
    const { data, error } = await db.rpc("crm_my_workspace");
    if (error) throw error;
    const row = (Array.isArray(data) ? data[0] : data) as Row | null | undefined;
    if (!row) return null;
    return { firmId: typeof row.firm_id === "string" ? row.firm_id : null };
  } catch (err) {
    log.warn({ part: "crm_my_workspace", code: codeOf(err) }, "List builder v2: a read failed; that part is unknown");
    return null;
  }
}

/**
 * Every attribute value for these colleges: per (college, key) the winner among its sources and this practice's newest
 * counselor note value (lib/featurePrecedence.ts). Before college_feature_values exists, the core features as v1 reads
 * them; any other failure leaves every attribute unknown (logged by code). Never throws.
 */
async function readAttributes(db: Db, log: Log, ids: string[]): Promise<Map<string, Record<string, number>>> {
  const out = new Map<string, Record<string, number>>();
  if (!ids.length) return out;
  let rows: FeatureRow[];
  try {
    rows = await readV2FeatureRows(db, ids, V2_ATTRIBUTE_KEYS);
  } catch (err) {
    if (!isSchemaMissing(err)) {
      log.warn({ part: "college_feature_values", code: codeOf(err) }, "List builder v2: a read failed; that part is unknown");
      return out;
    }
    try {
      const core = await readFeatures(db, ids, Date.now(), log, true);
      for (const [id, v] of core) out.set(id, Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number")));
    } catch (e) {
      log.warn({ part: "core_features", code: codeOf(e) }, "List builder v2: a read failed; that part is unknown");
    }
    return out;
  }
  // The caller's CURRENT practice's notes that carry a value. RLS already hides other practices, students and parents,
  // but a firm counselor still sees their own old solo notes (firm_id null) beside the firm's; only the current
  // workspace counts (crm_my_workspace: the firm, else solo). No workspace (a student's own run): no notes.
  const notes = new Map<string, { value: number; at: string }>();
  const ws = await noteWorkspace(db, log);
  const noteRows = ws
    ? await Promise.all(
        chunks(ids, STATS_CHUNK).map((part) => {
          const q = db.from("college_counselor_notes").select("college_id, feature_key, value, updated_at").in("college_id", part).not("feature_key", "is", null);
          return soft(log, "college_counselor_notes", ws.firmId ? q.eq("firm_id", ws.firmId) : q.is("firm_id", null), []);
        })
      )
    : [];
  for (const part of noteRows) {
    for (const r of (Array.isArray(part) ? part : []) as Row[]) {
      const value = num(r.value);
      if (value == null || value < 0 || value > 1) continue;
      const key = `${r.college_id}\u0000${r.feature_key}`;
      const at = String(r.updated_at ?? "");
      if (!notes.has(key) || at > notes.get(key)!.at) notes.set(key, { value, at });
    }
  }
  const grouped = new Map<string, FeatureRow[]>();
  for (const r of rows) {
    const k = `${r.collegeId}\u0000${r.featureKey}`;
    grouped.set(k, [...(grouped.get(k) ?? []), r]);
  }
  for (const k of notes.keys()) if (!grouped.has(k)) grouped.set(k, []);
  for (const [k, list] of grouped) {
    const [collegeId, featureKey] = k.split("\u0000") as [string, string];
    const picked = pickFeature(list, notes.get(k)?.value ?? null);
    if (picked) out.set(collegeId, { ...(out.get(collegeId) ?? {}), [featureKey]: picked.value });
  }
  return out;
}

/**
 * The form's free text for the interest vector, plus each ranked major that is a track (pre-med, pre-law): its text
 * joins the interest areas so the opportunity catalog is searched for it (advising, shadowing, mock trial). Embedded in
 * this process only; never logged, stored raw or sent to a model.
 */
export function interestWithTracks(form: ListFormAnswers | null, requestMajors: readonly string[]): ReturnType<typeof formInterestText> {
  const base = formInterestText(form);
  const ranked = (requestMajors.length ? requestMajors : (form?.majors ?? [])).slice(0, MAX_RANKED_MAJORS);
  const tracks = [...new Set(ranked.map(trackOf).filter((t): t is NonNullable<typeof t> => t !== null).map((t) => t.opportunityText))];
  return { ...base, interestAreas: [...base.interestAreas, ...tracks] };
}

/**
 * The 6-digit codes to ask list_v2_completions for: the student's own programs first, then the other programs of their
 * groups (for the same-group 0.7 tier), at most COMPLETIONS_CIPS_MAX. Empty when no ranked major names a 6-digit program.
 */
export function completionCodesFor(majors6: readonly (readonly string[])[]): string[] {
  const own = [...new Set(majors6.flat())];
  if (!own.length) return [];
  const siblings = [...new Set(own.map((c) => c.slice(0, 4)))].flatMap((g) => cip6InGroup(g).map((x) => x.code));
  return [...new Set([...own, ...siblings])].slice(0, COMPLETIONS_CIPS_MAX);
}

/** Which asked codes a school reported, or null when it has no completions rows (unknown). */
export function completionsOf(c: SchoolCompletions | undefined): Set<string> | null {
  return c ? new Set(c.programs.keys()) : null;
}

export async function loadListV2(deps: MatchLoadDeps, studentId: string, criteria: ListCriteria, candidates: readonly ListSchool[]): Promise<V2Load> {
  const { db, log } = deps;
  const ids = [...new Set(candidates.map((s) => s.collegeId))];
  const majors = criteria.majors.slice(0, MAX_RANKED_MAJORS).map(majorToCips);

  const prefsRead = soft(log, "preferences", db.from("student_list_preferences").select("home_state, answers").eq("student_id", studentId).maybeSingle(), null);
  const formRead = prefsRead.then((row) => parseFormAnswers((row as Row | null)?.answers));
  // The request's majors (the Build College Lists criteria) come first; without any, the form's ranked majors.
  const rankedTexts = formRead.then((form) => (criteria.majors.length ? criteria.majors : (form?.majors ?? [])).slice(0, MAX_RANKED_MAJORS));
  const rankedRead = rankedTexts.then((texts) => (criteria.majors.length ? majors : texts.map(majorToCips)));
  // The 6-digit programs each ranked major names (same texts, same order); [] for a group-level major.
  const ranked6Read = rankedTexts.then((texts) => texts.map(majorToCip6s));
  const [privateRow, prefsRow, stats, programs, match, attributes, oddsParts, completions] = await Promise.all([
    soft(log, "private_answers", db.from("student_list_private_answers").select("income_band, support_services").eq("student_id", studentId).maybeSingle(), null),
    prefsRead,
    Promise.all(
      chunks(ids, STATS_CHUNK).map((part) =>
        soft(
          log,
          "college_stats",
          db
            .from("college_stats")
            .select("college_id, control, avg_net_price, net_price_by_income, grad_rate, grad_rate_on_time, retention_rate, student_faculty_ratio")
            .in("college_id", part),
          []
        )
      )
    ),
    ids.length ? rankedRead.then((r) => readPrograms(db, log, ids, [...new Set(r.flat())])) : Promise.resolve(new Map<string, SchoolPrograms>()),
    ids.length
      ? formRead.then((form) => loadListMatchRun(deps, studentId, ids, { features: false, opportunityPick: "weighted", extraInterest: interestWithTracks(form, criteria.majors) }))
      : Promise.resolve(null),
    readAttributes(db, log, ids),
    loadCdsOddsOverrides(db, log, ids),
    // Only when a ranked major names a 6-digit program: otherwise no call at all (the run is exactly as before).
    ranked6Read.then((r6) => {
      const codes = completionCodesFor(r6);
      return ids.length && codes.length ? readCompletions(db, log, ids, codes) : new Map<string, SchoolCompletions>();
    }),
  ]);

  const income = (privateRow as Row | null)?.income_band;
  const home = (prefsRow as Row | null)?.home_state;
  const [form, ranked, ranked6] = await Promise.all([formRead, rankedRead, ranked6Read]);
  const student: V2Student = {
    majors: ranked,
    ...(ranked6.some((c) => c.length) ? { majors6: ranked6 } : {}),
    incomeBand: typeof income === "string" ? income : null,
    homeState: typeof home === "string" && /^[A-Z]{2}$/.test(home) ? home : null,
    origin: criteria.origin ? { lat: criteria.origin.lat, lng: criteria.origin.lng } : null,
  };
  const prefs = form ? formAnswersToPreferences(form, parsePrivateAnswers(privateRow as Row | null), { hasMajor: ranked.some((m) => m.length > 0) }) : null;

  const attrs = attributes as Map<string, Record<string, number>>;
  const coreKeys = new Set<string>(CORE_FEATURE_KEYS);
  const statsBy = new Map<string, Row>();
  for (const part of stats as unknown[]) for (const r of (Array.isArray(part) ? part : []) as Row[]) statsBy.set(String(r.college_id), r);
  const programsBy = programs as Map<string, SchoolPrograms>;

  const schools = new Map<string, V2School>();
  for (const s of candidates) {
    const st = statsBy.get(s.collegeId);
    const npi = st?.net_price_by_income;
    schools.set(s.collegeId, {
      collegeId: s.collegeId,
      control: typeof st?.control === "string" ? st.control : null,
      state: s.state,
      netPriceByIncome: npi && typeof npi === "object" && !Array.isArray(npi) ? (npi as Record<string, number>) : {},
      avgNetPrice: num(st?.avg_net_price),
      gradRate: num(st?.grad_rate_on_time) ?? num(st?.grad_rate),
      retention: num(st?.retention_rate),
      programs: programsBy.get(s.collegeId)?.programs ?? new Map(),
      totalAwards: programsBy.get(s.collegeId)?.totalAwards ?? null,
      families: programsBy.get(s.collegeId)?.families ?? null,
      ...(completions.size ? { completions: completionsOf(completions.get(s.collegeId)) } : {}),
      core: Object.fromEntries(Object.entries(attrs.get(s.collegeId) ?? {}).filter(([k]) => coreKeys.has(k))) as FeatureValues,
      features: attrs.get(s.collegeId) ?? {},
      studentFacultyRatio: num(st?.student_faculty_ratio),
      undergrads: s.undergrads,
      setting: s.setting,
      lat: Number.isFinite(s.lat) ? s.lat : null,
      lng: Number.isFinite(s.lng) ? s.lng : null,
    });
  }

  // The form's dealbreakers join the request's criteria where the request leaves them open (lib/listV2.ts).
  const applied = applyFormDealbreakers(criteria, form, prefs);
  const dealMajors = applied.criteria.majors.slice(0, MAX_RANKED_MAJORS);
  const dealGroups = dealMajors.map(majorToCips);
  const dealCips = [...new Set(dealGroups.flat())];
  const unmapped = dealMajors.filter((_, i) => dealGroups[i]!.length === 0);
  // A school's codes among the student's: its own groups, and a broad major's family (2-digit) when it has any program
  // in it (the family list, 20261229800001, or a returned row of that family, 20261229810003).
  const schoolCipsOf = (p: SchoolPrograms) => {
    const own = new Set<string>();
    for (const c of p.programs.keys()) {
      if (dealCips.includes(c)) own.add(c);
      if (dealCips.includes(c.slice(0, 2))) own.add(c.slice(0, 2));
    }
    for (const c of dealCips) if (c.length === 2 && p.families?.has(c)) own.add(c);
    return own;
  };
  const ctx: V2Context = {
    cips: dealCips,
    unmapped,
    schoolCips: new Map([...programsBy].map(([id, p]) => [id, schoolCipsOf(p)])),
    ...(applied.budgetMax != null
      ? { budget: { max: applied.budgetMax, priceOf: (id: string) => (schools.has(id) ? netPriceFor(student, schools.get(id)!) : null) } }
      : {}),
    ...(applied.places.length ? { places: applied.places } : {}),
  };
  return { student, ctx, schools, match, prefs, criteria: applied.criteria, oddsOverrides: oddsParts };
}

/**
 * Per school, the reviewed CDS odds inputs (lib/cds/cdsOdds.ts cdsOddsOverrides) for `ids`: the CDS rows of admit
 * rate / SAT middle / GPA middle and the official rows' years they are compared with. Shared by loadListV2 and the
 * "Add to my list" tag (routes/collegesV10.ts, lib/studentListFit.ts), so the tag on the board reads the same odds as
 * the v2 list did. A failed read is soft: that chunk has no overrides (the official numbers are used). Never throws.
 */
export async function loadCdsOddsOverrides(db: Pick<SupabaseClient, "from">, log: Log, ids: readonly string[]): Promise<Map<string, SchoolOddsOverrides>> {
  if (!ids.length) return new Map();
  const parts = await Promise.all(
    chunks([...ids], STATS_CHUNK).map((part) =>
      soft(
        log,
        "cds_odds",
        db
          .from("college_feature_values")
          .select("college_id, feature_key, source_type, source_year, raw")
          .in("college_id", part)
          .in("feature_key", [...CDS_ODDS_KEYS])
          .in("source_type", ["cds", "ipeds", "scorecard"])
          .limit(1000),
        []
      )
    )
  );
  const rows: OddsRow[] = [];
  for (const part of parts as unknown[])
    for (const r of (Array.isArray(part) ? part : []) as Row[])
      rows.push({ collegeId: String(r.college_id), featureKey: String(r.feature_key), sourceType: String(r.source_type), sourceYear: num(r.source_year), raw: num(r.raw) });
  return cdsOddsOverrides(rows);
}
