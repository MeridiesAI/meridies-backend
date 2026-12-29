/**
 * The automatic checks, each pass / fail / n/a per persona. A check re-derives what the spec says from the fixture's
 * raw data (it does not call the code it checks for the answer), then compares with what the pipeline produced.
 *
 * To add a check: append to CHECKS. `expectedFail(persona)` returns a reason when a known gap makes the check fail for
 * that persona today; the run then reports "expected fail" (or "unexpected pass": remove the marker) and does not
 * fail. Only hard failures without that marker make `npm run eval:list` exit non-zero.
 */

import { AID_FLOOR, DIVERSE_MAX, fieldFor, milesBetween, sizeLabel, type ListPick } from "../../src/lib/collegesV10.js";
import { OFFICIAL_ODDS_FALL } from "../../src/lib/cds/cdsOdds.js";
import { majorToCips } from "../../src/lib/cipMatch.js";
import { CORE_FEATURE_KEYS } from "../../src/lib/listContract.js";
import { findSensitive } from "../../src/lib/listPrivacy.js";
import { BAND_QUOTA, RELAX_ORDER_V2 } from "../../src/lib/listV2.js";
import { CLASS_SIZE_OPTIONS, EXPERIENTIAL_OPTIONS, FLEXIBILITY_OPTIONS, HOUSING_OPTIONS, REGION_OPTIONS, SETTING_OPTIONS, SIZE_OPTIONS, type ListFormAnswers } from "../../src/lib/listV2Form.js";
import { INCOME_BAND_KEYS, v2Values } from "../../src/lib/listV2Score.js";
import { schoolById, type FixtureSchool } from "./fixture.js";
import type { Persona } from "./personas.js";
import { completionCodesFor } from "../../src/lib/listV2Load.js";
import { displayOrder, FITS, offersCip, runV1, runV2, toV2School, type V2Run } from "./pipeline.js";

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
      // A broad major (2-digit family) passes on any group of its family.
      if (cips.length) r.push(s.programs == null ? null : cips.some((g) => (g.length === 2 ? Object.keys(s.programs!).some((k) => k.startsWith(g)) : g in s.programs!)));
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
  // The form's Net cost dealbreaker with a ceiling (spec "Student form": "Yes (max budget)"): over it fails, an unknown
  // price keeps the school as not verified, and Budget is relaxed last.
  const max = p.form?.importance?.net_cost === "dealbreaker" ? p.form.budgetMax : undefined;
  if (max != null) {
    out.Budget = (s) => {
      const price = netPrice(p, s, p.incomeBand);
      return price == null ? null : price <= max;
    };
  }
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

