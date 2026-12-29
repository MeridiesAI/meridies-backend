/**
 * The comparison sheet's offline source: the eval personas (evals/list/personas.ts) over the 72 synthetic schools
 * (evals/list/fixture.ts), run through v1 and v2 exactly as `npm run eval:list` runs them (evals/list/pipeline.ts, which
 * wires lib/listV2Plan.ts like the route). No database, no network, no model. For demos and unit tests.
 */

import type { ListPick } from "../../src/lib/collegesV10.js";
import { SCHOOLS, type FixtureSchool } from "../../evals/list/fixture.js";
import { PERSONAS, type Persona } from "../../evals/list/personas.js";
import { runV1, runV2 } from "../../evals/list/pipeline.js";
import { pickShown, type RunInfo, type ShownSchool, type StudentLists } from "./sheet.js";

const shown = (picks: readonly ListPick[]): ShownSchool[] => picks.map((p) => ({ name: p.school.name, fit: p.fit }));

/** Each persona's two lists. The persona id stands in for the name and seeds the A/B flip (made-up, never a person). */
export function offlineStudents(
  sizes: RunInfo["sizes"],
  personas: readonly Persona[] = PERSONAS,
  catalog: readonly FixtureSchool[] = SCHOOLS
): StudentLists[] {
  return personas.map((persona) => {
    const v1 = runV1(persona, catalog);
    const v2 = runV2(persona, catalog);
    const v2Shown = (["reach", "target", "likely"] as const).flatMap((f) => v2.shown[f]);
    const picked = pickShown(v1.picks, v2Shown, sizes);
    return { studentKey: `persona:${persona.id}`, displayName: persona.id, v1: shown(picked.v1), v2: shown(picked.v2) };
  });
}
