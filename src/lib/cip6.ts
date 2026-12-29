/**
 * The 6-digit CIP 2020 program list (lib/cip6Titles.ts, generated) for the student form's major search and for
 * naming programs in college_completions. Pure; the table is indexed once, on first use.
 *
 *   cip6Title("110701")      -> "Computer Science"
 *   cip6Group("110701")      -> "1107"  (the 4-digit group college_fields_of_study and lib/cipCodes.ts use)
 *   cip6InGroup("1107")      -> every 6-digit program in that group
 *   searchCip6("marine bio") -> programs whose title has every typed word as a word start, best first
 *
 * v2 matching reads 6-digit codes through lib/cipMatch.ts majorToCip6s (exact program titles); the 4-digit groups still
 * decide the Majors dealbreaker.
 */

import { CIP6_TITLES } from "./cip6Titles.js";

export type Cip6 = { code: string; title: string };

let index: { byCode: Map<string, Cip6>; all: Cip6[]; words: string[][] } | null = null;

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function load() {
  if (!index) {
    const all = CIP6_TITLES.map(([code, title]) => ({ code, title }));
    index = { byCode: new Map(all.map((c) => [c.code, c])), all, words: all.map((c) => norm(c.title).split(" ")) };
  }
  return index;
}

/** "11.0701", "110701" -> "110701"; anything else -> null. */
export function normalizeCip6(code: string): string | null {
  const t = code.trim();
  const m = /^(\d{2})\.?(\d{4})$/.exec(t);
  return m ? `${m[1]}${m[2]}` : null;
}

export function cip6Title(code: string): string | null {
  const c = normalizeCip6(code);
  return c ? (load().byCode.get(c)?.title ?? null) : null;
}

export const isKnownCip6 = (code: string) => cip6Title(code) !== null;

/** The 4-digit group of a 6-digit code ("110701" -> "1107"), or null for a code that isn't 6 digits. */
export function cip6Group(code: string): string | null {
  const c = normalizeCip6(code);
  return c ? c.slice(0, 4) : null;
}

/** Every listed 6-digit program in a 4-digit group, in code order. */
export function cip6InGroup(group: string): Cip6[] {
  if (!/^\d{4}$/.test(group)) return [];
  return load().all.filter((c) => c.code.startsWith(group));
}

/**
 * Programs whose title contains every typed word as the start of a word, at most `limit`. An exact title ranks first,
 * then a title that starts with the query, then shorter titles. A typed 6-digit code (with or without the dot) finds
 * that program. Fewer than 2 characters finds nothing.
 */
export function searchCip6(query: string, limit = 20): Cip6[] {
  const code = normalizeCip6(query);
  if (code) {
    const hit = load().byCode.get(code);
    return hit ? [hit] : [];
  }
  const q = norm(query);
  if (q.length < 2) return [];
  const terms = q.split(" ");
  const { all, words } = load();
  const hits: { c: Cip6; rank: number }[] = [];
  all.forEach((c, i) => {
    const w = words[i]!;
    if (!terms.every((t) => w.some((x) => x.startsWith(t)))) return;
    const t = w.join(" ");
    const rank = t === q ? 0 : t.startsWith(q) ? 1 : 2;
    hits.push({ c, rank });
  });
  hits.sort((a, b) => a.rank - b.rank || a.c.title.length - b.c.title.length || a.c.code.localeCompare(b.c.code));
  return hits.slice(0, Math.max(0, limit)).map((h) => h.c);
}