const BASE_CHECKS: readonly Check[] = [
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
      const specOrder = SPEC_RELAX_ORDER.join(">");
      if (order !== specOrder) return fail(`code relax order ${order} differs from the spec's ${specOrder}`);
      if (persona.expect?.relaxed && persona.expect.relaxed.join(">") !== run.relaxed.join(">"))
        return fail(`persona expects ${persona.expect.relaxed.join(" > ") || "none"}, got ${got}`);
      return pass(`relaxed: ${got}`);
    },
  },
  {
    id: "budget-dealbreaker",
    label: "Budget is a dealbreaker (net price at most the student's ceiling), relaxed last",
    run: ({ persona, run }) => {
      const max = persona.expect?.budgetMax;
      if (!max) return na();
      if (run.relaxed.includes("Budget")) return pass("relaxed: nothing was under the ceiling");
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
        // A broad major (2-digit family) reads every group of the family.
        const earnings = (run.student.majors[0] ?? [])
          .flatMap((c) => Object.entries(s.programs ?? {}).filter(([g]) => (c.length === 2 ? g.startsWith(c) : g === c)).map(([, x]) => x.earnings))
          .filter((e) => e != null);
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
      const without = runV2(persona, catalog, { incomeBand: null, supportServices: [] });
      if (!withIncome.scoringVersion.endsWith("+private")) return fail(`with a range the version is ${withIncome.scoringVersion}`);
      if (without.scoringVersion.endsWith("+private")) return fail(`without a range the version is ${without.scoringVersion}`);
      for (const r of [withIncome, without]) {
        const hit = findSensitive(r.impressions);
        if (hit) return fail(`a sensitive key in a logged row at ${hit}`);
        if (r.impressions.some((i) => "net_cost" in i.weights || "net_cost" in i.attributes)) return fail("net_cost in a logged row");
      }
      if (JSON.stringify(withIncome.loggedWeights) !== JSON.stringify(without.loggedWeights)) return fail("logged weights differ with the range");
      // A budget dealbreaker prices the schools at the student's own range, so the range decides which schools pass it:
      // the list (and so each school's percentile scores) depends on it by design. The run is "+private" (checked above),
      // which keeps it out of learning; the rows still carry no range and no net cost.
      if (withIncome.ctx.budget) return pass(`range ${band}: budget dealbreaker, the list depends on the range; ${withIncome.impressions.length} rows, version ${withIncome.scoringVersion}`);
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
        .filter((p) => !run.ctx.cips.some((c) => offersCip(fx(p), c)))
        .map((p) => p.school.name);
      return bad.length ? fail(`no matching group: ${names(bad)}`) : pass(`groups ${run.ctx.cips.join(", ")}`);
    },
  },
  {
    id: "majors-broad-family",
    label: "Majors: a broad major (\"Engineering\") matches its whole 2-digit family, not one 4-digit group",
    run: ({ persona, catalog, run }) => {
      if (!persona.expect?.broadMajor) return na();
      const fam = persona.expect.broadMajor;
      if (run.ctx.cips.join() !== fam) return fail(`the major mapped to ${run.ctx.cips.join(", ") || "nothing"}, not family ${fam}`);
      const inFamily = (s: FixtureSchool) => Object.keys(s.programs ?? {}).some((g) => g.startsWith(fam));
      const have = new Set(run.picks.map((p) => p.school.collegeId));
      const missing = catalog.filter((s) => s.programs && inFamily(s) && !have.has(s.list.collegeId)).map((s) => s.list.name);
      if (missing.length) return fail(`schools with a ${fam}.xx program dropped: ${names(missing)}`);
      const wrong = run.picks.filter((p) => fx(p).programs && !inFamily(fx(p))).map((p) => p.school.name);
      if (wrong.length && !run.relaxed.includes("Majors")) return fail(`kept without any ${fam}.xx program: ${names(wrong)}`);
      const partial = run.picks.filter((p) => inFamily(fx(p)) && run.values.get(p.school.collegeId)?.program_availability !== 1).map((p) => p.school.name);
      if (partial.length) return fail(`a ${fam}.xx school without full availability credit: ${names(partial)}`);
      return pass(`${run.picks.filter((p) => inFamily(fx(p))).length} schools with a ${fam}.xx program, each credit 1.0`);
    },
  },
  {
    id: "majors-family-credit",
    label: "Majors: a school with only the same 2-digit family earns credit (0.4), above one with nothing related",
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
      // Program availability carries the CIP credit (exact group 1.0, family 0.4, times the major's rank weight).
      const q = (s: FixtureSchool) => values.get(s.list.collegeId)?.program_availability ?? -1;
      const exactOnly = catalog.filter((s) => s.programs && hasExact(s));
      if (exactOnly.some((s) => q(s) !== 1)) return fail("a school with the exact group doesn't get credit 1.0");
      if (familyOnly.some((s) => Math.abs(q(s) - 0.4) > 1e-9)) return fail(`family-only credit isn't 0.4: ${familyOnly.map(q).join(", ")}`);
      const worstFamily = Math.min(...familyOnly.map(q));
      const bestUnrelated = Math.max(...unrelated.map(q));
      return worstFamily > bestUnrelated
        ? pass(`family-only schools score ${worstFamily.toFixed(2)}+, unrelated at most ${bestUnrelated.toFixed(2)}`)
        : fail(`family-only schools score as low as ${worstFamily.toFixed(2)}, unrelated up to ${bestUnrelated.toFixed(2)}`);
    },
  },
  {
    id: "majors-6digit-tiers",
    label: "Majors, 6 digits: with completions data, same program 1.0, same 4-digit group 0.7, same family 0.4; without, the 4-digit credit",
    run: ({ persona, catalog, run }) => {
      const code = persona.expect?.sixDigit;
      if (!code) return na();
      if (!(run.student.majors6 ?? []).flat().includes(code)) return fail(`the major didn't map to the 6-digit program ${code}`);
      const group = code.slice(0, 4);
      const fam = code.slice(0, 2);
      const cips = run.ctx.cips;
      // Scored over the whole catalog, as if Majors had been relaxed, with the run's own student (its 6-digit codes).
      const values = v2Values(run.student, catalog.map((s) => toV2School(s, cips, completionCodesFor(run.student.majors6 ?? []))));
      // The spec's tiers, re-derived from the fixture's raw rows.
      const expected = (s: FixtureSchool): number => {
        const groups = Object.keys(s.programs ?? {});
        const done = s.completions ? Object.keys(s.completions) : null;
        const hasGroup = groups.includes(group) || (done ?? []).some((c) => c.startsWith(group));
        const hasFamily = groups.some((g) => g.startsWith(fam));
        if (done) return done.includes(code) ? 1 : hasGroup ? 0.7 : hasFamily ? 0.4 : 0;
        return groups.includes(group) ? 1 : hasFamily ? 0.4 : 0;
      };
      const bad: string[] = [];
      const seen = new Set<number>();
      for (const s of catalog) {
        if (!s.programs) continue;
        const got = values.get(s.list.collegeId)?.program_availability;
        const want = expected(s);
        if (got === undefined || Math.abs(got - want) > 1e-9) bad.push(`${s.list.name}: ${got} (spec ${want})`);
        if (s.completions) seen.add(want);
      }
      if (bad.length) return fail(names(bad, 3));
      const missing = [1, 0.7, 0.4].filter((t) => !seen.has(t));
      if (missing.length) return fail(`the fixture has no school with completions data in tier ${missing.join(", ")}`);
      return pass(`1.0 / 0.7 / 0.4 tiers on completions schools; ${catalog.filter((s) => s.programs && !s.completions).length} schools without completions keep the 4-digit credit`);
    },
  },
  {
    id: "majors-6digit-absent-no-change",
    label: "Majors, 6 digits: without completions data the list is exactly the 4-digit one (and unused completions change nothing)",
    run: ({ persona, catalog, run }) => {
      const noData = runV2(persona, catalog, { stripCompletions: true });
      const fourDigit = runV2(persona, catalog, { stripCompletions: true, noCip6: true });
      const diff = runDiff(noData, fourDigit);
      if (diff) return fail(`no completions data, yet the list differs from the 4-digit one: ${diff}`);
      // A persona without a 6-digit major: completions in the catalog are never read, so nothing moves.
      if (!(run.student.majors6 ?? []).some((c) => c.length)) {
        const d = runDiff(run, noData);
        if (d) return fail(`no 6-digit major, yet completions changed the list: ${d}`);
      }
      return pass();
    },
  },
];

