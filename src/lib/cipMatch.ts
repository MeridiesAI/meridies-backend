/**
 * A typed major to CIP codes, and how well a school's programs cover a student's majors (list builder v2, spec
 * "Majors": match levels, and the review's 4-digit start). Pure.
 *
 *   majorToCips("CS") -> ["1107"]; ("Marine Biology") -> ["2613"]; ("pre-med") -> a track: related majors;
 *   ("Engineering") -> ["14"], a broad major: the whole 2-digit family
 *   majorCredit(["1107"], schoolCodes): same 4-digit group 1.0, same 2-digit family 0.4, else 0
 *   majorToCip6s("Marine Biology") -> ["261302"]: the 6-digit program a major names, for the 6-digit tiers (none for
 *   "Biology", "Engineering", "pre-med": those stay at 4 digits)
 *
 * Order: nicknames (synonyms the form search needs: CS, bio, poli sci...), tracks (pre-med, pre-law: not majors; they
 * map to the majors students take for them), broad majors (a family's name: the 2-digit family), then a code, an exact
 * group or program title, then the best word overlap with
 * a group's title or program titles, above a floor. Unknown text maps to nothing (never a guess at random).
 */

import { CIP_GROUPS } from "./cipCodes.js";
import { isKnownCip6, normalizeCip6 } from "./cip6.js";
import { CIP6_TITLES } from "./cip6Titles.js";

export const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

/** Nicknames and tracks, normalized (see `norm`). Values are 4-digit groups, most typical first. */
const NICKNAMES: Readonly<Record<string, readonly string[]>> = {
  cs: ["1107"],
  "comp sci": ["1107"],
  "computer science": ["1107"],
  compsci: ["1107"],
  swe: ["1409"],
  "software engineering": ["1409"],
  "data science": ["3070"],
  ai: ["1101", "1107"],
  "artificial intelligence": ["1101"],
  bio: ["2601"],
  biology: ["2601"],
  chem: ["4005"],
  physics: ["4008"],
  math: ["2701"],
  maths: ["2701"],
  stats: ["2705"],
  econ: ["4506"],
  economics: ["4506"],
  "poli sci": ["4510"],
  polisci: ["4510"],
  "political science": ["4510"],
  psych: ["4201"],
  psychology: ["4201"],
  neuro: ["2615", "4227"],
  neuroscience: ["2615", "4227"],
  nursing: ["5138"],
  business: ["5202"],
  finance: ["5208"],
  accounting: ["5203"],
  marketing: ["5214"],
  "international relations": ["4509"],
  ir: ["4509"],
  english: ["2301"],
  history: ["5401"],
  philosophy: ["3801"],
  "film": ["5006"],
  music: ["5009"],
  art: ["5007"],
  "studio art": ["5007"],
  architecture: ["0402"],
  "mechanical engineering": ["1419"],
  mech: ["1419"],
  "mech e": ["1419"],
  "electrical engineering": ["1410"],
  ee: ["1410"],
  "civil engineering": ["1408"],
  "chemical engineering": ["1407"],
  "biomedical engineering": ["1405"],
  bme: ["1405"],
  "aerospace engineering": ["1402"],
  "public health": ["5122"],
  "environmental science": ["0301"],
  "marine biology": ["2613"],
  kinesiology: ["3105"],
  journalism: ["0904"],
  communications: ["0901"],
  "comms": ["0901"],
  // Majors word overlap got wrong (review of #269): each checked against the CIP 2020 titles.
  "health science": ["5100"],
  "health sciences": ["5100"],
  "urban studies": ["4512"],
  aerospace: ["1402"],
  "applied math": ["2703"],
  "applied mathematics": ["2703"],
  entrepreneurship: ["5207"],
  spanish: ["1609"],
  french: ["1609"],
  italian: ["1609"],
  "physical therapy": ["5123"],
  "occupational therapy": ["5123"],
  management: ["5202"],
  "business administration": ["5202"],
  cybersecurity: ["1110"],
  "cyber security": ["1110"],
  classics: ["1612"],
  "gender studies": ["0502"],
  "womens studies": ["0502"],
  "global studies": ["3020"],
  mechatronics: ["1442"],
  robotics: ["1442"],
  nutrition: ["3019", "5131"],
  pharmacy: ["5120"],
  theatre: ["5005"],
  theater: ["5005"],
  drama: ["5005"],
  "exercise science": ["3105"],
  "sports management": ["3105"],
  "sport management": ["3105"],
  geology: ["4006"],
  "earth science": ["4006"],
  "biological sciences": ["2601"],
  "biological science": ["2601"],
  zoology: ["2607"],
  "religious studies": ["3802"],
  religion: ["3802"],
  "media studies": ["0901"],
};

