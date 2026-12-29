/**
 * Loading list-match scores for one Build College Lists run (LIST_MATCH_ENABLED=true; the rules are
 * lib/listMatch.ts). Called by POST /colleges/list-builder after resolveStudentId authorized the caller.
 *
 *   the student   card ratings (weights, and the loved cards' prompts), intended majors, headline and activities,
 *                 read on the caller's own client through the AI allowlist's columns()
 *   the vector    their interest paragraph embedded in this process (lib/embeddings.ts), cached in
 *                 student_interest_embeddings by the sha256 of the model and the paragraph (service role: no client
 *                 reads or writes that table), so it is embedded again only when the paragraph changes
 *   the schools   college_core_features for the candidates, and match_college_opportunities (the RPC, as the caller)
 *
 * It never fails the list builder: any read that fails is logged (codes only) and that part of the score is left
 * out; with nothing left the answer is null and the list is ordered by odds, as without the flag. While a
 * migration is missing (20261119000001 or 20261124000006) one warning says so and that part is not asked again for
 * five minutes. The embedding waits at most EMBED_DEADLINE_MS (the model may still be loading after a deploy):
 * past it this run has no opportunity score, and the vector is still cached when it arrives.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../env.js";
import { isSchemaMissing } from "./axis/failsafe.js";
import { columns } from "./context/ai-allowlist.js";
import { isSourceType, pickAll, SOURCE_TYPES, type FeatureRow } from "./featurePrecedence.js";
import { CORE_FEATURE_KEYS, MATCH_CONFIG, OPPORTUNITY_CATEGORIES, type CoreFeatureKey } from "./listContract.js";
import {
  coreScore,
  interestParagraph,
  opportunityRaw,
  opportunityRawWeighted,
  parseVector,
  statedFeatures,
  studentWeights,
  vectorText,
  type CardRating,
  type FeatureValues,
  type FeatureWeights,
  type MatchInput,
  type OpportunityHit,
} from "./listMatch.js";
import { RATINGS, type Rating } from "./preferences.js";
import { serviceClient } from "./supabase.js";

type Row = Record<string, unknown>;
type Log = { warn(obj: unknown, msg?: string): void };
type Db = Pick<SupabaseClient, "from" | "rpc">;

export const MATCH_MIGRATIONS = ["20261119000001_list_builder_learning", "20261124000006_list_match"];
export const INTEREST_TABLE = "student_interest_embeddings";
/** How long a list-builder answer waits for the student's vector before going on without opportunity scores. */
export const EMBED_DEADLINE_MS = 2_500;
/** Candidates per core-features read: 10 rows each, kept under PostgREST's 1,000-row cap. */
const FEATURE_CHUNK = 50;
/** PostgREST's row cap, and how many college_feature_values reads run at once. */
const FEATURE_ROW_CAP = 1000;
const FEATURE_READ_CONCURRENCY = 4;
/** Candidates per opportunities call: topK rows each. */
const OPPORTUNITY_CHUNK = 100;
const PAUSE_MS = 5 * 60_000;

export const listMatchEnabled = () => env.LIST_MATCH_ENABLED === "true";

export type MatchLoadDeps = {
  /** The caller's own client (RLS applies). */
  db: Db;
  /** The service client, for the vector cache only; null without the service key (no cache). */
  svc: Pick<SupabaseClient, "from"> | null;
  /** lib/embeddings.ts, injected so tests need no model. */
  embed: (texts: string[]) => Promise<number[][]>;
  model: string;
  dim: number;
  log: Log;
  deadlineMs?: number;
  now?: () => number;
  /**
   * List builder v2 only (profiles.list_match_v2): read crawl v2's data too, its 'scraped_v2' feature values and its
   * programs (match_college_opportunities p_crawl_v2). Off for v1 lists, which then read exactly what they read
   * before crawl v2 existed.
   */
  crawlV2?: boolean;
};

// ---- A missing migration: one warning, then quiet for a while ----

const pausedUntil = { features: 0, opportunities: 0 };

function pause(part: keyof typeof pausedUntil, now: number, log: Log): void {
  pausedUntil[part] = now + PAUSE_MS;
  log.warn({ part, migrations: MATCH_MIGRATIONS }, "List match: a database update isn't applied, so this part of the score is left out. Trying again in 5 minutes.");
}