/** The first difference between two runs' lists, values, weights, version and logged rows, else null. */
export function runDiff(a: V2Run, b: V2Run): string | null {
  const ids = (r: V2Run) => r.picks.map((p) => `${p.school.collegeId}:${p.fit}`).join(",");
  if (ids(a) !== ids(b)) return "picks or bands";
  if (JSON.stringify(a.shown) !== JSON.stringify(b.shown)) return "shown list";
  if (a.relaxed.join() !== b.relaxed.join()) return "relaxed";
  if (a.scoringVersion !== b.scoringVersion) return "scoring version";
  if (JSON.stringify(a.weights) !== JSON.stringify(b.weights)) return "weights";
  for (const [id, v] of a.values) if (JSON.stringify(v) !== JSON.stringify(b.values.get(id))) return `values of ${id}`;
  if (a.values.size !== b.values.size) return "values";
  if (JSON.stringify(a.impressions) !== JSON.stringify(b.impressions)) return "logged rows";
  return null;
}

// ---- The 17-parameter path (personas with a form) ----

/** The spec's numbers, written out again (not imported from lib/listV2Params.ts). */
const SPEC = {
  importance: { dealbreaker: 1, very: 1, somewhat: 0.5, dont_care: 0 } as Record<string, number>,
  universal: ["net_cost", "financial_aid", "program_availability", "program_quality", "experiential_learning", "internships_coop", "career_outcomes", "graduation", "safety", "support"],
  taste: ["academic_environment", "academic_flexibility", "location", "setting", "size", "culture", "housing"],
  majorParams: ["program_availability", "program_quality", "career_outcomes"],
  slack: 0.25,
  boost: 1.5,
};
const ALL_PARAMS = [...SPEC.universal, ...SPEC.taste];
const allOf = (picked: readonly string[] | undefined, options: readonly string[]) => !!picked && options.every((o) => picked.includes(o));

