/**
 * List builder v2 evals: `npm run eval:list` (offline, deterministic: no database, no network, no model).
 *
 *   npm run eval:list                      every persona: tables, v1 vs v2, checks, summary
 *   npm run eval:list -- --summary         checks and summary only
 *   npm run eval:list -- --persona athlete one persona
 *   npm run eval:list -- --json out.json   also write the results as JSON
 *
 * Exit code 1 only on a failed check that isn't marked "expected fail". README.md beside this file explains it.
 */

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ListPick } from "../../src/lib/collegesV10.js";
import { CHECKS, type Status } from "./checks.js";
import { SCHOOLS } from "./fixture.js";
import { PERSONAS } from "./personas.js";
import { displayOrder, runV1, runV2, type V2Run } from "./pipeline.js";

export type Result = { persona: string; check: string; status: Status | "xfail" | "xpass"; detail?: string; reason?: string };

export function evaluate(personaIds?: string[]) {
  const results: Result[] = [];
  const runs: { id: string; label: string; v2: V2Run; v1: ReturnType<typeof runV1> }[] = [];
  for (const persona of PERSONAS.filter((p) => !personaIds?.length || personaIds.includes(p.id))) {
    const v2 = runV2(persona, SCHOOLS);
    const v1 = runV1(persona, SCHOOLS);
    runs.push({ id: persona.id, label: persona.label, v2, v1 });
    for (const check of CHECKS) {
      let out;
      try {
        out = check.run({ persona, catalog: SCHOOLS, run: v2 });
      } catch (err) {
        out = { status: "fail" as const, detail: `threw: ${err instanceof Error ? err.message : String(err)}` };
      }
      const reason = check.expectedFail?.(persona) ?? null;
      const status = reason && out.status === "fail" ? "xfail" : reason && out.status === "pass" ? "xpass" : out.status;
      results.push({ persona: persona.id, check: check.id, status, detail: out.detail, ...(reason ? { reason } : {}) });
    }
  }
  return { results, runs };
}

// ---- formatting ----

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
const pct = (v: number | null | undefined) => (v == null ? "  n/a" : `${v.toFixed(0).padStart(4)}%`);

/** A short, deterministic "why" from the code's own numbers (the model's cited reason isn't run offline). */
function why(run: V2Run, p: ListPick): string {
  const v = run.values.get(p.school.collegeId) ?? {};
  const parts: string[] = [];
  const top = Object.entries(run.weights)
    .filter(([k, w]) => w > 0 && v[k] !== undefined)
    .map(([k, w]) => [k, w * (v[k] as number)] as const)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 2)
    .map(([k]) => `${k.replace(/_/g, " ")} ${(v[k] as number).toFixed(2)}`);
  if (top.length) parts.push(top.join(", "));
  if (p.noAdmitData) parts.push("no admit data");
  if (p.notVerified?.length) parts.push(`not verified: ${p.notVerified.join(", ")}`);
  return parts.join("; ");
}

function personaReport(r: { id: string; label: string; v2: V2Run; v1: ReturnType<typeof runV1> }, results: Result[]): string {
  const out: string[] = [];
  out.push(`\n=== ${r.id}: ${r.label}`);
  out.push(`v2: ${r.v2.picks.length} candidates, relaxed: ${r.v2.relaxed.join(" > ") || "none"}, shown ${r.v2.counts.reach}/${r.v2.counts.target}/${r.v2.counts.likely}, scoring ${r.v2.scoringVersion}`);
  out.push(`  #  band    school                               admit  odds  match  why`);
  displayOrder(r.v2.shown).forEach((p, i) => {
    out.push(
      `${String(i + 1).padStart(3)}  ${pad(p.fit, 7)} ${pad(p.school.name, 36)} ${pct(p.school.admit)} ${pct(p.odds)}  ${p.match?.matchScore == null ? " n/a" : p.match.matchScore.toFixed(2)}  ${why(r.v2, p)}`
    );
  });
  out.push(`  v1 vs v2, top 10 (v1: ${r.v1.picks.length} candidates, relaxed: ${r.v1.relaxed.join(" > ") || "none"})`);
  const a = displayOrder(r.v1.shown).slice(0, 10);
  const b = displayOrder(r.v2.shown).slice(0, 10);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const l = a[i] ? `${pad(a[i]!.fit, 6)} ${pad(a[i]!.school.name, 30)} ${pct(a[i]!.odds)}` : "".padEnd(43);
    const rr = b[i] ? `${pad(b[i]!.fit, 6)} ${pad(b[i]!.school.name, 30)} ${pct(b[i]!.odds)}` : "";
    out.push(`  ${String(i + 1).padStart(2)}  ${l}  |  ${rr}`);
  }
  out.push("  checks:");
  for (const x of results.filter((x) => x.persona === r.id)) out.push(`    ${statusWord(x.status).padEnd(15)} ${x.check}${x.detail ? `: ${x.detail}` : ""}`);
  return out.join("\n");
}