/**
 * Pre-professional tracks: not majors (spec "Majors": the UI says so). Each maps to the majors students usually take
 * for it (4-digit groups, most typical first) and to text added to the student's interest vector, so the opportunity
 * catalog (advising programs, shadowing, pre-law societies) is searched for it.
 */
export type Track = { key: string; label: string; cips: readonly string[]; opportunityText: string };
export const TRACKS: readonly Track[] = [
  {
    key: "pre_med",
    label: "Pre-med",
    cips: ["2601", "2602", "4005"],
    opportunityText: "Pre-medical and pre-health advising, clinical volunteering, physician shadowing, health professions preparation",
  },
  {
    key: "pre_law",
    label: "Pre-law",
    cips: ["4510", "3801", "5401"],
    opportunityText: "Pre-law advising, mock trial, moot court, law school preparation",
  },
  {
    key: "pre_vet",
    label: "Pre-vet",
    cips: ["0109", "2601"],
    opportunityText: "Pre-veterinary advising, animal science research, veterinary clinic experience",
  },
  {
    key: "pre_dental",
    label: "Pre-dental",
    cips: ["2601", "2602"],
    opportunityText: "Pre-dental and pre-health advising, dental shadowing, health professions preparation",
  },
];
/** Normalized spellings of each track (see `norm`). */
const TRACK_NAMES: Readonly<Record<string, Track>> = Object.fromEntries(
  TRACKS.flatMap((t) => {
    const stem = t.key.replace("pre_", "");
    const long = stem === "med" ? ["medicine", "medical"] : stem === "vet" ? ["veterinary"] : stem === "dental" ? ["dentistry"] : [];
    return [stem, ...long].flatMap((w) => [`pre ${w}`, `pre${w}`]).map((n) => [n, t]);
  })
);

/** The track a typed major names ("pre-med", "Pre Law"), else null. */
export const trackOf = (text: string): Track | null => TRACK_NAMES[norm(text)] ?? null;

/**
 * The 2-digit CIP 2020 families, short names. A broad major ("Engineering", "Social Sciences") maps to its whole family
 * (the 2-digit code), not to one group: a school passes the Majors dealbreaker with any program in it (review
 * follow-up, 2026-12-28).
 */
export const CIP_FAMILIES: Readonly<Record<string, string>> = {
  "01": "Agriculture",
  "03": "Natural Resources and Conservation",
  "04": "Architecture",
  "05": "Area, Ethnic, Cultural and Gender Studies",
  "09": "Communication and Journalism",
  "11": "Computer and Information Sciences",
  "13": "Education",
  "14": "Engineering",
  "15": "Engineering Technologies",
  "16": "Foreign Languages and Linguistics",
  "19": "Family and Consumer Sciences",
  "22": "Legal Studies",
  "23": "English Language and Literature",
  "24": "Liberal Arts and Humanities",
  "26": "Biological and Biomedical Sciences",
  "27": "Mathematics and Statistics",
  "30": "Interdisciplinary Studies",
  "31": "Parks, Recreation and Kinesiology",
  "38": "Philosophy and Religious Studies",
  "40": "Physical Sciences",
  "42": "Psychology",
  "43": "Homeland Security, Law Enforcement and Firefighting",
  "44": "Public Administration and Social Service",
  "45": "Social Sciences",
  "50": "Visual and Performing Arts",
  "51": "Health Professions",
  "52": "Business, Management and Marketing",
  "54": "History",
};

/** Broad words for a family, normalized, beside each family's own short name. */
const BROAD: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(CIP_FAMILIES).map(([code, name]) => [norm(name), code])),
  engineering: "14",
  "engineering technology": "15",
  "social science": "45",
  "physical science": "40",
  "health professions": "51",
  "health care": "51",
  healthcare: "51",
  "fine arts": "50",
  "performing arts": "50",
  arts: "50",
  "foreign languages": "16",
  languages: "16",
  linguistics: "16",
  humanities: "24",
  "liberal arts": "24",
  agriculture: "01",
  "natural resources": "03",
  interdisciplinary: "30",
  "interdisciplinary studies": "30",
  "legal studies": "22",
};

/** True for a 2-digit family code (a broad major), false for a 4-digit group. */
export const isFamily = (cip: string) => cip.length === 2;

