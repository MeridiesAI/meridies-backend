/**
 * What a file probably is (spec §4.3.1): a Drive or OneDrive pick, and every upload (Files, My documents,
 * hand-ins; `POST /files/documents/guess` and `POST /files/documents` without a kind). Pure, no model, no I/O:
 * filename, Google file type, printed phrases and the shape of the text (a resume's section headings, a
 * spreadsheet's activity columns, an essay's paragraphs). The text it reads is used here and dropped; `matched`
 * is one of our own labels below, never document text. A sensitive signal anywhere wins, so a doubtful file errs
 * toward being kept out of AI.
 */

export type GuessKind =
  | "transcript" | "test-report" | "financial" | "iep-504"
  | "award-letter" | "recommendation-letter" | "resume" | "activity-list" | "essay";

export type KindGuess = {
  kind: GuessKind | null;
  basis: "text" | "filename" | "type" | null;
  matched: string | null;
  textFound: boolean;
  keepOut: boolean;
};

export const GUESS_TEXT_LIMIT = 20_000;
export const GUESS_PAGES = 3;

const SENSITIVE: readonly GuessKind[] = ["financial", "iep-504"];

type Rule = { kind: GuessKind; label: string; re: RegExp };

// Order matters only for picking the label shown; kinds are counted by distinct labels.
const TEXT_RULES: Rule[] = [
  { kind: "financial", label: "Form 1040", re: /\bform\s+1040\b/i },
  { kind: "financial", label: "W-2", re: /\bW-2\b/i },
  { kind: "financial", label: "1099", re: /\b(?:form\s+1099|1099-[a-z]{1,4})\b/i },
  { kind: "financial", label: "Student Aid Report", re: /\bstudent\s+aid\s+report\b/i },
  { kind: "financial", label: "FAFSA", re: /\bFAFSA\b/i },
  { kind: "financial", label: "Free Application for Federal Student Aid", re: /\bfree\s+application\s+for\s+federal\s+student\s+aid\b/i },
  { kind: "financial", label: "CSS Profile", re: /\bCSS\s+profile\b/i },
  { kind: "financial", label: "tax return", re: /\btax\s+return\b/i },
  { kind: "iep-504", label: "Individualized Education Program", re: /\bindividuali[sz]ed\s+education\s+(?:program|plan)\b/i },
  { kind: "iep-504", label: "504 Plan", re: /\b504\s+plan\b/i },
  { kind: "iep-504", label: "Section 504", re: /\bsection\s+504\b/i },
  { kind: "iep-504", label: "IEP", re: /\bIEP\b/i },
  { kind: "transcript", label: "Official Transcript", re: /\bofficial\s+transcript\b/i },
  { kind: "transcript", label: "Unofficial Transcript", re: /\bunofficial\s+transcript\b/i },
  { kind: "transcript", label: "Academic Transcript", re: /\bacademic\s+transcript\b/i },
  { kind: "transcript", label: "Cumulative GPA", re: /\bcumulative\s+gpa\b/i },
  { kind: "test-report", label: "Score Report", re: /\bscore\s+report\b/i },
  { kind: "test-report", label: "College Board", re: /\bcollege\s+board\b/i },
  { kind: "test-report", label: "SAT score", re: /\bSAT\b[^.\n]{0,40}\bscores?\b/ },
  { kind: "test-report", label: "ACT score", re: /\bACT\b[^.\n]{0,40}\bscores?\b/ },
  { kind: "test-report", label: "AP Scores", re: /\bAP\s+scores\b/i },
  { kind: "award-letter", label: "Financial Aid Award", re: /\bfinancial\s+aid\s+award\b/i },
  { kind: "award-letter", label: "Award Letter", re: /\baward\s+letter\b/i },
  { kind: "award-letter", label: "Offer of Financial Aid", re: /\boffer\s+of\s+financial\s+aid\b/i },
  { kind: "recommendation-letter", label: "Letter of Recommendation", re: /\bletter\s+of\s+recommendation\b/i },
  { kind: "recommendation-letter", label: "Recommendation for", re: /\brecommendation\s+for\b/i },
  { kind: "resume", label: "Resume", re: /\br[eé]sum[eé]\b/i },
  { kind: "resume", label: "Curriculum Vitae", re: /\bcurriculum\s+vitae\b/i },
  { kind: "activity-list", label: "Activities List", re: /\b(?:activities|activity)\s+list\b/i },
  { kind: "activity-list", label: "Extracurricular Activities", re: /\bextracurricular\s+activities\b/i },
  // The Common App's own columns, as an exported or hand-made list prints them.
  { kind: "activity-list", label: "Hours per week", re: /\b(?:hours?|hrs?)\s*(?:per|\/|a)\s*(?:week|wk)\b/i },
  { kind: "activity-list", label: "Weeks per year", re: /\b(?:weeks?|wks?)\s*(?:per|\/|a)\s*(?:year|yr)\b/i },
  { kind: "activity-list", label: "Activity type", re: /\bactivity\s+type\b/i },
  { kind: "activity-list", label: "Position/Leadership", re: /\bposition\s*\/\s*leadership\b/i },
  { kind: "essay", label: "Personal Statement", re: /\bpersonal\s+statement\b/i },
  { kind: "essay", label: "Supplemental Essay", re: /\bsupplement(?:al)?\s+essay\b/i },
  // Horizontal whitespace only (`[^\S\r\n\u2028\u2029]`): with `m`, a `\s*` after `^` ran on across every following
  // blank line from every line start, quadratic in the text (0.7 s at GUESS_TEXT_LIMIT; bug sweep 2026-11-28, C4).
  { kind: "essay", label: "Essay prompt", re: /^[^\S\r\n\u2028\u2029]*(?:essay[^\S\r\n\u2028\u2029]+)?prompt[^\S\r\n\u2028\u2029]*[:\-]/im },
  { kind: "essay", label: "Word count", re: /\bword\s+count\b/i },
];