/** Tests only. */
export function resetListMatchForTest(): void {
  pausedUntil.features = 0;
  pausedUntil.opportunities = 0;
  perSourceMissingUntil = 0;
}

const codeOf = (err: unknown) =>
  err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : err instanceof Error ? err.name : "unknown";

const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// ---- The student ----

type StudentRecord = { ratings: CardRating[]; paragraph: string };

const isRating = (v: unknown): v is Rating => typeof v === "string" && (RATINGS as string[]).includes(v);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const nstr = (v: unknown) => (typeof v === "string" ? v : null);

/** Card ratings and the interest paragraph. A read that fails counts as empty (the weights fall back to defaults). */
async function readStudent(deps: MatchLoadDeps, studentId: string, extra: MatchRunOptions["extraInterest"] = null): Promise<StudentRecord> {
  const { db, log } = deps;
  const soft = async (what: string, q: PromiseLike<{ data: unknown; error: unknown }>): Promise<unknown> => {
    const { data, error } = await q;
    if (error) {
      log.warn({ part: what, code: codeOf(error) }, "List match: a student read failed; going on without it");
      return null;
    }
    return data;
  };
  const [cards, profile, personal, activities] = await Promise.all([
    soft(
      "cards",
      db
        .from("student_preference_cards")
        .select(`${columns("student_preference_cards", ["rating"])}, card:preference_cards(${columns("preference_cards", ["card_key", "prompt"])})`)
        .eq("student_id", studentId)
        .limit(200)
    ),
    soft("profile", db.from("profiles").select(columns("profiles", ["headline"])).eq("id", studentId).maybeSingle()),
    soft(
      "personal",
      db.from("student_personal_details").select(columns("student_personal_details", ["intended_majors"])).eq("student_id", studentId).maybeSingle()
    ),
    soft(
      "activities",
      db
        .from("activities")
        .select(columns("activities", ["name", "position", "category", "description"]))
        .eq("student_id", studentId)
        .order("sort_order")
        .limit(12)
    ),
  ]);

  const ratings: CardRating[] = [];
  const loved: string[] = [];
  for (const r of (Array.isArray(cards) ? cards : []) as Row[]) {
    const card = (Array.isArray(r.card) ? r.card[0] : r.card) as Row | null | undefined;
    const key = nstr(card?.card_key);
    if (!key || !isRating(r.rating)) continue;
    ratings.push({ cardKey: key, rating: r.rating });
    const prompt = nstr(card?.prompt);
    if (r.rating === "love" && prompt) loved.push(prompt);
  }
  const paragraph = interestParagraph({
    majors: strings((personal as Row | null)?.intended_majors),
    headline: nstr((profile as Row | null)?.headline),
    activities: ((Array.isArray(activities) ? activities : []) as Row[]).map((a) => ({
      name: nstr(a.name),
      position: nstr(a.position),
      category: nstr(a.category),
      description: nstr(a.description),
    })),
    lovedCards: loved,
    ...(extra ? { wouldLove: extra.wouldLove, idealCollege: extra.idealCollege, interestAreas: [...extra.interestAreas] } : {}),
  });
  return { ratings, paragraph };
}

// ---- The vector ----

export const interestHash = (model: string, paragraph: string) => createHash("sha256").update(`${model}\n${paragraph}`).digest("hex");

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** The student's interest vector: the cached one when the paragraph is unchanged, else embedded (and cached). */
export async function interestVector(deps: MatchLoadDeps, studentId: string, paragraph: string): Promise<number[] | null> {
  if (!paragraph) return null;
  const { svc, log } = deps;
  const hash = interestHash(deps.model, paragraph);
  if (svc) {
    const { data, error } = await svc.from(INTEREST_TABLE).select("content_hash, embedding").eq("student_id", studentId).maybeSingle();
    if (error) {
      if (!isSchemaMissing(error)) log.warn({ code: codeOf(error) }, "List match: the interest vector cache couldn't be read");
    } else if (data && (data as Row).content_hash === hash) {
      const v = parseVector((data as Row).embedding, deps.dim);
      if (v) return v;
    }
  }
  const save = async (v: number[]) => {
    if (!svc) return;
    try {
      const { error } = await svc
        .from(INTEREST_TABLE)
        .upsert({ student_id: studentId, content_hash: hash, model: deps.model, embedding: vectorText(v), updated_at: new Date().toISOString() }, { onConflict: "student_id" });
      if (error && !isSchemaMissing(error)) log.warn({ code: codeOf(error) }, "List match: the interest vector wasn't cached");
    } catch (err) {
      log.warn({ code: codeOf(err) }, "List match: the interest vector wasn't cached");
    }
  };
  // The embedding goes on after the deadline and is still cached, so the next run has it.
  const pending = deps.embed([paragraph]).then(([v]) => {
    if (!v || v.length !== deps.dim) throw new Error("embed: unexpected vector");
    void save(v);
    return v;
  });
  pending.catch((err: unknown) => log.warn({ code: codeOf(err) }, "List match: the interest paragraph couldn't be embedded"));
  return withDeadline(pending.catch(() => null), deps.deadlineMs ?? EMBED_DEADLINE_MS);
}