const STOP = new Set(["and", "of", "the", "in", "for", "general", "studies", "science", "sciences", "a", "an", "to", "or", "other", "related", "major", "majors", "program", "programs", "degree", "ba", "bs"]);

const words = (s: string) => new Set(norm(s).split(" ").filter((w) => w.length > 1 && !STOP.has(w)));

type Indexed = { code: string; titles: string[]; wordSets: Set<string>[] };
const INDEX: Indexed[] = CIP_GROUPS.map(([code, title, aliases]) => {
  const titles = [title, ...aliases].map(norm);
  return { code, titles, wordSets: [title, ...aliases].map(words) };
});

/** The word-overlap floor: half the major's words and half the title's (Dice coefficient). */
const MIN_OVERLAP = 0.5;

/** The 4-digit groups a typed major points at (at most 3; empty when nothing fits well enough). */
/** A typed major's groups; "Psychology/Neuroscience" (a slash) is each part's groups together. */
export function majorToCips(text: string): string[] {
  const whole = oneMajorToCips(text);
  if (whole.length || !text.includes("/")) return whole;
  return [...new Set(text.split("/").flatMap(oneMajorToCips))];
}

function oneMajorToCips(text: string): string[] {
  const n = norm(text);
  if (!n) return [];
  const nick = NICKNAMES[n];
  if (nick) return [...nick];
  const track = TRACK_NAMES[n];
  if (track) return [...track.cips];
  const family = BROAD[n];
  if (family) return [family];
  if (/^\d{2}$/.test(n) && CIP_FAMILIES[n]) return [n];
  if (/^\d{2}\.?\d{2}(\d{2})?$/.test(n.replace(/\s/g, ""))) {
    const code = n.replace(/\D/g, "").slice(0, 4);
    return INDEX.some((g) => g.code === code) ? [code] : [];
  }
  const exact = INDEX.find((g) => g.titles.includes(n));
  if (exact) return [exact.code];
  const want = words(text);
  if (want.size === 0) return [];
  let best: { code: string; score: number } | null = null;
  for (const g of INDEX) {
    for (const ws of g.wordSets) {
      if (ws.size === 0) continue;
      let shared = 0;
      for (const w of want) if (ws.has(w)) shared++;
      // One shared word is a match only when both sides are that one word: "Health Science" must not become
      // "Animal Health", nor "Urban Studies" "Urban Forestry" (review of #269).
      if (shared < 2 && !(shared === 1 && want.size === 1 && ws.size === 1)) continue;
      const score = (2 * shared) / (want.size + ws.size);
      if (score > (best?.score ?? 0)) best = { code: g.code, score };
    }
  }
  return best && best.score >= MIN_OVERLAP ? [best.code] : [];
}

/**
 * CIP credits. Without 6-digit data (the student's major names no specific program, or the school has no completions
 * rows): same 4-digit group 1.0, same family 0.4, as before. With both (spec "Majors"): same 6-digit code `cip6` 1.0,
 * same group only `group6` 0.7, same family 0.4.
 */
export const MAJOR_CREDIT = { group: 1.0, family: 0.4, cip6: 1.0, group6: 0.7 } as const;

/**
 * Whether a school's codes cover one student code: a 4-digit group needs that group; a 2-digit family (a broad major)
 * is covered by the family itself or any group in it.
 */
export function covers(schoolCips: ReadonlySet<string>, cip: string): boolean {
  if (schoolCips.has(cip)) return true;
  if (!isFamily(cip)) return false;
  for (const s of schoolCips) if (s.startsWith(cip)) return true;
  return false;
}

/**
 * The best credit any of the student's codes earns against the school's codes: 1.0 for the same group (or, for a broad
 * major, anything in its family), 0.4 for the same 2-digit family only, else 0.
 */
export function majorCredit(studentCips: readonly string[], schoolCips: ReadonlySet<string>): number {
  let best = 0;
  for (const c of studentCips) {
    if (covers(schoolCips, c)) return MAJOR_CREDIT.group;
    for (const s of schoolCips) if (s.slice(0, 2) === c.slice(0, 2)) best = MAJOR_CREDIT.family;
  }
  return best;
}

/**
 * True when the school offers the same 4-digit group as one of the student's codes, or for a broad major any group of
 * its family (a dealbreaker passes only then).
 */
export const offersGroup = (studentCips: readonly string[], schoolCips: ReadonlySet<string>) => studentCips.some((c) => covers(schoolCips, c));

