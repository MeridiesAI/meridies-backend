/**
 * The automatic checks, each pass / fail / n/a per persona. A check re-derives what the spec says from the fixture's
 * raw data (it does not call the code it checks for the answer), then compares with what the pipeline produced.
 *
 * To add a check: append to CHECKS. `expectedFail(persona)` returns a reason when a known gap makes the check fail for
 * that persona today; the run then reports "expected fail" (or "unexpected pass": remove the marker) and does not
 * fail. Only hard failures without that marker make `npm run eval:list` exit non-zero.
 */

import { AID_FLOOR, DIVERSE_MAX, fieldFor, milesBetween, sizeLabel, type ListPick } from "../../src/lib/collegesV10.js";
import { majorToCips } from "../../src/lib/cipMatch.js";
import { CORE_FEATURE_KEYS } from "../../src/lib/listContract.js";
import { findSensitive } from "../../src/lib/listPrivacy.js";
import { BAND_QUOTA, RELAX_ORDER_V2 } from "../../src/lib/listV2.js";
import { INCOME_BAND_KEYS, SCORING_VERSION_V2_PRIVATE, v2Values } from "../../src/lib/listV2Score.js";
import { schoolById, type FixtureSchool } from "./fixture.js";
import type { Persona } from "./personas.js";
import { displayOrder, FITS, runV2, toV2School, type V2Run } from "./pipeline.js";

export type Status = "pass" | "fail" | "na";
export type Outcome = { status: Status; detail?: string };
export type CheckCtx = { persona: Persona; catalog: readonly FixtureSchool[]; run: V2Run };
export type Check = {
  id: string;
  label: string;
  run: (ctx: CheckCtx) => Outcome;
  /** A known gap: the reason this check is expected to fail for this persona today, else null. */
  expectedFail?: (persona: Persona) => string | null;
};

const pass = (detail?: string): Outcome => ({ status: "pass", detail });
const fail = (detail: string): Outcome => ({ status: "fail", detail });
const na = (detail?: string): Outcome => ({ status: "na", detail });
const names = (ids: string[], max = 4) => ids.slice(0, max).join(", ") + (ids.length > max ? `, +${ids.length - max} more` : "");

// ---- the spec's dealbreakers, written out again from the spec (not lib/listV2.ts) ----

type Verdict = boolean | null;
/**
 * The spec's relax order ("Changes after review"): preferences first, then majors, region just before budget, budget
 * last. Budget is the phase 3 form's; it isn't a dealbreaker in code yet (the budget check below is an expected fail).
 */
export const SPEC_RELAX_ORDER = ["Diversity", "Financial aid", "Location type", "School size", "Test optional", "Learning support", "Majors", "Region", "Budget"] as const;
type SpecConstraint = (typeof SPEC_RELAX_ORDER)[number];

function specTests(p: Persona): Partial<Record<SpecConstraint, (s: FixtureSchool) => Verdict>> {
  const c = p.criteria;
  const out: Partial<Record<SpecConstraint, (s: FixtureSchool) => Verdict>> = {};
  const majors = c.majors.slice(0, 3);
  const cips = [...new Set(majors.flatMap(majorToCips))];
  const unmappedFields = majors.filter((m) => majorToCips(m).length === 0 || cips.length === 0).map(fieldFor).filter((f) => f !== null);
  if (cips.length || unmappedFields.length) {
    out.Majors = (s) => {
      const r: Verdict[] = [];
      if (cips.length) r.push(s.programs == null ? null : cips.some((g) => g in s.programs!));
      if (unmappedFields.length) r.push(s.list.fields.length ? unmappedFields.some((f) => s.list.fields.includes(f!)) : null);
      return r.includes(true) ? true : r.includes(null) ? null : false;
    };
  }
  if (c.sizes.length) out["School size"] = (s) => (s.list.undergrads == null ? null : c.sizes.includes(sizeLabel(s.list.undergrads) ?? ""));
  if (c.settings.length) out["Location type"] = (s) => (s.list.setting == null ? null : c.settings.includes(s.list.setting));
  if (c.testOptional === "Yes") out["Test optional"] = (s) => (s.list.testPolicy == null ? null : ["optional", "blind"].includes(s.list.testPolicy));
  if (c.aid in AID_FLOOR) out["Financial aid"] = (s) => (s.list.needRating == null ? null : s.list.needRating >= AID_FLOOR[c.aid]!);
  if (c.diversity === "Yes") out.Diversity = (s) => (s.list.largestGroupPct == null ? null : s.list.largestGroupPct <= DIVERSE_MAX);
  if (c.origin) out.Region = (s) => Math.round(milesBetween(c.origin!, s.list)) <= c.miles;
  return out;
}

