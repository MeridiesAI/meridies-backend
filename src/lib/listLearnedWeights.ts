/**
 * List builder v2 learning (spec docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Learning" and the review's
 * "Learning gate"): weights that move slowly from the hand-set priors toward what counselors actually keep and remove.
 * lib/listLearning.ts logs the inputs; this file learns from them (offline) and serves the result (one read per Build).
 *
 *   Levels   prior (PRIOR_WEIGHTS, hand-set, now) -> global (at least 10 counselors with at least 50 usable choices
 *            each; everyone's lists) -> per-counselor (that counselor alone has at least 50; only their lists, fitted
 *            with the global weights, when there are any, as their prior)
 *   Model    logistic regression on kept (added / recommended) versus removed, inputs = each school's logged attribute
 *            values centred at 0.5 (unknown = 0, so it carries no evidence), pure TypeScript
 *   Guards   shrinkage n/(n+k), k = 50 · one counselor one vote (each counselor's choices sum to the same weight) ·
 *            per-feature evidence (a feature known on fewer than 30 choices keeps its prior, and its own count shrinks
 *            it) · cap ±0.2 from the hand-set prior · time decay (half-life 180 days) · position bias (a keep at the top
 *            counts less) · student first (applyLearned only replaces weights the student left at the default)
 *   Skipped  impressions whose scoring_version isn't learnable (isLearnableScoringVersion: "+private" never), versions
 *            outside LEARNING_CONFIG.learnableVersionPrefixes, choices not linked to an impression, and any student whose
 *            counselor or counselor's firm has exclude_from_learning (or can't be read)
 *
 * Numbers in LEARNING_CONFIG (lib/listContract.ts). Stored in list_learned_weights (20261229500001, service role
 * only). Applied only with env LIST_LEARNED_WEIGHTS=true; with no stored row (gate unmet) nothing changes either way.
 * Nothing here reads a private answer: impression rows never carry one (lib/listPrivacy.ts), and net cost is never
 * logged (UNLOGGED_ATTRIBUTES), so it is never learned.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { env } from "../env.js";
import { isSchemaMissing } from "./axis/failsafe.js";
import { CORE_FEATURE_KEYS, CORE_FEATURES, LEARNING_CONFIG, type FeaturePolarity } from "./listContract.js";
import { assertNoSensitive } from "./listPrivacy.js";
import { studentWeights } from "./listMatch.js";
import type { MatchRun } from "./listMatchLoad.js";
import { isLearnableScoringVersion, scoringVersionV2, UNLOGGED_ATTRIBUTES, usesPrivateIncome, v2Weights, type V2Key, type V2Student } from "./listV2Score.js";

type Row = Record<string, unknown>;
type Svc = Pick<SupabaseClient, "from">;
type Log = { warn(obj: unknown, msg?: string): void };
type Config = typeof LEARNING_CONFIG;

export const LEARNED_WEIGHTS_MIGRATION = "20261229500001_list_learned_weights";

// ---- What can be learned ----

/** The v2 parameters learning may move: the ten core features and the official ones that are logged (never net cost). */
export const LEARNABLE_KEYS: readonly string[] = [...CORE_FEATURE_KEYS, "graduation", "career_outcomes", "program_quality"];

export function polarityOf(key: string): FeaturePolarity {
  return (CORE_FEATURES as Record<string, { polarity: FeaturePolarity }>)[key]?.polarity ?? "universal";
}

/** The hand-set prior: what a student with no form gets (lib/listMatch.ts UNIVERSAL_DEFAULT_WEIGHT, taste 0). */
export const PRIOR_WEIGHTS: Readonly<Record<string, number>> = Object.fromEntries(
  LEARNABLE_KEYS.map((k) => [k, polarityOf(k) === "universal" ? 0.5 : 0])
);

/** A universal weight stays 0..1 (it can only help a match); a taste weight -1..1. */
const rangeOf = (key: string): [number, number] => (polarityOf(key) === "universal" ? [0, 1] : [-1, 1]);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const known = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