// ---- The schools ----

/**
 * Each candidate's known core feature values (unknown values are left out). Read from college_feature_values (one row
 * per source, 20261222000001) with the winner picked by lib/featurePrecedence.ts; until that table exists, from
 * college_core_features as before.
 */
async function readFeatures(db: Db, ids: string[], now: number, log: Log, crawlV2 = false): Promise<Map<string, FeatureValues>> {
  if (now >= perSourceMissingUntil) {
    try {
      return await readFeatureValues(db, ids, crawlV2);
    } catch (err) {
      if (!isSchemaMissing(err)) throw err;
      perSourceMissingUntil = now + PAUSE_MS;
      log.warn({ migration: FEATURE_VALUES_MIGRATION }, "List match: per-source feature values aren't there yet; reading college_core_features. Trying again in 5 minutes.");
    }
  }
  return readCoreFeatures(db, ids);
}

export const FEATURE_VALUES_MIGRATION = "20261222000001_college_feature_values";
let perSourceMissingUntil = 0;

/** Crawl v2's rows (20261229830001): read only for list builder v2. */
export const CRAWL_V2_SOURCE = "scraped_v2";

/**
 * Every college_feature_values row of these colleges for these keys (one per source). Throws on a read error (a
 * missing table included: the caller decides). Exported for list builder v2's own read (lib/listV2Load.ts). Crawl v2's
 * `scraped_v2` rows only with `crawlV2` (v1 lists never read them: review of PR #276, v1 users see no change).
 */
export async function readFeatureRows(db: Db, ids: string[], keys: readonly string[] = CORE_FEATURE_KEYS, crawlV2 = false): Promise<FeatureRow[]> {
  const rows: FeatureRow[] = [];
  // At most one row per (college, feature, source): colleges per read = the 1,000-row cap / (features x sources), 16
  // today. Up to FEATURE_READ_CONCURRENCY reads in flight (review of #268: they ran one after another).
  const perRead = Math.max(1, Math.floor(FEATURE_ROW_CAP / (keys.length * SOURCE_TYPES.length)));
  const parts = chunks(ids, perRead);
  for (let i = 0; i < parts.length; i += FEATURE_READ_CONCURRENCY) {
    const answers = await Promise.all(
      parts.slice(i, i + FEATURE_READ_CONCURRENCY).map((part) =>
        db
          .from("college_feature_values")
          .select("college_id, feature_key, source_type, source_year, value, extracted_at")
          .in("college_id", part)
          .in("feature_key", keys as string[])
          .limit(FEATURE_ROW_CAP)
      )
    );
    for (const { data, error } of answers) {
      if (error) throw error;
      for (const r of (data ?? []) as Row[]) {
        if (!isSourceType(r.source_type)) continue;
        // v1 lists never read crawl v2's values (review of PR #276: v1 users see no change).
        if (r.source_type === CRAWL_V2_SOURCE && !crawlV2) continue;
        const value = r.value == null ? null : Number(r.value);
        rows.push({
          collegeId: String(r.college_id),
          featureKey: String(r.feature_key),
          sourceType: r.source_type,
          sourceYear: r.source_year == null ? null : Number(r.source_year),
          value: value != null && Number.isFinite(value) ? value : null,
          extractedAt: String(r.extracted_at ?? ""),
        });
      }
    }
  }
  return rows;
}

