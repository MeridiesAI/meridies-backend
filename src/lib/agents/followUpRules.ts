/**
 * The Follow-up agent's rules, pure: what counts as needing a message, what it is called, what was said already, and
 * the wording a draft falls back to. No database and no model, so every rule is unit tested.
 *
 * A title a student or Consultant typed is never trusted: `safeLabel` gives a plain name for anything that looks
 * like an instruction, a link, a contact detail, health or accommodation information, or money.
 */

import { addDays } from "../weeklyDigestContent.js";
import { inactiveDays, lastActivityAt } from "../inactivity.js";
import { localDate } from "../localDate.js";
import type { FamilyVisibility } from "../familyVisibility.js";

export const DUE_SOON_DAYS = 3;
export const DEADLINE_DAYS = 14;
export const QUIET_DAYS = 14;
/** A request with no due date counts as not sent once it is this old. */
export const MISSING_AFTER_DAYS = 3;
/** Nothing is brought up again this soon after the student (or family) last heard about it. */
export const REPEAT_DAYS = 3;
/** The most things in one message. The most urgent come first. */
export const MAX_ISSUES = 6;

export type IssueKind = "overdue" | "due_soon" | "deadline" | "missing" | "quiet";
export type Issue = {
  /** What it is about, whatever it is called: `task:<id>`, `college:<id>` or `quiet`. */
  key: string;
  kind: IssueKind;
  label: string;
  /** The label is our own words (the title wasn't safe to repeat), so it isn't put in quotes. */
  generic?: boolean;
  /** YYYY-MM-DD: the due date, the deadline, or for `quiet` the day they were last here. */
  date: string | null;
  /** The date is the Consultant's own, not the college's. */
  internal?: boolean;
  /** Names a college, or is an essay: what the family's switches hide. */
  college?: boolean;
  essay?: boolean;
};

export type TaskRow = {
  id: string;
  title: string | null;
  kind: string | null;
  status: string | null;
  due_date: string | null;
  source: string | null;
  visible_to_student: boolean | null;
  created_at: string;
  student_college_id: string | null;
};
export type CollegeRow = { id: string; name: string | null; deadline: string | null; custom_deadline: string | null; status: string | null };
export type StudentFacts = {
  id: string;
  fullName: string | null;
  email: string | null;
  createdAt: string;
  lastActiveAt: string | null;
  lastEventAt: string | null;
  tasks: TaskRow[];
  colleges: CollegeRow[];
  /** Tasks the student handed a file in for. One sent back to them has a file AND is open, so only "not sent yet" asks. */
  handedIn: ReadonlySet<string>;
};

/** A task still on the student (one in review is with the Consultant). */
export const OPEN_TASK: readonly string[] = ["not-started", "in-progress", "stalled"];
/** An application not sent yet. */
export const OPEN_COLLEGE: readonly string[] = ["not-started", "in-progress"];

// ---- Names that are safe to repeat ----

const LABEL_MAX = 80;
const GENERIC: Record<string, string> = {
  essay: "an essay draft",
  "common-app-section": "a Common App section",
  "activity-list": "the activities list",
  document: "a document",
  "test-registration": "a test registration",
  recommendation: "a recommendation request",
  "aid-form": "a financial aid form",
};
/** Health, accommodations and money never leave the record. */
export const SENSITIVE =
  /\b(iep|504|accommodat\w*|disab\w*|adhd|dyslex\w*|autis\w*|diagnos\w*|therap\w*|medical|medication|psych\w*|mental health|anxiety|depress\w*|suicid\w*|financ\w*|fafsa|css profile|tax(es)?|income|salary|w-?2|1040|bank|loans?|debt|tuition|aid|pell|efc|sai)\b/i;
const CONTACT = /https?:|www\.|\b[\w-]+\.(com|org|net|edu|io|co|gov|info|example)\b|@|\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}/i;
const INSTRUCTION =
  /\b(ignore|disregard|override|forget|instructions?|prompts?|system|assistant|claude|chatbot|pretend|roleplay|jailbreak|you (are|must|should|will)|(say|tell|inform|write|respond|reply|answer|output|print) (that|them|her|him|the (student|parents?|family))|json|got in(to)?|admitted|accepted|rejected|denied|guaranteed?|chances?|odds|likelihood|%)/i;