export function isLearnableVersion(version: string | null | undefined, cfg: Config = LEARNING_CONFIG): boolean {
  return isLearnableScoringVersion(version) && cfg.learnableVersionPrefixes.some((p) => version!.startsWith(p));
}

// ---- Samples ----

/** One usable choice: a school shown on a learnable list, then kept or removed. */
export type Sample = {
  /** The student's primary counselor: whose vote it is, and whose per-counselor weights it feeds. */
  counselorId: string;
  attributes: Readonly<Record<string, number | null>>;
  kept: boolean;
  /** 1-based position in its band as shown; null when unknown (no discount). */
  position: number | null;
  ageDays: number;
};

/** A choice row as read from list_builder_choices (only rows linked to an impression are usable). */
export type ChoiceRow = { student_id: string; college_id: string; action: string; run_id: string | null; position: number | null; created_at: string };
/** An impression row as read from list_builder_impressions. */
export type ImpressionRow = { run_id: string; college_id: string; position: number; scoring_version: string | null; attributes: unknown };
/** Each student's primary counselor, already cleared of exclude_from_learning (absent = skip the student). */
export type CounselorOf = ReadonlyMap<string, string>;

/**
 * The usable samples (pure). The newest choice per (run, school) wins, so a school added then removed counts once, as
 * removed. Skips: no run, an impression that isn't learnable, a student without a cleared counselor, too old.
 */
export function samplesFrom(choices: readonly ChoiceRow[], impressions: readonly ImpressionRow[], counselorOf: CounselorOf, now: Date, cfg: Config = LEARNING_CONFIG): Sample[] {
  const shown = new Map<string, ImpressionRow>();
  for (const i of impressions) if (isLearnableVersion(i.scoring_version, cfg)) shown.set(`${i.run_id}|${i.college_id}`, i);
  const latest = new Map<string, ChoiceRow>();
  for (const c of choices) {
    if (!c.run_id) continue;
    const key = `${c.run_id}|${c.college_id}|${c.student_id}`;
    const prev = latest.get(key);
    if (!prev || Date.parse(c.created_at) >= Date.parse(prev.created_at)) latest.set(key, c);
  }
  const out: Sample[] = [];
  for (const c of latest.values()) {
    const imp = shown.get(`${c.run_id}|${c.college_id}`);
    const counselorId = counselorOf.get(c.student_id);
    if (!imp || !counselorId) continue;
    if (c.action !== "added" && c.action !== "recommended" && c.action !== "removed") continue;
    const ageDays = (now.getTime() - Date.parse(c.created_at)) / 86_400_000;
    if (!(ageDays <= cfg.maxAgeDays)) continue;
    const raw = imp.attributes && typeof imp.attributes === "object" && !Array.isArray(imp.attributes) ? (imp.attributes as Row) : {};
    const attributes: Record<string, number | null> = {};
    for (const k of LEARNABLE_KEYS) attributes[k] = known(raw[k]) ? clamp(raw[k] as number, 0, 1) : null;
    out.push({ counselorId, attributes, kept: c.action !== "removed", position: c.position ?? imp.position ?? null, ageDays: Math.max(0, ageDays) });
  }
  return out;
}

/**
 * Each sample's weight: time decay, times the position discount on a keep; then scaled so every counselor's samples
 * sum to 1 (one counselor, one vote, whatever their volume).
 */
export function sampleWeights(samples: readonly Sample[], cfg: Config = LEARNING_CONFIG): number[] {
  const raw = samples.map((s) => {
    const decay = Math.pow(0.5, s.ageDays / cfg.halfLifeDays);
    const pos = s.kept && s.position != null && s.position >= 1 ? 1 / (1 + cfg.positionBiasAlpha / s.position) : 1;
    return decay * pos;
  });
  const total = new Map<string, number>();
  samples.forEach((s, i) => total.set(s.counselorId, (total.get(s.counselorId) ?? 0) + raw[i]!));
  return samples.map((s, i) => {
    const t = total.get(s.counselorId)!;
    return t > 0 ? raw[i]! / t : 0;
  });
}

