/**
 * The student form's major search (list builder v2, spec "Majors": "Search needs a synonym list ... Pre-med and pre-law
 * are tracks, not majors"). Pure: searches the CIP 2020 list in code (lib/cipCodes.ts, 4-digit groups with their
 * 6-digit program titles as aliases), the nicknames and the tracks of lib/cipMatch.ts.
 *
 *   searchMajors("cs")       -> Computer Science (group 1107), via the nickname
 *   searchMajors("engin")    -> Engineering (the whole family 14, kind "family"), then the engineering groups
 *   searchMajors("pre med")  -> Pre-med (kind "track"): related majors + `trackNote`, which the UI shows
 *   searchMajors("marine")   -> ... then the 6-digit program "Marine Biology and Biological Oceanography" (`cip6`
 *                               "261302", `cips` its group 2613), after every group result
 *
 * Every result's `label` maps back to the same `cips` through majorToCips, so the form stores the label (what the
 * student saw) and the list builder reads it again the same way.
 */

import { CIP_GROUPS } from "./cipCodes.js";
import { searchCip6 } from "./cip6.js";
import { CIP_FAMILIES, majorToCip6s, majorToCips, norm, TRACKS } from "./cipMatch.js";

export type MajorKind = "major" | "family" | "track";

export type MajorResult = {
  /** What the student sees and the form stores. */
  label: string;
  kind: MajorKind;
  /** 4-digit groups, or a 2-digit family for a broad major. */
  cips: string[];
  /**
   * The one 6-digit program (CIP 2020, no dot) the label names, when it names one (lib/cipMatch.ts majorToCip6s): the
   * list builder then credits that exact program 1.0 and the rest of its group 0.7 where IPEDS completions are loaded.
   */
  cip6?: string;
  /** The 6-digit program title or nickname that matched, when it isn't the label itself. */
  matched?: string;
  /** Tracks only: say so in the UI ("a track, not a major"). */
  isTrack?: true;
  trackNote?: string;
  /** Tracks only: the majors students usually take for it (labels). */
  relatedMajors?: string[];
};

export const MAJOR_SEARCH_LIMIT = 20;

const GROUP_TITLE = new Map(CIP_GROUPS.map(([code, title]) => [code, title]));
/** A group's title without CIP's trailing ", General". */
const displayTitle = (title: string) => title.replace(/,\s*General$/i, "");

/** Nicknames worth showing as a matched synonym (CS, bio, poli sci...). Kept short: the rest match by title. */
const SYNONYMS: readonly string[] = [
  "CS", "Comp Sci", "Bio", "Chem", "Econ", "Poli Sci", "Psych", "Neuro", "Stats", "Math", "IR", "EE", "Mech E", "BME", "Comms", "SWE", "AI",
];

const startsWord = (hay: string, q: string) => hay === q || hay.startsWith(q) || hay.includes(` ${q}`);

/** The majors, broad families and tracks that match `query`, best first, at most `limit`. Empty for an empty query. */
export function searchMajors(query: string, limit = MAJOR_SEARCH_LIMIT): MajorResult[] {
  const q = norm(query).slice(0, 80);
  if (!q) return [];
  const out: MajorResult[] = [];
  const seen = new Set<string>();
  const push = (r: MajorResult) => {
    const key = `${r.kind}:${r.cips.join(",")}:${r.cip6 ?? ""}`;
    if (seen.has(key) || out.length >= limit) return;
    seen.add(key);
    out.push(r);
  };

  // 1. Tracks.
  for (const t of TRACKS) {
    const names = [norm(t.label), norm(t.label).replace(" ", "")];
    if (names.some((n) => startsWord(n, q) || (q.length >= 3 && n.startsWith(q.replace(" ", ""))))) {
      push({
        label: t.label,
        kind: "track",
        cips: [...t.cips],
        isTrack: true,
        trackNote: `${t.label} is a track, not a major: students take it alongside a major. We match related majors and the school's ${t.label.toLowerCase()} advising and programs.`,
        relatedMajors: t.cips.map((c) => displayTitle(GROUP_TITLE.get(c) ?? c)),
      });
    }
  }

  // 2. Synonyms typed exactly ("cs", "poli sci").
  for (const syn of SYNONYMS) {
    if (norm(syn) !== q) continue;
    const cips = majorToCips(syn);
    if (cips.length === 1) push({ label: displayTitle(GROUP_TITLE.get(cips[0]!) ?? syn), kind: "major", cips, matched: syn });
  }

  // 3. Broad majors: the family's own name.
  for (const [code, name] of Object.entries(CIP_FAMILIES)) {
    if (startsWord(norm(name), q)) push({ label: name, kind: "family", cips: [code] });
  }

  // 4. Groups by title, then by a program title (alias).
  const byTitle: MajorResult[] = [];
  const byAlias: MajorResult[] = [];
  for (const [code, title, aliases] of CIP_GROUPS) {
    const label = displayTitle(title);
    if (startsWord(norm(title), q)) byTitle.push({ label, kind: "major", cips: [code] });
    else {
      const alias = aliases.find((a) => a !== "Reserved" && startsWord(norm(a), q));
      if (alias) byAlias.push({ label, kind: "major", cips: [code], matched: alias });
    }
  }
  // Shorter titles first ("Biology" before "Biology Teacher Education"), then by code.
  const order = (a: MajorResult, b: MajorResult) => a.label.length - b.label.length || a.cips[0]!.localeCompare(b.cips[0]!);
  for (const r of byTitle.sort(order)) push(r);
  for (const r of byAlias.sort(order)) push(r);

  // 5. Specific 6-digit programs, after every group (so the group results keep their places): the program's own title.
  const labels = new Set(out.map((r) => norm(r.label)));
  for (const c of searchCip6(q, limit)) {
    if (labels.has(norm(c.title)) || /, other$/i.test(c.title)) continue;
    // Only titles the list builder reads back into the program's own group: a title majorToCips can't read ("Forensic
    // Science and Technology") would be stored as no major at all.
    const cips = majorToCips(c.title);
    if (!cips.includes(c.code.slice(0, 4))) continue;
    push({ label: c.title, kind: "major", cips, cip6: c.code });
  }

  // Keep only results whose label maps back to the same codes (what the list builder will read from the stored label).
  return out
    .filter((r) => {
      const back = majorToCips(r.label);
      return back.length === r.cips.length && back.every((c, i) => c === r.cips[i]);
    })
    .map((r) => {
      // The 6-digit program the stored label will be read back as (lib/listV2Load.ts reads the label the same way).
      const six = r.kind === "major" ? majorToCip6s(r.label) : [];
      const { cip6: _drop, ...rest } = r;
      return six.length === 1 ? { ...rest, cip6: six[0]! } : rest;
    });
}