async function readFeatureValues(db: Db, ids: string[], crawlV2: boolean): Promise<Map<string, FeatureValues>> {
  const rows = await readFeatureRows(db, ids, CORE_FEATURE_KEYS, crawlV2);
  const keys = new Set<string>(CORE_FEATURE_KEYS);
  const out = new Map<string, FeatureValues>();
  for (const [id, values] of pickAll(rows)) {
    const known: FeatureValues = {};
    for (const [k, v] of Object.entries(values)) if (keys.has(k)) known[k as CoreFeatureKey] = v;
    out.set(id, known);
  }
  return out;
}

/** The core features as v1 reads them (per-source values, else college_core_features). Exported for v2's fallback. */
export { readFeatures };

async function readCoreFeatures(db: Db, ids: string[]): Promise<Map<string, FeatureValues>> {
  const out = new Map<string, FeatureValues>();
  const keys = new Set<string>(CORE_FEATURE_KEYS);
  for (const part of chunks(ids, FEATURE_CHUNK)) {
    const { data, error } = await db
      .from("college_core_features")
      .select("college_id, feature_key, value")
      .in("college_id", part)
      .in("feature_key", CORE_FEATURE_KEYS)
      .limit(1000);
    if (error) throw error;
    for (const r of (data ?? []) as Row[]) {
      const key = String(r.feature_key);
      const value = r.value == null ? null : Number(r.value);
      if (!keys.has(key) || value == null || !Number.isFinite(value)) continue;
      const id = String(r.college_id);
      out.set(id, { ...(out.get(id) ?? {}), [key as CoreFeatureKey]: value });
    }
  }
  return out;
}

const PRIOR_WEIGHTS = Object.fromEntries(Object.entries(OPPORTUNITY_CATEGORIES).map(([key, c]) => [key, c.priorWeight]));

/** Each candidate's best-matching opportunities (match_college_opportunities, as the caller). */
async function readOpportunities(db: Db, ids: string[], vector: number[], topK: number = MATCH_CONFIG.topK, crawlV2 = false): Promise<Map<string, OpportunityHit[]>> {
  const out = new Map<string, OpportunityHit[]>();
  const embedding = vectorText(vector);
  // Under PostgREST's 1,000-row cap: topK rows a college.
  const perCall = topK === MATCH_CONFIG.topK ? OPPORTUNITY_CHUNK : Math.max(1, Math.min(OPPORTUNITY_CHUNK, Math.floor(1000 / topK)));
  for (const part of chunks(ids, perCall)) {
    const args = { p_college_ids: part, p_embedding: embedding, p_weights: PRIOR_WEIGHTS, p_top_k: topK };
    // p_crawl_v2 is sent only when on, so v1 lists call exactly what they called before 20261229830001. A database
    // without that file doesn't know the argument: v2 then reads v1's rows (there are no v2 rows without it).
    let { data, error } = await db.rpc("match_college_opportunities", crawlV2 ? { ...args, p_crawl_v2: true } : args);
    if (error && crawlV2 && (error.code === "PGRST202" || error.code === "42883")) ({ data, error } = await db.rpc("match_college_opportunities", args));
    if (error) throw error;
    for (const r of (data ?? []) as Row[]) {
      const id = String(r.college_id);
      out.set(id, [
        ...(out.get(id) ?? []),
        {
          id: String(r.opportunity_id),
          name: String(r.name ?? ""),
          category: String(r.category ?? ""),
          quote: nstr(r.quote),
          sourceUrl: nstr(r.source_url),
          similarity: Number(r.similarity),
          weighted: Number(r.weighted),
        },
      ]);
    }
  }
  return out;
}

// ---- One run ----

/**
 * The raw match data for each candidate that has any (lib/listMatch.ts finalizeMatch turns it into scores across
 * the list), or null when nothing could be read. Never throws.
 */
export async function loadListMatch(deps: MatchLoadDeps, studentId: string, collegeIds: string[]): Promise<Map<string, MatchInput> | null> {
  return (await loadListMatchRun(deps, studentId, collegeIds))?.inputs ?? null;
}

/**
 * One run's match data plus what produced it, for the learning log (lib/listLearning.ts `ImpressionRun.scoring`): the
 * student's weights, and each candidate's known feature values. Null when nothing could be read. Never throws.
 */