// ---- The model ----

export type Fit = { intercept: number; coef: Record<string, number>; evidence: Record<string, number> };

/**
 * Weighted logistic regression, kept = 1, on the attributes centred at 0.5 (unknown = 0: no pull either way, so a
 * coefficient moves only on samples that know its feature). Deterministic full-batch gradient descent.
 */
export function fitLogistic(samples: readonly Sample[], weights: readonly number[], cfg: Config = LEARNING_CONFIG): Fit {
  const keys = LEARNABLE_KEYS;
  const X = samples.map((s) => keys.map((k) => (s.attributes[k] == null ? 0 : (s.attributes[k] as number) - 0.5)));
  const y = samples.map((s) => (s.kept ? 1 : 0));
  const W = weights.reduce((a, b) => a + b, 0);
  const coef = keys.map(() => 0);
  let b0 = 0;
  if (W > 0) {
    for (let it = 0; it < cfg.fit.iterations; it++) {
      const g = keys.map(() => 0);
      let g0 = 0;
      for (let i = 0; i < X.length; i++) {
        const xi = X[i]!;
        let z = b0;
        for (let j = 0; j < keys.length; j++) z += coef[j]! * xi[j]!;
        const err = (1 / (1 + Math.exp(-z)) - y[i]!) * (weights[i]! / W);
        g0 += err;
        for (let j = 0; j < keys.length; j++) g[j]! += err * xi[j]!;
      }
      b0 -= cfg.fit.learningRate * g0;
      for (let j = 0; j < keys.length; j++) coef[j]! -= cfg.fit.learningRate * (g[j]! + cfg.fit.l2 * coef[j]!);
    }
  }
  const evidence: Record<string, number> = {};
  keys.forEach((k) => (evidence[k] = samples.filter((s) => s.attributes[k] != null).length));
  return { intercept: b0, coef: Object.fromEntries(keys.map((k, j) => [k, coef[j]!])), evidence };
}

/**
 * Turns a fit into weights. For each feature with enough evidence: target = prior + tanh(coef / coefScale), held to
 * the feature's range; moved by share = min(n/(n+k), evidence/(evidence+k)); then held within ±maxDeltaFromPrior of
 * the HAND-SET prior (whatever `prior` this level started from). Only moved features are returned.
 */
export function learnedFromFit(fit: Fit, prior: Readonly<Record<string, number>>, n: number, cfg: Config = LEARNING_CONFIG): Record<string, number> {
  const k = cfg.shrinkageK;
  const levelShare = n / (n + k);
  const out: Record<string, number> = {};
  for (const key of LEARNABLE_KEYS) {
    const ev = fit.evidence[key] ?? 0;
    const p = prior[key] ?? PRIOR_WEIGHTS[key]!;
    const [lo, hi] = rangeOf(key);
    let w = p;
    if (ev >= cfg.minEvidencePerFeature) {
      const target = clamp(p + Math.tanh((fit.coef[key] ?? 0) / cfg.coefScale), lo, hi);
      const share = Math.min(levelShare, ev / (ev + k));
      w = p + share * (target - p);
    }
    const hand = PRIOR_WEIGHTS[key]!;
    w = clamp(clamp(w, hand - cfg.maxDeltaFromPrior, hand + cfg.maxDeltaFromPrior), lo, hi);
    if (Math.abs(w - hand) > 1e-6) out[key] = round4(w);
  }
  return out;
}

export type LearnedLevel = { weights: Record<string, number>; evidence: Record<string, number>; n: number; share: number };
export type LearnResult = { global: LearnedLevel | null; counselors: Map<string, LearnedLevel>; qualifying: number; samples: number };