/** What the spec says the list must be: the relaxed constraints and, per kept school, the ones it is not verified on. */
export function specList(p: Persona, catalog: readonly FixtureSchool[]): { relaxed: SpecConstraint[]; kept: Map<string, string[]> } {
  const tests = specTests(p);
  const relaxed: SpecConstraint[] = [];
  for (;;) {
    const active = SPEC_RELAX_ORDER.filter((k) => tests[k] && !relaxed.includes(k));
    const kept = new Map<string, string[]>();
    for (const s of catalog) {
      const unknown: string[] = [];
      let ok = true;
      for (const k of active) {
        const v = tests[k]!(s);
        if (v === false) ok = false;
        if (v === null) unknown.push(k);
      }
      if (ok) kept.set(s.list.collegeId, unknown);
    }
    if (kept.size > 0 || active.length === 0) return { relaxed, kept };
    relaxed.push(active[0]!);
  }
}

/** The net price that applies to this student (the spec: a public school out of state is unknown). */
function netPrice(p: Persona, s: FixtureSchool, incomeBand: string | null): number | null {
  if (s.control === "public" && s.list.state !== p.homeState) return null;
  const band = incomeBand ? INCOME_BAND_KEYS[incomeBand] : undefined;
  return (band && s.netPriceByIncome[band]) || s.avgNetPrice || null;
}

const shownPicks = (r: V2Run): ListPick[] => displayOrder(r.shown);
const fx = (p: ListPick) => schoolById.get(p.school.collegeId)!;

// ---- the checks ----

