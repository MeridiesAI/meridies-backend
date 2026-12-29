/**
 * List builder v2's scoring wiring, shared by POST /colleges/list-builder and the offline evals (evals/list), so the two
 * can't drift. Pure: the loader (lib/listV2Load.ts) reads, lib/listV2.ts builds the list with `score`.
 *
 *   form path   the student has form answers: the 17 parameters (lib/listV2Params.ts), weights from
 *               lib/listV2Form.ts, values from listV2Score.ts v2FormValues
 *   card path   no form: phase 2's scoring (card-sort weights + official parameters + program availability)
 *
 * Both: what is LOGGED is scored without the private parameters (net cost, support services), so a logged score, the
 * logged weights and the logged attributes can't be solved for the income range or the services picked (review of
 * #269). The shown list still follows the full score; when a private answer shaped it, the version ends "+private" and
 * learning skips the run.
 *
 * Learned weights (lib/listLearnedWeights.ts; env LIST_LEARNED_WEIGHTS and a stored row, else `learned` is null) are
 * applied HERE, on the CARD path only, student first: applyLearned replaces only a core feature the student did not
 * state (every core feature a rated card maps to is stated: statedFeatures; `cardStated` null = not readable, so no
 * learning). They reach the full score, the logged score and the logged weights; the version gains "+learned" only when
 * one actually changed a weight ("+private" stays last).
 * Form runs ("v2-form-…") never use them (decided 2026-12-29, confirmed by Elvin): the weights are learned from card-sort
 * runs only ("v2-cards-", LEARNING_CONFIG.learnableVersionPrefixes), and card features mean something else than the
 * form's 17 parameters, so a form run is scored on its answers and the review's defaults alone. Form-run learning, with
 * its own learned rows, is a later step.
 */

import { applyLearned, type Learned } from "./listLearnedWeights.js";
import { studentWeights, type FeatureWeights } from "./listMatch.js";
import type { ListPreferences } from "./listV2Form.js";
import {
  loggedAttributes,
  netPriceFor,
  percentileRank,
  scoreV2,
  scoringVersionV2,
  UNLOGGED_ATTRIBUTES,
  usesPrivateIncome,
  v2FormValues,
  v2FormWeights,
  v2Values,
  v2Weights,
  type V2Opportunity,
  type V2School,
  type V2Student,
} from "./listV2Score.js";
import type { MatchScore } from "./listMatch.js";

/**
 * The logged attribute holding the published-average net cost (percentile across the list, inverted). Not `net_price`
 * (the student's own range, never logged): it is the same with or without a private income range.
 */
export const AVG_NET_PRICE_KEY = "net_price_avg";

export type V2PlanInput = {
  student: V2Student;
  schools: ReadonlyMap<string, V2School>;
  /** The card sort's weights (studentWeights), used only on the card path. */
  cardWeights: FeatureWeights;
  prefs: ListPreferences | null;
  opportunities: ReadonlyMap<string, V2Opportunity>;
  /**
   * Card path: the core features a rated card maps to (MatchRun.stated, statedFeatures), never replaced by a learned
   * weight. Null or absent = what the student stated is unknown (nothing could be read), so no learned weight is used.
   */
  cardStated?: ReadonlySet<string> | null;
  /**
   * Stored learned weights (loadLearnedWeights); null or absent = none (flag off, no row, or a read error). Used on the
   * card path only: a form run (prefs set) ignores them.
   */
  learned?: Learned | null;
};

export type V2Plan = {
  path: "form" | "cards";
  weights: Record<string, number>;
  loggedWeights: Record<string, number>;
  version: string;
  /** The parameters a learned weight replaced (empty when none did, or there were none). */
  applied: string[];
  /** Scores `ids` (the list's schools, so percentiles are this list's); remembers the values for `values` / `logged`. */
  score: (ids: string[]) => ReadonlyMap<string, MatchScore>;
  /** The last scored list's parameter values per school (oriented 0-1; unknown absent). */
  values: () => Map<string, Record<string, number | undefined>>;
  /** The last scored list's logged scores (without the private parameters). */
  loggedMatch: () => ReadonlyMap<string, MatchScore>;
  /** The last scored list's logged attributes per school (never a private one). */
  loggedAttributes: () => Map<string, Record<string, number>>;
};

export function planV2Scoring(input: V2PlanInput): V2Plan {
  const { student, schools, prefs, opportunities } = input;
  const path = prefs ? "form" : "cards";
  const own: Record<string, number> = prefs ? v2FormWeights(prefs) : v2Weights(input.cardWeights, student);
  // Card path only (form runs ignore card-learned weights, see the header). Student first: learned weights only for what
  // the student didn't state, against what the same student would get with no answers at all (applyLearned also leaves
  // any value off its default alone).
  const withLearned =
    !input.learned || prefs || !input.cardStated
      ? null
      : applyLearned(own, v2Weights(studentWeights([]), student), input.learned.weights, input.cardStated);
  const weights = withLearned?.weights ?? own;
  const applied = withLearned?.applied ?? [];
  const loggedWeights = Object.fromEntries(Object.entries(weights).filter(([k]) => !UNLOGGED_ATTRIBUTES.has(k)));
  const version = scoringVersionV2({ path, learned: applied.length > 0, privateIncome: usesPrivateIncome(student), privateSupport: prefs?.usesPrivateSupport ?? false });
  let values = new Map<string, Record<string, number | undefined>>();
  let attributes = new Map<string, Record<string, number>>();
  let logged: ReadonlyMap<string, MatchScore> = new Map();
  const score = (ids: string[]) => {
    const list = ids.map((id) => schools.get(id)).filter((s): s is V2School => !!s);
    if (prefs) {
      const fv = v2FormValues(student, prefs, list);
      values = fv.params as Map<string, Record<string, number | undefined>>;
      attributes = new Map([...fv.attributes].map(([id, a]) => [id, loggedAttributes(a)]));
    } else {
      values = v2Values(student, list) as Map<string, Record<string, number | undefined>>;
      attributes = new Map([...values].map(([id, v]) => [id, loggedAttributes(v)]));
    }
    // The published-average net cost (review nit): the school's average net price, never the student's income range,
    // as a percentile across this list, inverted (1 = cheapest), so learning has a cost signal without the range.
    const avg = percentileRank(new Map(list.map((sc) => [sc.collegeId, netPriceFor({ ...student, incomeBand: null }, sc)])));
    for (const [id, pct] of avg) attributes.set(id, { ...(attributes.get(id) ?? {}), [AVG_NET_PRICE_KEY]: Math.round((1 - pct) * 10_000) / 10_000 });
    logged = scoreV2(loggedWeights, values, opportunities, ids);
    return scoreV2(weights, values, opportunities, ids);
  };
  return { path, weights, loggedWeights, version, applied, score, values: () => values, loggedMatch: () => logged, loggedAttributes: () => attributes };
}