/**
 * Nicknames that name one specific 6-digit program (list builder v2, 6-digit majors). Each code's 4-digit group must be
 * one `majorToCips` gives for the same text (a unit test checks it). Most 6-digit codes come from an exact program
 * title instead (see `majorToCip6s`); this list is only for short names that aren't titles.
 */
const NICKNAMES6: Readonly<Record<string, readonly string[]>> = {
  cs: ["110701"],
  "comp sci": ["110701"],
  compsci: ["110701"],
  "marine biology": ["261302"],
  // Both programs the 4-digit nickname covers (26.15 and 42.27), so neither group drops to 0.7.
  neuroscience: ["261501", "422706"],
  swe: ["140903"],
  "software engineering": ["140903"],
  mech: ["141901"],
  "mech e": ["141901"],
  ee: ["141001"],
  "electrical engineering": ["141001"],
  bme: ["140501"],
  "biomedical engineering": ["140501"],
};

let cip6ByTitle: Map<string, string[]> | null = null;
function cip6Titles(): Map<string, string[]> {
  if (!cip6ByTitle) {
    cip6ByTitle = new Map();
    for (const [code, title] of CIP6_TITLES) {
      const n = norm(title);
      cip6ByTitle.set(n, [...(cip6ByTitle.get(n) ?? []), code]);
    }
  }
  return cip6ByTitle;
}

let multiGroupTitles: Set<string> | null = null;
/**
 * Normalized titles of 4-digit groups holding more than one 6-digit program, with and without CIP's ", General". In 21
 * such groups the group's title is word-for-word one program's title too ("Journalism" is 09.04 and 09.0401): that name
 * is what search offers for the whole group, so it must stay at 4 digits or the group's other programs drop to 0.7.
 */
function multiProgramGroupTitles(): Set<string> {
  if (!multiGroupTitles) {
    const programs = new Map<string, number>();
    for (const [code] of CIP6_TITLES) programs.set(code.slice(0, 4), (programs.get(code.slice(0, 4)) ?? 0) + 1);
    multiGroupTitles = new Set();
    for (const [code, title] of CIP_GROUPS) {
      if ((programs.get(code) ?? 0) < 2) continue;
      multiGroupTitles.add(norm(title));
      multiGroupTitles.add(norm(title.replace(/,\s*General$/i, "")));
    }
  }
  return multiGroupTitles;
}

function oneMajorToCip6s(text: string): string[] {
  const n = norm(text);
  if (!n) return [];
  const nick = NICKNAMES6[n];
  if (nick) return [...nick];
  const code = normalizeCip6(text);
  if (code) return isKnownCip6(code) ? [code] : [];
  if (multiProgramGroupTitles().has(n)) return [];
  return [...(cip6Titles().get(n) ?? [])];
}

/**
 * The 6-digit programs a typed major names, when it names a specific one: a 6-digit code ("26.1302"), a program's exact
 * CIP 2020 title ("Marine Biology and Biological Oceanography", "Computer Science"), or a nickname above. Empty for a
 * group-level or broad name ("Biology", "Economics", "Engineering"), including a several-program group's own title even
 * when a program shares it ("Journalism", "Philosophy"), a track or unknown text: those keep the 4-digit
 * match exactly as before. Only codes inside one of `majorToCips(text)`'s groups are kept, so the 6-digit level only
 * ever refines the 4-digit one (spec "Majors": same 6-digit 1.0, same group 0.7, same family 0.4), and only when every
 * one of those groups has a named program (else [] : a group meant whole must not drop to 0.7).
 */
export function majorToCip6s(text: string): string[] {
  const groups = majorToCips(text);
  if (!groups.length || groups.some(isFamily) || trackOf(text) || multiProgramGroupTitles().has(norm(text))) return [];
  let codes = oneMajorToCip6s(text);
  if (!codes.length && text.includes("/") && !oneMajorToCips(text).length) {
    // "A/B": 6-digit only when EVERY part names a program; a group-level part ("Psychology") keeps the whole major at 4
    // digits, or that part's own group would drop to 0.7.
    const parts = text.split("/").map(oneMajorToCip6s);
    codes = parts.every((p) => p.length) ? parts.flat() : [];
  }
  const kept = [...new Set(codes)].filter((c) => groups.includes(c.slice(0, 4)));
  // Every group the major maps to needs one of its programs named; otherwise a group the student meant whole would
  // drop from 1.0 to 0.7, so the major stays at 4 digits.
  return groups.every((g) => kept.some((c) => c.startsWith(g))) ? kept : [];
}