/** Every level from the samples (pure). A gate unmet leaves that level out, and nothing is stored for it. */
export function learnAll(samples: readonly Sample[], cfg: Config = LEARNING_CONFIG): LearnResult {
  const byCounselor = new Map<string, Sample[]>();
  for (const s of samples) byCounselor.set(s.counselorId, [...(byCounselor.get(s.counselorId) ?? []), s]);
  const qualifyingIds = [...byCounselor].filter(([, xs]) => xs.length >= cfg.globalGate.minChoicesPerCounselor).map(([id]) => id);

  let global: LearnedLevel | null = null;
  if (qualifyingIds.length >= cfg.globalGate.minCounselors) {
    const pool = qualifyingIds.flatMap((id) => byCounselor.get(id)!);
    const fit = fitLogistic(pool, sampleWeights(pool, cfg), cfg);
    const n = qualifyingIds.length;
    global = { weights: learnedFromFit(fit, PRIOR_WEIGHTS, n, cfg), evidence: fit.evidence, n, share: round4(n / (n + cfg.shrinkageK)) };
  }

  const counselors = new Map<string, LearnedLevel>();
  const base = { ...PRIOR_WEIGHTS, ...(global?.weights ?? {}) };
  for (const [id, xs] of byCounselor) {
    if (xs.length < cfg.perCounselor.minChoices) continue;
    const fit = fitLogistic(xs, sampleWeights(xs, cfg), cfg);
    const n = xs.length;
    const weights = learnedFromFit(fit, base, n, cfg);
    counselors.set(id, { weights, evidence: fit.evidence, n, share: round4(n / (n + cfg.shrinkageK)) });
  }
  return { global, counselors, qualifying: qualifyingIds.length, samples: samples.length };
}

// ---- Student first ----

/**
 * The student's weights with learned ones in place of those the student left at the default (`defaults`: what the
 * same student would get with no card sort / form). "Left at the default" means no rated card maps to the parameter
 * (`stated`, from statedFeatures), NOT that the value happens to equal the default: card ratings are centred on the
 * student's own average, so a card the student did rate can land exactly on the default (all cards rated the same,
 * a card at their average, two cards that cancel) and is still the student's own say. A stated parameter is never
 * touched; a universal parameter whose default is 0 (career and program quality without a mapped major: no data to
 * score) stays 0.
 */
export function applyLearned<T extends Record<string, number>>(
  weights: T,
  defaults: Readonly<Record<string, number>>,
  learned: Readonly<Record<string, number>>,
  stated: ReadonlySet<string>
): { weights: T; applied: string[] } {
  const out = { ...weights } as Record<string, number>;
  const applied: string[] = [];
  for (const [key, w] of Object.entries(learned)) {
    if (!known(w) || !(key in out) || !(key in defaults) || !LEARNABLE_KEYS.includes(key)) continue;
    if (stated.has(key)) continue;
    const def = defaults[key]!;
    // Belt and braces: a value off its default came from somewhere other than the defaults; leave it.
    if (Math.abs(out[key]! - def) > 1e-9) continue;
    if (polarityOf(key) === "universal" && def === 0) continue;
    const [lo, hi] = rangeOf(key);
    const v = clamp(w, lo, hi);
    if (Math.abs(v - out[key]!) > 1e-9) {
      out[key] = v;
      applied.push(key);
    }
  }
  return { weights: out as T, applied };
}

/**
 * One v2 run's weights (POST /colleges/list-builder): the student's own (card sort, or the no-form defaults), learned
 * weights for what they didn't state, the logged weights (never net cost), and the impression rows' scoring version
 * ("+learned" only when a learned weight actually changed something; "+private" always last). `match` null (nothing
 * could be read, so what the student stated is unknown) uses no learned weight.
 */
export function v2RunWeights(o: {
  match: Pick<MatchRun, "weights" | "stated"> | null;
  student: V2Student;
  learned: Learned | null;
}): { weights: Record<V2Key, number>; loggedWeights: Record<string, number>; applied: string[]; version: string } {
  const own = v2Weights(o.match?.weights ?? studentWeights([]), o.student);
  const withLearned = o.learned && o.match ? applyLearned(own, v2Weights(studentWeights([]), o.student), o.learned.weights, o.match.stated) : null;
  const weights = withLearned?.weights ?? own;
  const applied = withLearned?.applied ?? [];
  // What is logged is scored WITHOUT the unlogged parameters (net cost), so a logged score, the logged weights and
  // the other logged attributes can't be solved for the net cost and so the student's income range (review of #269).
  const loggedWeights = Object.fromEntries(Object.entries(weights).filter(([k]) => !UNLOGGED_ATTRIBUTES.has(k)));
  const version = scoringVersionV2({ learned: applied.length > 0, privateIncome: usesPrivateIncome(o.student) });
  return { weights, loggedWeights, applied, version };
}