export type MatchRun = {
  inputs: Map<string, MatchInput>;
  weights: FeatureWeights;
  /** The core features the student rated a card for (statedFeatures): never replaced by learned weights. */
  stated: ReadonlySet<CoreFeatureKey>;
  values: ReadonlyMap<string, FeatureValues>;
};

/**
 * List builder v2's options (v1 never passes any, so v1 is unchanged):
 *   features: false     skip the core-feature read (v2 reads every attribute itself, counselor notes included)
 *   opportunityPick     "weighted": rank each school's opportunities by cosine x category weight and average the top 3
 *                       of THOSE (the spec), from the V2_OPPORTUNITY_CANDIDATES most similar; v1 ranks by cosine
 *   extraInterest       the form's free text (programs they'd love, ideal college, interest areas), added to the
 *                       interest paragraph (embedded in this process only)
 */
export type MatchRunOptions = {
  features?: boolean;
  opportunityPick?: "similarity" | "weighted";
  extraInterest?: { wouldLove: string | null; idealCollege: string | null; interestAreas: readonly string[] } | null;
};

/** How many of each school's most similar opportunities v2 re-ranks by weighted score (the RPC allows up to 20). */
export const V2_OPPORTUNITY_CANDIDATES = 10;

export async function loadListMatchRun(deps: MatchLoadDeps, studentId: string, collegeIds: string[], opts: MatchRunOptions = {}): Promise<MatchRun | null> {
  const { db, log } = deps;
  const now = deps.now?.() ?? Date.now();
  const ids = [...new Set(collegeIds)];
  if (ids.length === 0) return null;
  try {
    // The schools' features don't depend on the student: read them while the student's record is read.
    const features = opts.features === false || now < pausedUntil.features
      ? null
      : readFeatures(db, ids, now, log, deps.crawlV2 === true).catch((err: unknown) => {
          if (isSchemaMissing(err)) pause("features", now, log);
          else log.warn({ code: codeOf(err) }, "List match: core features couldn't be read");
          return null;
        });
    const student = await readStudent(deps, studentId, opts.extraInterest ?? null);
    const weights = studentWeights(student.ratings);
    const opportunities = now < pausedUntil.opportunities
      ? null
      : interestVector(deps, studentId, student.paragraph).then((vector) =>
          vector
            ? readOpportunities(db, ids, vector, opts.opportunityPick === "weighted" ? V2_OPPORTUNITY_CANDIDATES : MATCH_CONFIG.topK, deps.crawlV2 === true).catch((err: unknown) => {
                if (isSchemaMissing(err)) pause("opportunities", now, log);
                else log.warn({ code: codeOf(err) }, "List match: opportunities couldn't be read");
                return null;
              })
            : null
        );
    const [values, hits] = await Promise.all([features, opportunities]);
    // Without the feature read (v2), the card weights alone are still worth returning.
    if (!values && !hits && opts.features !== false) return null;

    const out = new Map<string, MatchInput>();
    for (const id of ids) {
      const core = values?.has(id) ? coreScore(weights, values.get(id)!) : null;
      const opp = hits?.has(id) ? (opts.opportunityPick === "weighted" ? opportunityRawWeighted(hits.get(id)!) : opportunityRaw(hits.get(id)!)) : { raw: null, top: [] };
      if (core == null && opp.raw == null) continue;
      out.set(id, { core, opportunityRaw: opp.raw, topOpportunities: opp.top });
    }
    return { inputs: out, weights, stated: statedFeatures(student.ratings), values: values ?? new Map() };
  } catch (err) {
    log.warn({ code: codeOf(err) }, "List match: scores couldn't be loaded; the list is ordered by odds");
    return null;
  }
}

/**
 * Production dependencies: the caller's client, the service client, and the in-process model. The model's library
 * is imported here, not at the top, so an instance with the flag off never loads it; if it can't be loaded at all,
 * every embed fails and the list is ranked by core features alone.
 */
export async function defaultMatchDeps(db: Db, log: Log): Promise<MatchLoadDeps> {
  const base = { db, svc: serviceClient(), log };
  try {
    const { embed, EMBEDDING_MODEL, EMBEDDING_DIM } = await import("./embeddings.js");
    return { ...base, embed, model: EMBEDDING_MODEL, dim: EMBEDDING_DIM };
  } catch (err) {
    log.warn({ code: codeOf(err) }, "List match: the embedding library couldn't be loaded; ranking by core features only");
    return { ...base, embed: () => Promise.reject(new Error("embedding library unavailable")), model: "unavailable", dim: 384 };
  }
}

