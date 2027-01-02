/**
 * Which student an uploaded file is for, from its filename and printed text. Pure: no model, no I/O; the text is
 * read here and dropped, and only a student id from the list passed in ever comes back.
 *
 * A student can see the files in their folder, so a wrong answer shows one family's file to another. Every doubt
 * therefore answers null and the Consultant picks:
 *
 * - Only a full name counts: first (or a usual nickname) and last, in either order. A first name or a surname alone
 *   never does.
 * - In the text the name must sit where a file says whose it is: after "Student:", "Name:", "Recommendation for", or
 *   alone at the top of the page. A name in passing, or as a parent, sibling, teacher or the person signing a letter,
 *   is not evidence.
 * - Any sign of a second student on the roster (two of the same name, or both named in the file) answers null, and so
 *   does a "Student:" or "Name:" line that names somebody else.
 */

import { nicknamesOf, normalizeName } from "./imports/names.js";

/** `active: false` (an archived student) is never suggested, but still counts as a second person of that name. */
export type StudentOnRoster = { id: string; name: string | null; active: boolean };
export type StudentGuess = { id: string; basis: "text" | "filename" };

type Person = { id: string; active: boolean; firsts: Set<string>; lasts: Set<string>; anyLast: Set<string>; suffix: string | null };
type Token = { n: string; start: number; end: number; capital: boolean };
/** One place a person is named: tokens `from` to `to` (exclusive), `clear` when the whole name fits with nothing odd beside it. */
type Mention = { person: Person; from: number; to: number; clear: boolean };

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const SUFFIXES = new Map([["jr", "jr"], ["sr", "sr"], ["ii", "ii"], ["iii", "iii"], ["iv", "iv"]]);

/** Words that describe a file, never part of a person's name beside it. */
const FILE_WORDS = set(`
  transcript transcripts official unofficial academic resume cv curriculum vitae essay essays draft drafts final version v copy scan scanned
  report reports score scores sat act psat ap ib test tests testing grade grades gpa college colleges list lists activity activities
  extracurricular extracurriculars common app application personal statement supplement supplemental supplements letter letters rec recs
  recommendation of for the iep plan tax taxes return fafsa css profile financial aid award awards student students applicant candidate name names
  full legal new updated revised signed form forms school high hs junior senior sophomore freshman fall spring summer winter semester year
  class doc document documents file files notes schedule certificate evaluation information info record records
  first middle last print printed signature male female enrolled enrollment district county state
  birth date dob id number address gender phone email counselor ceeb code page
`);

/** People around a student. A name near one of these is not the student the file is about. */
const OTHERS = `sibling|siblings|brother|sister|twin|parent|parents|mother|father|mom|mum|dad|guardian|spouse|dependent|dependents|household|family|counselor|counsellor|consultant|teacher|professor|tutor|coach|mentor|advisor|adviser|principal|registrar|recommender|recommenders|reference|references|supervisor|friend|partner|roommate|classmate|emergency`;
const OTHERS_RE = new RegExp(`\\b(?:${OTHERS})\\b`, "i");
/** In a filename these too: who wrote or sent it. */
const FILENAME_OTHERS = new Set([...OTHERS.split("|"), "from", "by", "mr", "mrs", "ms", "miss", "dr", "prof"]);

const LETTER_RE = /\b(?:to whom it may concern|sincerely|dear|(?:best|kind|warm) regards|highly recommend|i recommend|recommend (?:him|her|them)|letter of recommendation)\b/i;
const SIGN_OFF_RE = /\b(?:sincerely|regards|respectfully|yours truly|signed|signature)\b/i;