/**
 * A resume's usual section headings, each on a line of its own: tested against ONE trimmed line at a time
 * (`resumeHeadings`), never the whole text. The old whole-text pattern (`/^\s*…\s*$/gim`) let its two `\s*` run across
 * line breaks from every line start, so a 20 KB upload of blank lines took about an hour of the event loop and stalled
 * the whole API (bug sweep 2026-11-28, C4). JavaScript's own line terminators are the split, so U+2028/U+2029 can't
 * smuggle a long run back into one line.
 */
const RESUME_HEADING_LINE =
  /^(?:education|(?:(?:work|professional|relevant|research|volunteer|leadership)\s*)?experience|skills(?:\s*(?:&|and)\s*interests)?|honors(?:\s*(?:&|and)\s*awards)?|awards|leadership|activities|interests|certifications|summary|objective)\s*:?$/i;
/** No heading is longer than this, so a longer line is skipped without running the pattern. */
const HEADING_LINE_MAX = 60;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
const CONTACT = /[\w.+-]+@[\w-]+\.[\w.-]+|\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/;

/** The distinct resume headings in the text, lowercased without a trailing colon. Linear in the text. */
export function resumeHeadings(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(LINE_BREAK)) {
    const line = raw.trim();
    if (line.length === 0 || line.length > HEADING_LINE_MAX || !RESUME_HEADING_LINE.test(line)) continue;
    out.add(line.toLowerCase().replace(/[:\s]+$/, ""));
  }
  return out;
}

/**
 * Signals from the text's shape, for files that never print their type. Three or more resume headings are a
 * resume ("resume sections"), and a contact line near the top of such a file is a second, separate signal, so
 * a stray "5 hours per week" in a bullet doesn't tie it. Long first-person paragraphs are an essay, but only
 * when nothing was printed at all (`phrases`): a recommendation letter is first-person prose too.
 */
function shapeMatches(text: string, phrases: number): { kind: GuessKind; label: string }[] {
  const headings = resumeHeadings(text);
  if (headings.size >= 3) {
    const out = [{ kind: "resume" as const, label: "resume sections" }];
    if (CONTACT.test(text.slice(0, 400))) out.push({ kind: "resume", label: "contact line" });
    return out;
  }
  if (phrases > 0 || headings.size > 0) return [];
  const words = text.split(/\s+/).filter(Boolean).length;
  const paragraphs = text.split(/\n/).filter((p) => p.split(/\s+/).filter(Boolean).length >= 40).length;
  const firstPerson = (text.match(/\b(?:I|my|me)\b/g) ?? []).length;
  return words >= 150 && paragraphs >= 2 && firstPerson >= 6 ? [{ kind: "essay", label: "written as an essay" }] : [];
}