// ---- Who gets v2 ----

export const LIST_MATCH_V2_MIGRATION = "20261222000005_profiles_list_match_v2";
let v2MissingUntil = 0;

/** Tests only. */
export function resetListMatchV2ForTest(): void {
  v2MissingUntil = 0;
}

/**
 * Whether this student's lists use list builder v2 (spec must-fix 5: a per-counselor switch, since every production
 * counselor is solo). True only when LIST_MATCH_ENABLED is on (the kill switch for all matching), AND the student's
 * own counselor (profiles.counselor_id) has `list_match_v2` set by hand, AND that counselor is approved (role
 * counselor with counselor_approved_at, the rule of lib/access.ts). False on any read error, and while the column is
 * missing (one warning, then not asked for 5 minutes). Never throws. Read with the service client: the flag is ours,
 * not the caller's, and a collaborator's run follows the student's own counselor.
 */
export async function listMatchV2For(svc: Pick<SupabaseClient, "from"> | null, studentId: string, log: Log, now: number = Date.now()): Promise<boolean> {
  return (await listMatchV2State(svc, studentId, log, now)) === true;
}

/**
 * listMatchV2For, telling "not v2" (false) from "couldn't be read" (null). For hiding labels (lib/listV2Labels.ts):
 * the lists fall back to v1 on a failed read, but a label must not show because of one.
 */
export async function listMatchV2State(svc: Pick<SupabaseClient, "from"> | null, studentId: string, log: Log, now: number = Date.now()): Promise<boolean | null> {
  return v2Switch(svc, log, now, async (db) => {
    const student = await db.from("profiles").select("counselor_id").eq("id", studentId).maybeSingle();
    if (student.error) throw student.error;
    return nstr((student.data as Row | null)?.counselor_id);
  });
}

/**
 * The same switch for the signed-in user, for GET /auth/me's `listMatchV2` (so the app can show v2-only screens): a
 * student gets what their lists use (listMatchV2For: their own counselor's flag); a counselor gets their own flag (the
 * one their students' lists follow), under the same rules (LIST_MATCH_ENABLED on, list_match_v2 set, approved). Anyone
 * else (a parent) false. Same failure rules as listMatchV2For: false on any read error, never throws.
 */
export async function listMatchV2ForUser(
  svc: Pick<SupabaseClient, "from"> | null,
  user: { id: string; role: string },
  log: Log,
  now: number = Date.now()
): Promise<boolean> {
  if (user.role === "student") return listMatchV2For(svc, user.id, log, now);
  if (user.role === "counselor") return (await v2Switch(svc, log, now, async () => user.id)) === true;
  return false;
}

/** Reads one counselor's v2 switch (the counselor id from `counselorOf`); the shared rules of listMatchV2For. Null: a read failed. */
async function v2Switch(
  svc: Pick<SupabaseClient, "from"> | null,
  log: Log,
  now: number,
  counselorOf: (db: Pick<SupabaseClient, "from">) => Promise<string | null>
): Promise<boolean | null> {
  if (!listMatchEnabled() || !svc || now < v2MissingUntil) return false;
  try {
    const counselorId = await counselorOf(svc);
    if (!counselorId) return false;
    const c = await svc.from("profiles").select("role, counselor_approved_at, list_match_v2").eq("id", counselorId).maybeSingle();
    if (c.error) throw c.error;
    const row = c.data as Row | null;
    return !!row && row.list_match_v2 === true && row.role === "counselor" && row.counselor_approved_at != null;
  } catch (err) {
    if (codeOf(err) === "42703" || codeOf(err) === "PGRST204" || isSchemaMissing(err)) {
      v2MissingUntil = now + PAUSE_MS;
      log.warn({ migration: LIST_MATCH_V2_MIGRATION }, "List match v2 is off for everyone: its database update isn't applied. Trying again in 5 minutes.");
      return false;
    }
    log.warn({ code: codeOf(err) }, "List match v2: the switch couldn't be read; using v1");
    return null;
  }
}