// What stands right before a name that the file is about. Tested on the part of the line before the name.
const STUDENT_LABEL = /(?:^|[^\p{L}\s])\s*(?:(?:student|applicant|candidate|learner|examinee|test[ -]taker)(?:['’]s)?(?:\s+(?:full|legal))?\s*(?:name\s*[:\-–]?|:)|re\s*:)\s*$|(?:^|\P{L})(?:transcript|recommendation|score report|evaluation)\s+(?:for|of)\s*:?\s*$/iu;
const NAME_LABEL = /(?:^|[^\p{L}\s])\s*(?:(?:full|legal|preferred)\s+)?name\s*[:\-–]?\s*$/iu;
// The same labels with a value after them, to see who a file says it is about.
const STUDENT_WORD = /student|applicant|candidate|learner|examinee|taker/i;
const NAMED_LABEL = /(?:^|[^\p{L}\s])\s*(?:(?:student|applicant|candidate|learner|examinee|test[ -]taker)(?:['’]s)?(?:\s+(?:full|legal))?\s*(?:name\s*[:\-–]?|:)|(?:(?:full|legal)\s+)?name\s*:)/giu;

const HEADER_LINES = 5;
/** How far back a word like "Parent" still describes an unlabelled name. */
const NEAR = 200;
const LINE_MAX = 2_000;

const clean = (s: string) => normalizeName(s).replace(/[^\p{L}]/gu, "");

function personOf(s: StudentOnRoster): Person | null {
  const raw = s.name ?? "";
  // "Maya (May) Chen": the name they go by.
  const goesBy = [...raw.matchAll(/[("“]([^)"”]+)[)"”]/g)].map((m) => clean(m[1]!)).filter(Boolean);
  const plain = raw.replace(/[("“][^)"”]*[)"”]/g, " ");
  const comma = plain.split(",");
  const ordered = comma.length === 2 && !SUFFIXES.has(clean(comma[1]!)) ? `${comma[1]} ${comma[0]}` : plain;
  const words = ordered.split(/\s+/).map(clean).filter(Boolean);
  let suffix: string | null = null;
  while (words.length > 2 && SUFFIXES.has(words.at(-1)!)) suffix = words.pop()!;
  const first = words[0];
  if (!first) return null;
  const surnames = words.slice(1);
  // A whole name in one word (李明) can't be split; a single Latin word is only a first name, which never counts.
  const whole = surnames.length === 0 && !/[a-z]/.test(first) && first.length >= 2;
  if (surnames.length === 0 && !whole) return null;
  const firsts = new Set([first, ...nicknamesOf(first), ...goesBy]);
  if (surnames.length > 1) firsts.add(first + surnames[0]); // "Mary Ann Smith" written "MaryAnn Smith"
  const lasts = new Set(surnames.map((_, i) => surnames.slice(i).join("")).filter((l) => l.length > 1));
  return { id: s.id, active: s.active, firsts, lasts, anyLast: new Set([...lasts, ...surnames.filter((l) => l.length > 1)]), suffix };
}

function tokensOf(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{M}'’]+/gu)].flatMap((m) => {
    const n = clean(m[0].replace(/['’]s$/i, ""));
    return n ? [{ n, start: m.index, end: m.index + m[0].length, capital: /^\p{Lu}|^\p{Lo}/u.test(m[0]) }] : [];
  });
}

/** Who each first name and surname could be. */
type Index = { people: Person[]; firsts: Map<string, Person[]>; lasts: Map<string, Person[]> };

function indexOf(people: Person[]): Index {
  const index = (names: (p: Person) => Set<string>) => {
    const out = new Map<string, Person[]>();
    for (const p of people) for (const n of names(p)) out.set(n, [...(out.get(n) ?? []), p]);
    return out;
  };
  return { people, firsts: index((p) => p.firsts), lasts: index((p) => p.anyLast) };
}

/** Every place on one line (or in the filename) that names someone on the roster. */
function mentionsIn(line: string, tokens: Token[], index: Index, isFilename: boolean): Mention[] {
  const gap = (a: Token, b: Token) => line.slice(a.end, b.start);
  const beside = (a: Token, b: Token) => (isFilename ? /^[\s._-]{0,2}$/ : /^(?:\s{1,3}|\.\s{0,2}|-)$/).test(gap(a, b));
  const comma = (a: Token, b: Token) => /^\s{0,2},\s{0,2}$/.test(gap(a, b));
  /** Up to four words from `i`, joined without spaces ("De La Cruz" is "delacruz"), and where each run ends. */
  const runs = (i: number): { word: string; end: number }[] => {
    const out: { word: string; end: number }[] = [];
    let word = "";
    for (let j = i; j < tokens.length && j < i + 4; j++) {
      if (j > i && !beside(tokens[j - 1]!, tokens[j]!)) break;
      word += tokens[j]!.n;
      out.push({ word, end: j + 1 });
    }
    return out;
  };

  const out: Mention[] = [];
  const add = (person: Person, from: number, to: number, last: string | null, order: "first-last" | "last-first" | "last, first") => {
    const before = tokens[from - 1];
    const end = tokens[to - 1]!;
    const after = tokens[to];
    const suffix = after && beside(end, after) ? (SUFFIXES.has(after.n) ? after.n : null) : null;
    const known = (t: Token) => FILE_WORDS.has(t.n) || (!isFilename && !t.capital);
    // "Anna Maya Chen" and "Park, Maya Chen" are not Maya Chen.
    const starts = !before || known(before) || !(beside(before, tokens[from]!) || comma(before, tokens[from]!));
    // "Maya Chen-Ramirez" is not Maya Chen; "Lee Jordan Smith" is not Jordan Lee.
    const ends =
      !after || suffix !== null ||
      (!isFilename && gap(end, after) === "-" ? false : order !== "last-first" || !beside(end, after) || after.n.length === 1 || known(after));
    out.push({ person, from, to, clear: starts && ends && suffix === person.suffix && (last === null || person.lasts.has(last)) });
  };

  tokens.forEach((_, i) => {
    for (const one of runs(i)) {
      for (const p of index.firsts.get(one.word) ?? []) {
        if (p.anyLast.size === 0) {
          add(p, i, one.end, null, "first-last");
          continue;
        }
        // Straight on to the surname, or past a middle initial (in printed text, a middle name).
        const middle = tokens[one.end];
        if (!middle || !beside(tokens[one.end - 1]!, middle)) continue;
        for (const two of runs(one.end)) if (p.anyLast.has(two.word)) add(p, i, two.end, two.word, "first-last");
        const surname = tokens[one.end + 1];
        if (!surname || !beside(middle, surname)) continue;
        if (middle.n.length > 1 && (isFilename || !middle.capital || FILE_WORDS.has(middle.n))) continue;
        for (const two of runs(one.end + 1)) if (p.anyLast.has(two.word)) add(p, i, two.end, two.word, "first-last");
      }
      for (const p of index.lasts.get(one.word) ?? []) {
        const first = tokens[one.end];
        if (!first) continue;
        const order = comma(tokens[one.end - 1]!, first) ? "last, first" : isFilename && beside(tokens[one.end - 1]!, first) ? "last-first" : null;
        if (!order) continue;
        for (const two of runs(one.end)) if (p.firsts.has(two.word)) add(p, i, two.end, one.word, order);
      }
    }
  });
  // "Ana Garcia" inside "Ana Garcia Lopez" is the longer name, when that one is clear.
  return out.filter((m) => !out.some((o) => o.clear && o.person !== m.person && o.from <= m.from && o.to >= m.to && o.to - o.from > m.to - m.from));
}

type Evidence = {
  /** Everyone named anywhere, clearly or not. */
  named: Set<Person>;
  /** Named where the file says whose it is. */
  clear: Set<Person>;
  /** Only named as a letter's writer: its letterhead or its signature. */
  writer: Set<Person>;
  /** A "Student:" or "Name:" line that isn't this person. */
  otherThan: (p: Person) => boolean;
};

/** Lines of the text, with long runs of spaces shortened and a very long line cut up, so no pattern below runs away. */
function linesOf(text: string): { line: string; fresh: boolean }[] {
  return text.split(/\r\n|[\n\r\u2028\u2029]/).flatMap((raw) => {
    const line = raw.replace(/\s{4,}/g, "    ");
    if (line.trim() === "") return [];
    const out = [];
    for (let i = 0; i < line.length; i += LINE_MAX) out.push({ line: line.slice(i, i + LINE_MAX), fresh: i === 0 });
    return out;
  });
}

/** The name a "Student:" or "Name:" label is followed by, as words; empty when it isn't a name. */
function labelValue(after: string): string[] {
  const words: string[] = [];
  for (const t of tokensOf(after.split(/[:\d|;(]|\s{3,}/)[0]!)) {
    if (!t.capital || FILE_WORDS.has(t.n)) break;
    words.push(t.n);
  }
  return words;
}

function readText(text: string, index: Index, letter: boolean): Evidence {
  const named = new Set<Person>();
  const clear = new Set<Person>();
  const writer = new Set<Person>();
  const labelled: string[][] = [];
  let count = 0;
  let previous = "";
  let near = "";
  let labelAbove = false;
  for (const { line, fresh } of linesOf(text)) {
    count += 1;
    const top = fresh && count <= HEADER_LINES;
    const tokens = tokensOf(line);
    for (const m of mentionsIn(line, tokens, index, false)) {
      named.add(m.person);
      const before = line.slice(0, tokens[m.from]!.start).slice(-NEAR);
      const after = line.slice(tokens[m.to - 1]!.end).slice(0, NEAR);
      const around = `${near}\n${before}`.slice(-NEAR);
      const alone = fresh && tokens[m.from]!.start < 5 && before.trim() === "";
      if (letter && ((alone && top) || SIGN_OFF_RE.test(around))) writer.add(m.person);
      if (!m.clear) continue;
      if (STUDENT_LABEL.test(before) || (alone && STUDENT_LABEL.test(previous))) clear.add(m.person);
      else if (OTHERS_RE.test(around) || OTHERS_RE.test(after)) continue;
      else if (NAME_LABEL.test(before) || (alone && NAME_LABEL.test(previous))) clear.add(m.person);
      // Alone at the top, as on a resume or an essay: nothing after it but contact details or "Resume".
      else if (!letter && alone && top && (/^\s*(?:$|[|•·–—(\d]|[\w.+-]+@)/.test(after) || tokens.slice(m.to).every((t) => FILE_WORDS.has(t.n) || SUFFIXES.has(t.n) || t.n.length === 1))) clear.add(m.person);
    }
    if (named.size > 1) break; // already two students: nothing more to learn
    if (labelAbove) labelled.push(labelValue(line));
    labelAbove = false;
    for (const label of line.matchAll(NAMED_LABEL)) {
      // "Parent" then "Name: Wei Chen" says who the parent is, not the student.
      const around = `${near}\n${line.slice(0, label.index)}`.slice(-NEAR);
      if (!STUDENT_WORD.test(label[0]) && OTHERS_RE.test(around)) continue;
      const after = line.slice(label.index + label[0].length);
      if (after.trim() === "") labelAbove = true;
      else labelled.push(labelValue(after));
    }
    previous = line.trim().slice(-NEAR);
    near = `${near}\n${line}`.slice(-NEAR);
  }
  const isPerson = (words: string[], p: Person) => {
    const has = (names: Set<string>) => words.some((_, i) => [1, 2, 3, 4].some((n) => i + n <= words.length && names.has(words.slice(i, i + n).join(""))));
    return has(p.firsts) && (p.anyLast.size === 0 || words.filter((w) => w.length > 1).length === 1 || has(p.anyLast));
  };
  return { named, clear, writer, otherThan: (p) => labelled.some((words) => words.length > 0 && !isPerson(words, p)) };
}

/** The one student this file is clearly about, or null for the Consultant to pick. */
export function guessStudent(input: { filename: string; text: string | null; kind: string | null; roster: readonly StudentOnRoster[] }): StudentGuess | null {
  const people = input.roster.flatMap((s) => personOf(s) ?? []);
  if (people.length === 0) return null;

  const filename = input.filename
    .normalize("NFC")
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  const words = tokensOf(filename);
  const index = indexOf(people);
  const inName = mentionsIn(filename, words, index, true);
  const text = input.text ?? "";
  const letter = input.kind === "recommendation-letter" || LETTER_RE.test(text);
  const inText = readText(text, index, letter);

  const named = new Set([...inName.map((m) => m.person), ...inText.named]);
  if (named.size !== 1) return null;
  const person = [...named][0]!;
  if (!person.active || inText.otherThan(person)) return null;

  if (inText.clear.has(person)) return { id: person.id, basis: "text" };

  // The filename alone: nobody else's role or first name in it, and not the writer of the letter inside.
  const mention = inName.find((m) => m.clear);
  if (!mention || inText.writer.has(person) || words.some((w) => FILENAME_OTHERS.has(w.n))) return null;
  const rest = words.filter((_, i) => !inName.some((m) => i >= m.from && i < m.to));
  if (rest.some((w) => people.some((p) => p !== person && p.firsts.has(w.n)))) return null;
  return { id: person.id, basis: "filename" };
}