/** The weights the spec's form rules give (Student form "Importance" and "Rules", the review's defaults). */
export function specWeights(form: ListFormAnswers, hasMajor: boolean): Record<string, number> {
  const imp = (form.importance ?? {}) as Record<string, string>;
  const w: Record<string, number> = {};
  for (const k of ALL_PARAMS) w[k] = imp[k] ? SPEC.importance[imp[k]]! : SPEC.universal.includes(k) ? 0.5 : 0;
  // Every option picked = Don't care.
  if (allOf(form.classSize, CLASS_SIZE_OPTIONS) && !form.honors) w.academic_environment = 0;
  if (allOf(form.flexibility, FLEXIBILITY_OPTIONS)) w.academic_flexibility = 0;
  if (allOf(form.settings, SETTING_OPTIONS)) w.setting = 0;
  if (allOf(form.sizes, SIZE_OPTIONS)) w.size = 0;
  if (allOf(form.housing, HOUSING_OPTIONS)) w.housing = 0;
  if (allOf(form.places, REGION_OPTIONS)) w.location = 0;
  if (form.work?.length && (form.work.every((x) => x === "not_needed") || form.work.length === 4)) w.internships_coop = 0;
  if (!hasMajor) for (const k of SPEC.majorParams) w[k] = 0;
  if ((form.undecided || (!hasMajor && (form.interestAreas?.length ?? 0) > 0)) && imp.academic_flexibility !== "dont_care" && w.academic_flexibility! < 1)
    w.academic_flexibility = Math.min(1, w.academic_flexibility! + 0.5);
  const answered = ALL_PARAMS.filter((k) => imp[k] && w[k]! > 0);
  if (answered.length) {
    const avg = answered.reduce((a, k) => a + w[k]!, 0) / answered.length;
    for (const k of answered) w[k] = (1 - SPEC.slack) * w[k]! + SPEC.slack * avg;
  }
  for (const k of new Set(form.topPriorities ?? [])) w[k] = w[k]! * SPEC.boost;
  return w;
}

const formOf = (p: Persona) => p.form ?? null;
const sizeBin = (n: number | null) => (n == null ? null : n < 2000 ? 0 : n < 5000 ? 1 : n < 15000 ? 2 : n < 30000 ? 3 : 4);
const SETTING_BIN: Record<string, number> = { "Major city": 0, "Small city": 1, Suburban: 2, "College town": 3, Rural: 4 };
const ordinalCredit = (steps: number) => [1, 0.6, 0.2][steps] ?? 0;
const close = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && Math.abs(a - b) < 1e-6;

