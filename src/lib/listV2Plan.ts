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
 */

import type { FeatureWeights } from "./listMatch.js";
import type { ListPreferences } from "./listV2Form.js";
import {
  loggedAttributes,
  netPriceFor,
  percentileRank,
  scoreV2,
  SCORING_VERSION_V2,
  SCORING_VERSION_V2_FORM,
  SCORING_VERSION_V2_FORM_PRIVATE,
  SCORING_VERSION_V2_PRIVATE,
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
};

export type V2Plan = {
  path: "form" | "cards";
  weights: Record<string, number>;
  loggedWeights: Record<string, number>;
  version: string;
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
  const weights: Record<string, number> = prefs ? v2FormWeights(prefs) : v2Weights(input.cardWeights, student);
  const loggedWeights = Object.fromEntries(Object.entries(weights).filter(([k]) => !UNLOGGED_ATTRIBUTES.has(k)));
  const isPrivate = usesPrivateIncome(student) || (prefs?.usesPrivateSupport ?? false);
  const version = prefs ? (isPrivate ? SCORING_VERSION_V2_FORM_PRIVATE : SCORING_VERSION_V2_FORM) : isPrivate ? SCORING_VERSION_V2_PRIVATE : SCORING_VERSION_V2;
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
  return { path, weights, loggedWeights, version, score, values: () => values, loggedMatch: () => logged, loggedAttributes: () => attributes };
}