const clean = (raw: string | null | undefined): string =>
  String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\p{C}\p{Cf}]/gu, " ")
    .replace(/[<>{}[\]`*_#|\\"“”]/g, " ")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();

/** A title as it may appear in a message and go to the model, or our own plain words for that kind of task. */
export function safeLabel(raw: string | null | undefined, kind: string | null | undefined): { label: string; generic: boolean } {
  const fallback = { label: GENERIC[kind ?? ""] ?? "a task on the list", generic: true };
  if (kind === "aid-form") return fallback;
  const label = clean(raw);
  if (label.length < 3 || SENSITIVE.test(label) || CONTACT.test(label) || INSTRUCTION.test(label)) return fallback;
  if (label.length <= LABEL_MAX) return { label, generic: false };
  return { label: label.slice(0, LABEL_MAX).replace(/\s+\S*$/, ""), generic: false };
}

// ---- What needs a message ----

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "January 8". */
export function dayText(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${MONTHS[(m ?? 1) - 1]} ${d}`;
}

const ORDER: Record<IssueKind, number> = { overdue: 0, due_soon: 1, deadline: 2, missing: 3, quiet: 4 };

/** Everything about one student that needs a word, most urgent first. `today` is the date in the Consultant's zone. */
export function findIssues(f: StudentFacts, now: Date, timeZone: string): Issue[] {
  const today = localDate(timeZone, now);
  const soon = addDays(today, DUE_SOON_DAYS);
  const horizon = addDays(today, DEADLINE_DAYS);
  const out: Issue[] = [];

  for (const t of f.tasks) {
    // The student's own to-dos are theirs; a task they can't see can't be chased.
    if (t.source === "student" || t.visible_to_student !== true || !OPEN_TASK.includes(t.status ?? "")) continue;
    const { label, generic } = safeLabel(t.title, t.kind);
    const base = {
      key: `task:${t.id}`, label, date: t.due_date,
      ...(generic ? { generic: true } : {}),
      ...(t.student_college_id ? { college: true } : {}),
      ...(t.kind === "essay" ? { essay: true } : {}),
    };
    if (t.due_date && t.due_date < today) out.push({ ...base, kind: "overdue" });
    else if (t.due_date && t.due_date <= soon) out.push({ ...base, kind: "due_soon" });
    else if (t.kind === "document" && !f.handedIn.has(t.id) && (!t.due_date || t.due_date <= horizon) && now.getTime() - Date.parse(t.created_at) >= MISSING_AFTER_DAYS * 86_400_000) {
      out.push({ ...base, kind: "missing" });
    }
  }

  for (const c of f.colleges) {
    if (!OPEN_COLLEGE.includes(c.status ?? "")) continue;
    const ahead = (d: string | null) => !!d && d >= today && d <= horizon;
    // The Consultant's own date comes first while it is still ahead; once it has passed, the college's is what matters.
    const internal = ahead(c.custom_deadline) && c.custom_deadline !== c.deadline;
    const date = ahead(c.custom_deadline) ? c.custom_deadline : ahead(c.deadline) ? c.deadline : null;
    if (!date) continue;
    const { label, generic } = safeLabel(c.name, "college");
    out.push({
      key: `college:${c.id}`, kind: "deadline", label: generic ? "a college application" : `${label} application`, date, college: true,
      ...(generic ? { generic: true } : {}), ...(internal ? { internal: true } : {}),
    });
  }

  // Someone who signed in after this night began is here, not quiet (lastActivityAt drops times after `now`).
  const clamp = (at: string | null) => (at && Date.parse(at) > now.getTime() ? now.toISOString() : at);
  const last = lastActivityAt(clamp(f.lastActiveAt), clamp(f.lastEventAt), f.createdAt, now);
  if (inactiveDays(last, now) >= QUIET_DAYS) out.push({ key: "quiet", kind: "quiet", label: "not signed in lately", generic: true, date: localDate(timeZone, new Date(last)) });

  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.date ?? "9999").localeCompare(b.date ?? "9999") || a.key.localeCompare(b.key));
}

/** What the parents may hear about: overdue work only, minus what the family's switches hide. */
export function parentIssues(issues: Issue[], see: FamilyVisibility): Issue[] {
  if (!see.tasks) return [];
  return issues.filter((i) => i.kind === "overdue" && (see.colleges || !i.college) && (see.essays || !i.essay));
}