// ---- The offline job: read, learn, store ----

const PAGE = 1000;
const ID_CHUNK = 100;
const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

async function pageAll(q: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await q(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/**
 * Each student's primary counselor, leaving out any whose counselor isn't an approved counselor, or whose counselor or
 * counselor's firm is excluded or unreadable.
 */
export async function clearedCounselors(svc: Svc, studentIds: string[]): Promise<Map<string, string>> {
  const counselorOf = new Map<string, string>();
  for (const part of chunks(studentIds, ID_CHUNK)) {
    const { data, error } = await svc.from("profiles").select("id, counselor_id").in("id", part);
    if (error) throw error;
    for (const r of (data ?? []) as Row[]) if (typeof r.counselor_id === "string") counselorOf.set(String(r.id), r.counselor_id);
  }
  const ok = new Set<string>();
  const firmOf = new Map<string, string>();
  for (const part of chunks([...new Set(counselorOf.values())], ID_CHUNK)) {
    const { data, error } = await svc.from("profiles").select("id, role, counselor_approved_at, firm_id, exclude_from_learning").in("id", part);
    if (error) throw error;
    for (const r of (data ?? []) as Row[]) {
      // Only an approved counselor (lib/access.ts's rule, read here directly) who isn't excluded.
      if (r.exclude_from_learning !== false || r.role !== "counselor" || r.counselor_approved_at == null) continue;
      ok.add(String(r.id));
      if (typeof r.firm_id === "string") firmOf.set(String(r.id), r.firm_id);
    }
  }
  const firmOk = new Set<string>();
  for (const part of chunks([...new Set(firmOf.values())], ID_CHUNK)) {
    const { data, error } = await svc.from("firms").select("id, exclude_from_learning").in("id", part);
    if (error) throw error;
    for (const r of (data ?? []) as Row[]) if (r.exclude_from_learning === false) firmOk.add(String(r.id));
  }
  const out = new Map<string, string>();
  for (const [student, counselor] of counselorOf) {
    if (!ok.has(counselor)) continue;
    const firm = firmOf.get(counselor);
    if (firm && !firmOk.has(firm)) continue;
    out.set(student, counselor);
  }
  return out;
}

/** Reads every usable choice (service client) and learns. Throws on a read error: the job then stores nothing. */
export async function computeLearnedWeights(svc: Svc, now: Date = new Date(), cfg: Config = LEARNING_CONFIG): Promise<LearnResult> {
  const since = new Date(now.getTime() - cfg.maxAgeDays * 86_400_000).toISOString();
  const choices = (await pageAll((from, to) =>
    svc
      .from("list_builder_choices")
      .select("id, student_id, college_id, action, run_id, position, created_at")
      .not("run_id", "is", null)
      .gte("created_at", since)
      .order("id")
      .range(from, to)
  )) as unknown as ChoiceRow[];
  const runIds = [...new Set(choices.map((c) => c.run_id).filter((r): r is string => !!r))];
  const impressions: ImpressionRow[] = [];
  for (const part of chunks(runIds, ID_CHUNK)) {
    const rows = await pageAll((from, to) =>
      svc.from("list_builder_impressions").select("id, run_id, college_id, position, scoring_version, attributes").in("run_id", part).order("id").range(from, to)
    );
    impressions.push(...(rows as unknown as ImpressionRow[]));
  }
  const counselorOf = await clearedCounselors(svc, [...new Set(choices.map((c) => c.student_id))]);
  return learnAll(samplesFrom(choices, impressions, counselorOf, now, cfg), cfg);
}

/** The rows the job stores (pure): one global row when its gate was met, one per counselor who met theirs. */
export function learnedRows(result: LearnResult, batchId: string, cfg: Config = LEARNING_CONFIG): Row[] {
  const row = (scope: "global" | "counselor", counselorId: string | null, l: LearnedLevel): Row => ({
    batch_id: batchId,
    scope,
    counselor_id: counselorId,
    weights: l.weights,
    evidence: l.evidence,
    n: l.n,
    share: l.share,
    config_version: cfg.version,
  });
  const rows = [
    ...(result.global ? [row("global", null, result.global)] : []),
    ...[...result.counselors].map(([id, l]) => row("counselor", id, l)),
  ];
  assertNoSensitive(rows, "list_learned_weights");
  return rows;
}

/**
 * Replaces what is stored: inserts this batch, then deletes every other batch. A gate no longer met loses its row, so
 * with nothing met nothing is stored and lists use the priors.
 */
export async function storeLearnedWeights(svc: Svc, result: LearnResult, cfg: Config = LEARNING_CONFIG): Promise<{ batchId: string; rows: number }> {
  const batchId = randomUUID();
  const rows = learnedRows(result, batchId, cfg);
  if (rows.length) {
    const { error } = await svc.from("list_learned_weights").insert(rows);
    if (error) throw error;
  }
  const { error } = await svc.from("list_learned_weights").delete().neq("batch_id", batchId);
  if (error) throw error;
  return { batchId, rows: rows.length };
}

// ---- The read path (POST /colleges/list-builder, v2 only) ----

export const learnedWeightsEnabled = () => env.LIST_LEARNED_WEIGHTS === "true";

const PAUSE_MS = 5 * 60_000;
let missingUntil = 0;
/** Tests only. */
export function resetLearnedWeightsForTest(): void {
  missingUntil = 0;
}

export type Learned = { level: "counselor" | "global"; weights: Record<string, number> };

/**
 * The learned weights for this student's lists: their primary counselor's own row, else the global row, else null.
 * Null when LIST_LEARNED_WEIGHTS isn't "true", with no service client, or on any error (logged by code only; a missing
 * table is quiet for 5 minutes). Never throws.
 */
export async function loadLearnedWeights(svc: Svc | null, studentId: string, log: Log, now: number = Date.now()): Promise<Learned | null> {
  if (!learnedWeightsEnabled() || !svc || now < missingUntil) return null;
  try {
    const student = await svc.from("profiles").select("counselor_id").eq("id", studentId).maybeSingle();
    if (student.error) throw student.error;
    const counselorId = (student.data as Row | null)?.counselor_id;
    let q = svc.from("list_learned_weights").select("scope, counselor_id, weights, config_version, computed_at");
    q = typeof counselorId === "string" ? q.or(`scope.eq.global,counselor_id.eq.${counselorId}`) : q.eq("scope", "global");
    const { data, error } = await q.order("computed_at", { ascending: false }).limit(10);
    if (error) throw error;
    const rows = ((data ?? []) as Row[]).filter((r) => r.config_version === LEARNING_CONFIG.version);
    const pick = rows.find((r) => r.scope === "counselor" && r.counselor_id === counselorId) ?? rows.find((r) => r.scope === "global");
    if (!pick || !pick.weights || typeof pick.weights !== "object") return null;
    const weights: Record<string, number> = {};
    for (const [k, v] of Object.entries(pick.weights as Row)) if (LEARNABLE_KEYS.includes(k) && known(v)) weights[k] = v;
    return Object.keys(weights).length ? { level: pick.scope === "counselor" ? "counselor" : "global", weights } : null;
  } catch (err) {
    if (isSchemaMissing(err)) {
      missingUntil = now + PAUSE_MS;
      log.warn({ migration: LEARNED_WEIGHTS_MIGRATION }, "Learned list weights aren't read: their database update isn't applied. Trying again in 5 minutes.");
    } else {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "unknown";
      log.warn({ code }, "Learned list weights couldn't be read; the priors are used");
    }
    return null;
  }
}