export const CHECKS: readonly Check[] = [
  {
    id: "under-25-never-safe",
    label: "No school under 25% admitted is ever a target or likely",
    run: ({ run }) => {
      const bad = run.picks.filter((p) => p.school.admit != null && p.school.admit < 25 && p.fit !== "reach").map((p) => `${p.school.name} (${p.school.admit}%, ${p.fit})`);
      return bad.length ? fail(names(bad)) : pass(`${run.picks.filter((p) => (p.school.admit ?? 100) < 25).length} such schools, all reach`);
    },
  },
  {
    id: "strong-gets-reaches",
    label: "A strong student still gets reaches",
    run: ({ persona, run }) => {
      if (!persona.expect?.strong) return na();
      const n = run.shown.reach.length;
      return n >= 3 ? pass(`${n} reaches shown`) : fail(`only ${n} reaches shown`);
    },
  },
  {
    id: "band-mix",
    label: "Band mix is 4 / 5 / 4, or topped up from the nearest band",
    run: ({ run }) => {
      const avail = Object.fromEntries(FITS.map((f) => [f, run.picks.filter((p) => p.fit === f).length])) as Record<string, number>;
      const shown = Object.fromEntries(FITS.map((f) => [f, run.shown[f].length])) as Record<string, number>;
      const total = FITS.reduce((a, f) => a + shown[f]!, 0);
      const target = BAND_QUOTA.reach + BAND_QUOTA.target + BAND_QUOTA.likely;
      const desc = FITS.map((f) => `${shown[f]}/${avail[f]}`).join(" ");
      if (total !== Math.min(target, run.picks.length)) return fail(`${total} shown of ${run.picks.length} (shown/available ${desc})`);
      for (const f of FITS) {
        if (shown[f]! > avail[f]!) return fail(`${f}: ${shown[f]} shown, ${avail[f]} available`);
        if (shown[f]! < Math.min(BAND_QUOTA[f], avail[f]!)) return fail(`${f} short: ${shown[f]} shown with ${avail[f]} available (${desc})`);
      }
      // A band over quota is a top-up: allowed only when a band it is nearest to ran short.
      const short = FITS.filter((f) => shown[f]! < BAND_QUOTA[f]);
      for (const f of FITS) if (shown[f]! > BAND_QUOTA[f] && short.length === 0) return fail(`${f} over quota with no band short (${desc})`);
      return pass(`shown/available reach target likely: ${desc}`);
    },
  },
  {
    id: "dealbreakers-respected",
    label: "Every school passes each active dealbreaker or is marked not verified for it",
    run: ({ persona, catalog, run }) => {
      const spec = specList(persona, catalog);
      const bad: string[] = [];
      for (const p of run.picks) {
        const want = spec.kept.get(p.school.collegeId);
        if (!want) bad.push(`${p.school.name} fails a dealbreaker`);
        else if ([...want].sort().join() !== [...(p.notVerified ?? [])].sort().join())
          bad.push(`${p.school.name}: not verified [${(p.notVerified ?? []).join(", ")}], spec [${want.join(", ")}]`);
      }
      return bad.length ? fail(names(bad, 3)) : pass(`${run.picks.length} schools, ${run.picks.filter((p) => p.notVerified?.length).length} marked not verified`);
    },
  },
  {
    id: "unknown-kept",
    label: "A school with unknown data for a dealbreaker stays on the list (never removed)",
    run: ({ persona, catalog, run }) => {
      const spec = specList(persona, catalog);
      const have = new Set(run.picks.map((p) => p.school.collegeId));
      const missing = [...spec.kept.keys()].filter((id) => !have.has(id)).map((id) => schoolById.get(id)!.list.name);
      const unknownKept = [...spec.kept.values()].filter((u) => u.length).length;
      return missing.length ? fail(`dropped: ${names(missing)}`) : pass(`${unknownKept} kept as not verified`);
    },
  },
  {
    id: "relax-reported",
    label: "Constraints are relaxed only when nothing passes, in the spec's order, and reported",
    run: ({ persona, catalog, run }) => {
      const spec = specList(persona, catalog);
      const got = run.relaxed.join(" > ") || "none";
      const want = spec.relaxed.join(" > ") || "none";
      if (got !== want) return fail(`relaxed ${got}, spec says ${want}`);
      const order = RELAX_ORDER_V2.join(">");
      const specOrder = SPEC_RELAX_ORDER.filter((k) => k !== "Budget").join(">");
      if (order !== specOrder) return fail(`code relax order ${order} differs from the spec's ${specOrder}`);
      if (persona.expect?.relaxed && persona.expect.relaxed.join(">") !== run.relaxed.join(">"))
        return fail(`persona expects ${persona.expect.relaxed.join(" > ") || "none"}, got ${got}`);
      return pass(`relaxed: ${got}`);
    },
  },
  {
    id: "budget-dealbreaker",
    label: "Budget is a dealbreaker (net price at most the student's ceiling), relaxed last",
    expectedFail: (p) => (p.expect?.budgetMax ? "No budget dealbreaker yet: the phase 3 form adds the budget answer (spec relax order: region, then budget last)." : null),
    run: ({ persona, run }) => {
      const max = persona.expect?.budgetMax;
      if (!max) return na();
      const over = shownPicks(run)
        .filter((p) => !(p.notVerified ?? []).includes("Budget"))
        .filter((p) => {
          const price = netPrice(persona, fx(p), persona.incomeBand);
          return price != null && price > max;
        })
        .map((p) => `${p.school.name} ($${netPrice(persona, fx(p), persona.incomeBand)})`);
      return over.length ? fail(`over $${max}: ${names(over)}`) : pass();
    },
  },
  {
    id: "unknown-not-zero",
    label: "Unknown data is skipped, never scored 0 (odds, net cost, graduation, programs, earnings, features)",
    run: ({ persona, run }) => {
      const bad: string[] = [];
      for (const p of run.picks) {
        const s = fx(p);
        const v = run.values.get(p.school.collegeId) ?? {};
        const n = p.school.name;
        if (s.list.admit == null && (p.odds !== null || !p.noAdmitData || p.fit !== "reach")) bad.push(`${n}: no admit rate but odds ${p.odds}`);
        if (s.list.admit != null && p.odds == null) bad.push(`${n}: has an admit rate but no odds`);
        if (s.gradRate == null && s.retention == null && v.graduation !== undefined) bad.push(`${n}: graduation ${v.graduation} with no data`);
        if (netPrice(persona, s, run.student.incomeBand) == null && v.net_cost !== undefined) bad.push(`${n}: net cost ${v.net_cost} with no price for this student`);
        if (s.programs == null && v.program_quality !== undefined) bad.push(`${n}: program quality ${v.program_quality} with no program data`);
        const earnings = (run.student.majors[0] ?? []).map((c) => s.programs?.[c]?.earnings).filter((e) => e != null);
        if (earnings.length === 0 && v.career_outcomes !== undefined) bad.push(`${n}: career ${v.career_outcomes} with earnings hidden`);
        for (const k of CORE_FEATURE_KEYS) if (s.core[k] == null && v[k] !== undefined) bad.push(`${n}: ${k} ${v[k]} with no value`);
        for (const [k, x] of Object.entries(v)) if (x !== undefined && !Number.isFinite(x)) bad.push(`${n}: ${k} is ${x}`);
        if (p.odds != null && !Number.isFinite(p.odds)) bad.push(`${n}: odds ${p.odds}`);
      }
      return bad.length ? fail(names(bad, 3)) : pass();
    },
  },
  {
    id: "private-income-unlogged",
    label: "The private income range never changes a logged row (and such runs are marked +private)",
    run: ({ persona, catalog }) => {
      const band = persona.incomeBand ?? "0-30k";
      const withIncome = runV2(persona, catalog, { incomeBand: band });
      const without = runV2(persona, catalog, { incomeBand: null });
      if (withIncome.scoringVersion !== SCORING_VERSION_V2_PRIVATE) return fail(`with a range the version is ${withIncome.scoringVersion}`);
      if (without.scoringVersion.endsWith("+private")) return fail(`without a range the version is ${without.scoringVersion}`);
      for (const r of [withIncome, without]) {
        const hit = findSensitive(r.impressions);
        if (hit) return fail(`a sensitive key in a logged row at ${hit}`);
        if (r.impressions.some((i) => "net_cost" in i.weights || "net_cost" in i.attributes)) return fail("net_cost in a logged row");
      }
      if (JSON.stringify(withIncome.loggedWeights) !== JSON.stringify(without.loggedWeights)) return fail("logged weights differ with the range");
      const ids = withIncome.picks.map((p) => p.school.collegeId);
      if (ids.slice().sort().join() !== without.picks.map((p) => p.school.collegeId).sort().join()) return fail("the range changed which schools are candidates");
      const rowOf = (r: V2Run, id: string) => JSON.stringify({ a: r.impressions.find((i) => i.collegeId === id)?.attributes ?? null, m: r.loggedMatch.get(id) });
      const diff = ids.filter((id) => {
        const a = JSON.stringify({ m: withIncome.loggedMatch.get(id) });
        const b = JSON.stringify({ m: without.loggedMatch.get(id) });
        return a !== b;
      });
      if (diff.length) return fail(`logged scores differ for ${names(diff.map((id) => schoolById.get(id)!.list.name))}`);
      // Attributes of a school shown in both runs are identical.
      const both = withIncome.impressions.filter((i) => without.impressions.some((j) => j.collegeId === i.collegeId));
      const attrDiff = both.filter((i) => rowOf(withIncome, i.collegeId) !== rowOf(without, i.collegeId));
      if (attrDiff.length) return fail(`logged attributes differ for ${attrDiff.length} schools`);
      return pass(`range ${band}: ${withIncome.impressions.length} rows, version ${withIncome.scoringVersion}`);
    },
  },
  {
    id: "deterministic",
    label: "Same input, same output (twice, and with the catalog in reverse order)",
    run: ({ persona, catalog, run }) => {
      const sig = (r: V2Run) =>
        JSON.stringify({
          relaxed: r.relaxed,
          shown: displayOrder(r.shown).map((p) => [p.school.collegeId, p.fit, p.odds, p.match?.matchScore ?? null]),
          picks: r.picks.length,
        });
      const a = sig(run);
      if (sig(runV2(persona, catalog)) !== a) return fail("a second run differs");
      if (sig(runV2(persona, catalog, { order: [...catalog].reverse() })) !== a) return fail("the catalog's order changes the list");
      return pass();
    },
  },
  {
    id: "majors-exact-group",
    label: "Majors: every school kept on the Majors dealbreaker offers the same 4-digit CIP group",
    run: ({ run }) => {
      if (!run.ctx.cips.length) return na("no mapped major");
      if (run.relaxed.includes("Majors")) return na("Majors relaxed");
      const bad = run.picks
        .filter((p) => !(p.notVerified ?? []).includes("Majors"))
        .filter((p) => !run.ctx.cips.some((c) => fx(p).programs?.[c]))
        .map((p) => p.school.name);
      return bad.length ? fail(`no matching group: ${names(bad)}`) : pass(`groups ${run.ctx.cips.join(", ")}`);
    },
  },
  {
    id: "majors-family-credit",
    label: "Majors: a school with only the same 2-digit family earns credit (0.4), above one with nothing related",
    expectedFail: (p) =>
      p.expect?.familyMajor
        ? "Family credit isn't wired into scoring yet: lib/cipMatch.ts majorCredit (family 0.4) exists, but program quality uses the exact group only and list_v2_programs returns only the student's own groups."
        : null,
    run: ({ persona, catalog, run }) => {
      if (!persona.expect?.familyMajor) return na();
      const cips = run.ctx.cips;
      const fams = new Set(cips.map((c) => c.slice(0, 2)));
      const hasExact = (s: FixtureSchool) => cips.some((c) => s.programs?.[c]);
      const hasFamily = (s: FixtureSchool) => Object.keys(s.programs ?? {}).some((g) => fams.has(g.slice(0, 2)));
      const familyOnly = catalog.filter((s) => s.programs && !hasExact(s) && hasFamily(s));
      const unrelated = catalog.filter((s) => s.programs && !hasFamily(s));
      if (!familyOnly.length || !unrelated.length) return na("fixture has no family-only school");
      // Scored over the whole catalog, as if Majors had been relaxed.
      const values = v2Values(run.student, catalog.map((s) => toV2School(s, cips)));
      const q = (s: FixtureSchool) => values.get(s.list.collegeId)?.program_quality ?? -1;
      const worstFamily = Math.min(...familyOnly.map(q));
      const bestUnrelated = Math.max(...unrelated.map(q));
      return worstFamily > bestUnrelated
        ? pass(`family-only schools score ${worstFamily.toFixed(2)}+, unrelated at most ${bestUnrelated.toFixed(2)}`)
        : fail(`family-only schools score as low as ${worstFamily.toFixed(2)}, unrelated up to ${bestUnrelated.toFixed(2)}`);
    },
  },
];