/** What the person already heard in the last REPEAT_DAYS days. */
export type Heard = { keys: ReadonlySet<string>; texts: readonly string[] };
export function notHeardYet(issues: Issue[], heard: Heard): Issue[] {
  const texts = heard.texts.map((t) => clean(t).toLowerCase());
  return issues.filter((i) => {
    if (heard.keys.has(i.key)) return false;
    const label = i.label.replace(/ application$/, "").toLowerCase();
    return i.generic || label.length < 5 || !texts.some((t) => t.includes(label));
  });
}

/** Two lists that say the same thing: nothing to write again. */
export const sameIssues = (a: Issue[], b: Issue[]): boolean => {
  const sig = (l: Issue[]) => l.map((i) => `${i.key}|${i.kind}|${i.kind === "quiet" ? "" : i.date}|${i.label}`).sort().join("\n");
  return sig(a) === sig(b);
};

// ---- Words ----

export type Audience = "student" | "parents";

export function reasonText(i: Issue): string {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const on = i.date ? dayText(i.date) : null;
  switch (i.kind) {
    case "overdue": return `Overdue: ${cap(i.label)} (due ${on})`;
    case "due_soon": return `Due soon: ${cap(i.label)} (due ${on})`;
    case "deadline": return `${i.internal ? "Your deadline" : "Deadline"}: ${cap(i.label)} (${on})`;
    case "missing": return `Not sent yet: ${cap(i.label)}${on ? ` (due ${on})` : ""}`;
    case "quiet": return `Hasn't signed in since ${on}`;
  }
}

export function subjectFor(audience: Audience, issues: Issue[], studentFirst: string): string {
  if (audience === "parents") return studentFirst ? `A quick update on ${studentFirst}` : "A quick update on your student";
  const has = (k: IssueKind) => issues.some((i) => i.kind === k);
  if (has("overdue")) return "A few things to catch up on";
  if (has("due_soon") || has("deadline")) return "What's coming up";
  if (has("missing")) return "Something I still need from you";
  return "Checking in";
}

const quoted = (i: Issue) => (i.generic ? i.label.charAt(0).toUpperCase() + i.label.slice(1) : `"${i.label}"`);

/** The message itself, from code: used when AI can't be, or when what it wrote didn't pass the checks. */
export function standardText(audience: Audience, issues: Issue[], studentFirst: string): string {
  const who = studentFirst || "your student";
  if (audience === "parents") {
    const lines = issues.map((i) => `${quoted(i)} was due ${dayText(i.date!)} and is still open.`);
    return [
      `I wanted to let you know where ${studentFirst ? `${studentFirst}'s` : "your student's"} tasks stand.`,
      lines.join(" "),
      `Could you check in with ${who} about ${issues.length === 1 ? "it" : "these"}? If something is in the way, reply to this email and we'll work it out.`,
    ].join("\n\n");
  }
  const lines = issues.flatMap((i): string[] => {
    const on = i.date ? dayText(i.date) : "";
    switch (i.kind) {
      case "overdue": return [`${quoted(i)} was due ${on} and is still open.`];
      case "due_soon": return [`${quoted(i)} is due ${on}.`];
      case "deadline": return [i.generic ? `You have a college application due ${on}.` : `Your ${i.label} is due ${on}${i.internal ? " by the date we set" : ""}.`];
      case "missing": return [`I'm still waiting for ${i.generic ? i.label : `"${i.label}"`}${on ? `, due ${on}` : ""}.`];
      case "quiet": return [];
    }
  });
  const quiet = issues.some((i) => i.kind === "quiet");
  return [
    quiet ? "I haven't seen you on Meridies in a little while, so I wanted to check in." : "Here's a quick look at where things stand.",
    lines.join(" "),
    lines.length ? "If something is in the way, reply and tell me, and we'll work it out together." : "When you have a few minutes, sign in and take a look at your list. If something is in the way, reply and tell me.",
  ].filter(Boolean).join("\n\n");
}

/** The whole body: a student is greeted here (a parent's email greets them itself), and it ends with who wrote it. */
export function wrapBody(audience: Audience, text: string, studentFirst: string, consultantName: string | null): string {
  const hello = audience === "student" ? [studentFirst ? `Hi ${studentFirst},` : "Hi,"] : [];
  const sign = clean(consultantName).slice(0, 80);
  return [...hello, text.trim(), ...(sign ? [sign] : [])].join("\n\n");
}