export const FORM_CHECKS: readonly Check[] = [
  {
    id: "form-weights",
    label: "Form weights: Dealbreaker/Very 1.0, Somewhat 0.5, Don't care 0, defaults, all-picked = 0, slack, top-3 boost",
    run: ({ persona, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      if (run.path !== "form") return fail(`a persona with a form ran the ${run.path} path`);
      const want = specWeights(form, run.student.majors.some((m) => m.length > 0));
      const bad = ALL_PARAMS.filter((k) => Math.abs((run.weights[k] ?? NaN) - want[k]!) > 1e-3).map((k) => `${k} ${run.weights[k]} (spec ${want[k]!.toFixed(4)})`);
      return bad.length ? fail(names(bad, 3)) : pass(ALL_PARAMS.filter((k) => want[k]! > 0).length + " parameters weighted");
    },
  },
  {
    id: "form-unanswered-defaults",
    label: "Unanswered parameters: universal 0.5, taste 0 (review defaults)",
    run: ({ persona, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      const imp = (form.importance ?? {}) as Record<string, string>;
      const boosted = new Set<string>(form.topPriorities ?? []);
      const hasMajor = run.student.majors.some((m) => m.length > 0);
      const bad: string[] = [];
      for (const k of ALL_PARAMS) {
        if (imp[k] || boosted.has(k)) continue;
        if (SPEC.taste.includes(k) && k !== "academic_flexibility" && run.weights[k] !== 0) bad.push(`${k} ${run.weights[k]}`);
        if (SPEC.universal.includes(k) && !(SPEC.majorParams.includes(k) && !hasMajor) && run.weights[k] !== 0.5) bad.push(`${k} ${run.weights[k]}`);
      }
      return bad.length ? fail(names(bad)) : pass();
    },
  },
  {
    id: "form-uniform-flag",
    label: "Uniform answers (nearly all the same) are flagged, never corrected",
    run: ({ persona, run }) => {
      const form = formOf(persona);
      if (!form || !run.prefs) return na();
      const levels = Object.values(form.importance ?? {});
      const counts = new Map<string, number>();
      for (const l of levels) counts.set(l, (counts.get(l) ?? 0) + 1);
      const want = levels.length >= 6 && Math.max(...counts.values()) / levels.length >= 0.85;
      return run.prefs.uniform === want ? pass(want ? "flagged" : "not uniform") : fail(`uniform ${run.prefs.uniform}, spec ${want}`);
    },
  },
  {
    id: "closer-ordinal",
    label: "Closer to target (size, setting): 1 in a picked option, less with each step from the nearest, unknown skipped",
    run: ({ persona, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      const bad: string[] = [];
      let tested = 0;
      const cases = [
        { key: "size", picks: allOf(form.sizes, SIZE_OPTIONS) ? [] : (form.sizes ?? []).map((o) => SIZE_OPTIONS.indexOf(o)), bin: (s: FixtureSchool) => sizeBin(s.list.undergrads) },
        { key: "setting", picks: allOf(form.settings, SETTING_OPTIONS) ? [] : (form.settings ?? []).map((o) => SETTING_OPTIONS.indexOf(o)), bin: (s: FixtureSchool) => (s.list.setting == null ? null : SETTING_BIN[s.list.setting] ?? null) },
      ];
      for (const c of cases) {
        if (!c.picks.length) continue;
        for (const p of run.picks) {
          const b = c.bin(fx(p));
          const got = run.values.get(p.school.collegeId)?.[c.key];
          tested++;
          if (b == null) {
            if (got !== undefined) bad.push(`${p.school.name}: ${c.key} ${got} with no data`);
            continue;
          }
          const want = ordinalCredit(Math.min(...c.picks.map((x) => Math.abs(x - b))));
          if (!close(got, want)) bad.push(`${p.school.name}: ${c.key} ${got}, spec ${want}`);
        }
      }
      if (!tested) return na("no size or setting picked");
      return bad.length ? fail(names(bad, 3)) : pass(`${tested} values`);
    },
  },
  {
    id: "existence-type",
    label: "Existence + strength (research, study abroad, co-op): no = 0, yes = strength, unknown skipped",
    run: ({ persona, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      const exp = form.experiential ?? [];
      const all = allOf(exp, EXPERIENTIAL_OPTIONS) || exp.length === 0;
      const counted = [
        ...(all || exp.some((o) => o !== "study_abroad") ? ["undergrad_research"] : []),
        ...(all || exp.includes("study_abroad") ? ["study_abroad"] : []),
      ];
      const bad: string[] = [];
      for (const p of run.picks) {
        const s = fx(p);
        const scores = counted.map((k) => s.core[k as keyof typeof s.core]).filter((v): v is number => v != null).map((v) => (v > 0 ? v : 0));
        const got = run.values.get(p.school.collegeId)?.experiential_learning;
        const want = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : undefined;
        if (want === undefined ? got !== undefined : !close(got, want)) bad.push(`${p.school.name}: ${got}, spec ${want}`);
        const coop = s.core.coop_internships;
        const gotCoop = run.values.get(p.school.collegeId)?.internships_coop;
        if (coop == null ? gotCoop !== undefined : !close(gotCoop, coop > 0 ? coop : 0)) bad.push(`${p.school.name}: co-op ${gotCoop}, spec ${coop}`);
      }
      return bad.length ? fail(names(bad, 3)) : pass(`${run.picks.length} schools`);
    },
  },
  {
    id: "dont-care-ignored",
    label: "A Don't care parameter has weight 0 and changes nothing",
    run: ({ persona, catalog, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      const imp = (form.importance ?? {}) as Record<string, string>;
      const dc = ALL_PARAMS.filter((k) => imp[k] === "dont_care");
      if (!dc.length) return na("no Don't care answer");
      const nonzero = dc.filter((k) => run.weights[k] !== 0);
      if (nonzero.length) return fail(`weighted: ${nonzero.join(", ")}`);
      // Changing the follow-ups of a Don't care parameter must not change the list.
      const changed = runV2({ ...persona, form: { ...form, sizes: ["30k_plus"], settings: ["big_city"], culture: { greek_life: "want", big_sports: "want" } } }, catalog);
      const sig = (r: V2Run) => JSON.stringify(displayOrder(r.shown).map((p) => [p.school.collegeId, p.match?.matchScore ?? null]));
      const touched = ["size", "setting", "culture"].filter((k) => imp[k] === "dont_care");
      if (touched.length && sig(changed) !== sig(run)) return fail(`follow-ups of ${touched.join(", ")} changed the list`);
      return pass(dc.join(", "));
    },
  },
  {
    id: "private-support-unlogged",
    label: "Private support picks never reach a logged row (no support or net cost weight/attribute; runs marked +private)",
    run: ({ persona, catalog, run }) => {
      const form = formOf(persona);
      if (!form) return na();
      const picked = persona.supportServices ?? [];
      const without = runV2(persona, catalog, { supportServices: [] });
      for (const r of [run, without]) {
        const hit = findSensitive(r.impressions);
        if (hit) return fail(`a sensitive key in a logged row at ${hit}`);
        for (const i of r.impressions) {
          for (const k of ["support", "net_cost"]) if (k in i.weights) return fail(`${k} in logged weights`);
          for (const k of ["support_programs", "net_price"]) if (k in i.attributes) return fail(`${k} in logged attributes`);
        }
      }
      const shaped = picked.length > 0 && picked.length < 5 && (run.weights.support ?? 0) > 0;
      if (shaped && !run.scoringVersion.endsWith("+private")) return fail(`support picks shaped the list but the version is ${run.scoringVersion}`);
      const ids = run.picks.map((p) => p.school.collegeId);
      const diff = ids.filter((id) => JSON.stringify(run.loggedMatch.get(id)) !== JSON.stringify(without.loggedMatch.get(id)));
      if (diff.length) return fail(`logged scores depend on the picks for ${diff.length} schools`);
      if (JSON.stringify(run.loggedWeights) !== JSON.stringify(without.loggedWeights)) return fail("logged weights depend on the picks");
      return pass(shaped ? `version ${run.scoringVersion}` : "no picks");
    },
  },
];

// ---- reviewed CDS odds (lib/cds/cdsOdds.ts, spec phase 4): v2 odds use a newer CDS, v1 never ----

/** The odds inputs the spec says v2 uses for a fixture school: a CDS value wins when newer, or when there's no official one. */
function specOddsInputs(s: FixtureSchool): Pick<FixtureSchool["list"], "admit" | "satMid" | "gpaMid"> {
  const out = { admit: s.list.admit, satMid: s.list.satMid, gpaMid: s.list.gpaMid };
  if (!s.cds) return out;
  const officialYear = s.cds.officialYear ?? OFFICIAL_ODDS_FALL;
  for (const f of ["admit", "satMid", "gpaMid"] as const) {
    const v = s.cds[f];
    if (v != null && (s.cds.year > officialYear || out[f] == null)) out[f] = v;
  }
  return out;
}

const CDS_CHECKS: readonly Check[] = [
  {
    id: "cds-odds",
    label: "CDS odds: a newer reviewed CDS sets v2's odds inputs (admit rate, SAT / GPA middles); v1 keeps the official ones",
    run: ({ persona, catalog, run }) => {
      const withCds = run.picks.filter((p) => fx(p).cds);
      const want = persona.expect?.cdsMovesBand;
      if (!withCds.length && !want) return na("no school with CDS odds in the list");
      const bad = withCds.filter((p) => {
        const e = specOddsInputs(fx(p));
        return p.school.admit !== e.admit || p.school.satMid !== e.satMid || p.school.gpaMid !== e.gpaMid;
      });
      if (bad.length) return fail(`v2 odds inputs aren't the CDS's for ${names(bad.map((p) => p.school.name))}`);
      if (!want) return pass(`${withCds.length} schools with CDS odds`);
      const v2 = run.picks.find((p) => p.school.collegeId === want);
      const v1 = runV1(persona, catalog).picks.find((p) => p.school.collegeId === want);
      if (!v2 || !v1) return fail(`${want} isn't in both lists (v2 ${!!v2}, v1 ${!!v1})`);
      if (v1.school.admit !== schoolById.get(want)!.list.admit) return fail(`v1 read the CDS admit rate (${v1.school.admit}%)`);
      if (v1.fit === v2.fit) return fail(`the CDS didn't move the band: ${v2.fit} in both`);
      return pass(`${v2.school.name}: v1 ${v1.fit} (${v1.school.admit}% admitted), v2 ${v2.fit} (CDS ${v2.school.admit}%)`);
    },
  },
];

export const CHECKS: readonly Check[] = [...BASE_CHECKS, ...FORM_CHECKS, ...CDS_CHECKS];