const statusWord = (s: Result["status"]) =>
  s === "pass" ? "PASS" : s === "fail" ? "FAIL" : s === "na" ? "n/a" : s === "xfail" ? "expected fail" : "UNEXPECTED PASS";

export function summary(results: Result[]): { text: string; hardFailures: number } {
  const applicable = results.filter((r) => r.status !== "na");
  const passed = applicable.filter((r) => r.status === "pass" || r.status === "xpass").length;
  const failed = applicable.filter((r) => r.status === "fail");
  const xfail = applicable.filter((r) => r.status === "xfail");
  const xpass = applicable.filter((r) => r.status === "xpass");
  const lines = [
    `\n${passed}/${applicable.length} checks passed: ${failed.length} failed, ${xfail.length} expected fail (known gaps), ${results.length - applicable.length} not applicable`,
  ];
  const byCheck = CHECKS.map((c) => {
    const rs = applicable.filter((r) => r.check === c.id);
    return `  ${pad(c.id, 26)} ${rs.filter((r) => r.status === "pass" || r.status === "xpass").length}/${rs.length}  ${c.label}`;
  });
  lines.push(...byCheck);
  if (xfail.length) {
    lines.push(`\nExpected fail (${xfail.length}), known gaps:`);
    for (const r of xfail) lines.push(`  ${r.persona} / ${r.check}: ${r.reason}`);
  }
  if (xpass.length) {
    lines.push(`\nUnexpected pass (${xpass.length}): the gap looks fixed, remove its expectedFail marker in checks.ts:`);
    for (const r of xpass) lines.push(`  ${r.persona} / ${r.check}`);
  }
  if (failed.length) {
    lines.push(`\nFAILED (${failed.length}):`);
    for (const r of failed) lines.push(`  ${r.persona} / ${r.check}: ${r.detail ?? ""}`);
  }
  return { text: lines.join("\n"), hardFailures: failed.length };
}

function main() {
  const args = process.argv.slice(2);
  const only = args.flatMap((a, i) => (a === "--persona" ? [args[i + 1]!] : []));
  const jsonAt = args.indexOf("--json");
  const { results, runs } = evaluate(only);
  if (only.length && runs.length === 0) {
    console.error(`No persona named ${only.join(", ")}. Known: ${PERSONAS.map((p) => p.id).join(", ")}`);
    process.exit(2);
  }
  console.log(`List builder v2 evals: ${runs.length} personas, ${SCHOOLS.length} synthetic schools, ${CHECKS.length} checks`);
  if (!args.includes("--summary")) for (const r of runs) console.log(personaReport(r, results));
  const s = summary(results);
  console.log(s.text);
  if (jsonAt >= 0 && args[jsonAt + 1]) {
    const data = runs.map((r) => ({
      persona: r.id,
      relaxed: r.v2.relaxed,
      v2: displayOrder(r.v2.shown).map((p) => ({ school: p.school.name, fit: p.fit, odds: p.odds, match: p.match?.matchScore ?? null })),
      v1: displayOrder(r.v1.shown).map((p) => ({ school: p.school.name, fit: p.fit, odds: p.odds })),
    }));
    writeFileSync(args[jsonAt + 1]!, JSON.stringify({ results, lists: data }, null, 2));
  }

  process.exit(s.hardFailures > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