const FILENAME_WORDS = new Map<string, GuessKind>(Object.entries({
  transcript: "transcript", transcripts: "transcript",
  "1040": "financial", w2: "financial", "1099": "financial", fafsa: "financial", taxes: "financial", tax: "financial",
  iep: "iep-504", "504": "iep-504",
  score: "test-report", scores: "test-report", sat: "test-report", act: "test-report",
  resume: "resume", cv: "resume",
  recommendation: "recommendation-letter",
  award: "award-letter",
  activities: "activity-list", activity: "activity-list", extracurricular: "activity-list", extracurriculars: "activity-list",
  ecs: "activity-list",
  essay: "essay", essays: "essay", supplement: "essay", supplemental: "essay",
} satisfies Record<string, GuessKind>));

const SHEETS = new Set([
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const none = (textFound: boolean): KindGuess => ({ kind: null, basis: null, matched: null, textFound, keepOut: false });

function words(filename: string): string[] {
  return filename
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Pick among matches: sensitive first; else the kind with strictly the most distinct labels. */
function pick(matches: { kind: GuessKind; label: string }[]): { kind: GuessKind; label: string } | null {
  if (matches.length === 0) return null;
  const sensitive = matches.find((m) => SENSITIVE.includes(m.kind));
  if (sensitive) return sensitive;
  const counts = new Map<GuessKind, number>();
  for (const m of matches) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) return null;
  return matches.find((m) => m.kind === ranked[0]![0])!;
}

export function guessKind(input: { filename: string; mimeType: string | null; text: string | null }): KindGuess {
  const text = (input.text ?? "").slice(0, GUESS_TEXT_LIMIT);
  const textFound = text.trim().length >= 20;

  const printed = textFound ? TEXT_RULES.filter((r) => r.re.test(text)).map((r) => ({ kind: r.kind, label: r.label })) : [];
  const fromText = textFound ? [...printed, ...shapeMatches(text, printed.length)] : [];
  const ws = words(input.filename);
  const fromName = ws.flatMap((w) => { const k = FILENAME_WORDS.get(w); return k ? [{ kind: k, label: w }] : []; });
  if (ws.includes("rec") && ws.includes("letter")) fromName.push({ kind: "recommendation-letter", label: "rec letter" });
  if (ws.includes("personal") && ws.includes("statement")) fromName.push({ kind: "essay", label: "personal statement" });

  // A sensitive signal anywhere wins, text or filename.
  const sensitive = [...fromText, ...fromName].find((m) => SENSITIVE.includes(m.kind));
  if (sensitive) {
    const basis = fromText.includes(sensitive) ? "text" : "filename";
    return { kind: sensitive.kind, basis, matched: sensitive.label, textFound, keepOut: true };
  }
  const t = pick(fromText);
  if (t) return { kind: t.kind, basis: "text", matched: t.label, textFound, keepOut: false };
  if (fromText.length > 0) return none(textFound); // a tie in the text is unknown, not a filename guess
  const f = pick(fromName);
  if (fromName.length > 0 && !f) return none(textFound); // a filename tie is unknown too, not a type guess
  if (f) return { kind: f.kind, basis: "filename", matched: f.label, textFound, keepOut: false };
  if (input.mimeType && SHEETS.has(input.mimeType) && ws.includes("list")) {
    return { kind: "activity-list", basis: "type", matched: "spreadsheet named like a list", textFound, keepOut: false };
  }
  return none(textFound);
}

/** The documents columns an import writes (spec §4.3): no kind means unconfirmed and kept out. */
export function importFields(input: { kind: string | undefined; availableToLlm: boolean | undefined; guess: KindGuess }) {
  if (input.kind === undefined) {
    return { kind: "other", kind_confirmed: false, available_to_llm: false, kind_guess: input.guess as KindGuess | null, requestExtraction: false };
  }
  const available = input.availableToLlm ?? true;
  return { kind: input.kind, kind_confirmed: true, available_to_llm: available, kind_guess: null as KindGuess | null, requestExtraction: available };
}
