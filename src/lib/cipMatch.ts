/**
 * A typed major to CIP codes, and how well a school's programs cover a student's majors (list builder v2, spec
 * "Majors": match levels, and the review's 4-digit start). Pure.
 *
 *   majorToCips("CS") -> ["1107"]; ("Marine Biology") -> ["2613"]; ("pre-med") -> a track: related majors
 *   majorCredit(["1107"], schoolCodes): same 4-digit group 1.0, same 2-digit family 0.4, else 0
 *
 * Order: nicknames (synonyms the form search needs: CS, bio, poli sci...; pre-med and pre-law are tracks, not majors,
 * and map to the majors students take for them), then an exact group or program title, then the best word overlap with
 * a group's title or program titles, above a floor. Unknown text maps to nothing (never a guess at random).
 */

import { CIP_GROUPS } from "./cipCodes.js";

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
  "pre med": ["2601", "2602", "4005"],
  premed: ["2601", "2602", "4005"],
  "pre medicine": ["2601", "2602", "4005"],
  "pre law": ["4510", "3801", "5401"],
  prelaw: ["4510", "3801", "5401"],
  "pre vet": ["0109", "2601"],
  "pre dental": ["2601", "2602"],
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

const STOP = new Set(["and", "of", "the", "in", "for", "general", "studies", "science", "sciences", "a", "an", "to", "or", "other", "related", "major", "majors", "program", "programs", "degree", "ba", "bs"]);

export const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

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

export const MAJOR_CREDIT = { group: 1.0, family: 0.4 } as const;

/** The best credit any of the student's codes earns against the school's codes: 1.0 group, 0.4 family, else 0. */
export function majorCredit(studentCips: readonly string[], schoolCips: ReadonlySet<string>): number {
  let best = 0;
  for (const c of studentCips) {
    if (schoolCips.has(c)) return MAJOR_CREDIT.group;
    for (const s of schoolCips) if (s.slice(0, 2) === c.slice(0, 2)) best = MAJOR_CREDIT.family;
  }
  return best;
}

/** True when the school offers the same 4-digit group as one of the student's codes (a dealbreaker passes only then). */
export const offersGroup = (studentCips: readonly string[], schoolCips: ReadonlySet<string>) => studentCips.some((c) => schoolCips.has(c));
