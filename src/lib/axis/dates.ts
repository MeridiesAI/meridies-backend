/**
 * Relative dates in a counselor's question, read without a model: "this
 * week", "by Friday", "next 10 days", "before Nov 1", "overdue", and the days
 * fixed by rule ("by Thanksgiving", "before Christmas", "New Year's Eve", "end
 * of the month"). The result is a window of ISO dates the planner and the
 * direct answers query with. "Today" is the counselor's today, in their
 * timezone (lib/axis/tz.ts); the calendar math after that runs on UTC-midnight
 * dates, so it never shifts a day.
 *
 * A school's own break ("winter break", "spring break") has no rule: every
 * school sets its own dates, so it never becomes a window. `schoolBreak` names
 * it, and the direct answers ask the counselor for the date instead.
 *
 * Every function takes "now" and the zone from the caller, so the day it counts
 * from is whatever the caller treats as today.
 */
import { fold } from "./text.js";
import { DEFAULT_ZONE, todayAsUtcDate } from "./tz.js";

export type DateWindow = {
  /** Null reaches back without limit: overdue items are in the window. */
  from: string | null;
  to: string;
  label: string;
};

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAY_ABBR: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
export const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, couple: 2, few: 3,
};

function weekdayIndex(w: string): number {
  const i = WEEKDAYS.indexOf(w);
  return i >= 0 ? i : (WEEKDAY_ABBR[w] ?? -1);
}

/** The next date on that weekday, today included. */
function nextWeekday(today: Date, wd: number): Date {
  return addDays(today, (wd - today.getUTCDay() + 7) % 7);
}

/** A month and day, in this year unless that has passed by more than a month (then next year). */
function monthDay(today: Date, month: number, day: number, year?: number): Date | null {
  if (day < 1 || day > 31) return null;
  let y = year ?? today.getUTCFullYear();
  let d = new Date(Date.UTC(y, month, day));
  if (d.getUTCMonth() !== month) return null;
  if (year === undefined && d.getTime() < today.getTime() - 31 * DAY) {
    y += 1;
    d = new Date(Date.UTC(y, month, day));
  }
  return d;
}

const MONTH_RE = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");

function explicitDate(t: string, today: Date): Date | null {
  const isoM = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(t);
  if (isoM) return monthDay(today, Number(isoM[2]) - 1, Number(isoM[3]), Number(isoM[1]));
  const named = new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`).exec(t);
  if (named) return monthDay(today, MONTHS[named[1]!]!, Number(named[2]), named[3] ? Number(named[3]) : undefined);
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(t);
  if (numeric) {
    const y = numeric[3] ? (numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3])) : undefined;
    return monthDay(today, Number(numeric[1]) - 1, Number(numeric[2]), y);
  }
  return null;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Nov 26", for labels. */
export const shortDay = (d: Date) => `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;

/** The fourth Thursday of November. */
function thanksgivingIn(y: number): Date {
  const firstThursday = 1 + ((4 - new Date(Date.UTC(y, 10, 1)).getUTCDay() + 7) % 7);
  return new Date(Date.UTC(y, 10, firstThursday + 21));
}

/** Days fixed by rule, most specific first ("Christmas Eve" before "Christmas"). Matched on the text without apostrophes. */
const HOLIDAYS: { re: RegExp; name: string; on: (y: number) => Date }[] = [
  { re: /\bthanksgiving( day)?\b/, name: "Thanksgiving", on: thanksgivingIn },
  { re: /\b(christmas|xmas) eve\b/, name: "Christmas Eve", on: (y) => new Date(Date.UTC(y, 11, 24)) },
  { re: /\b(christmas|xmas)( day)?\b/, name: "Christmas", on: (y) => new Date(Date.UTC(y, 11, 25)) },
  { re: /\bnew years? eve\b/, name: "New Year's Eve", on: (y) => new Date(Date.UTC(y, 11, 31)) },
  { re: /\bnew years?( day)?\b/, name: "New Year's Day", on: (y) => new Date(Date.UTC(y, 0, 1)) },
];

/** The holiday's next date, today included. */
function holiday(t: string, today: Date): { name: string; date: Date } | null {
  const bare = t.replace(/'/g, "");
  for (const h of HOLIDAYS) {
    if (!h.re.test(bare)) continue;
    let date = h.on(today.getUTCFullYear());
    if (date.getTime() < today.getTime()) date = h.on(today.getUTCFullYear() + 1);
    return { name: h.name, date };
  }
  return null;
}

/**
 * A break whose dates each school sets: "winter break", "spring break", "Christmas break", "the holidays". Its
 * name as the counselor would say it, or null.
 */
export function schoolBreak(text: string): string | null {
  const t = fold(text).replace(/'/g, "");
  const m = /\b(winter|spring|fall|autumn|christmas|xmas|holiday|thanksgiving|february|feb|midwinter|summer|semester|mid ?term)\s+(break|vacation|recess|holidays)\b/.exec(t);
  if (m) {
    const season = m[1] === "christmas" || m[1] === "xmas" ? "Christmas" : m[1] === "thanksgiving" ? "Thanksgiving" : m[1] === "feb" ? "February" : m[1]!;
    return `${season} ${m[2] === "holidays" ? "break" : m[2]}`;
  }
  if (/\b(the|over|during|before|after|until|by) holidays\b/.test(t)) return "the holiday break";
  return null;
}

/** The explicit dates in a short reply ("Dec 19", "Dec 20 to Jan 4", "12/20-1/4"), at most two, as ISO days. */
export function explicitDates(text: string, now = new Date(), zone: string = DEFAULT_ZONE): string[] {
  const today = todayAsUtcDate(zone, now);
  const t = fold(text).replace(/[,?!]/g, " ").replace(/\s+/g, " ").trim();
  const parts = t.split(/\s+(?:to|through|thru|until|till|and|-|–|—)\s+|\s*[–—]\s*|(?<=[a-z0-9])-(?=[a-z]|\d{1,2}\/)/);
  const out: string[] = [];
  let prev: Date | null = null;
  for (const part of parts) {
    const d = explicitDate(part, today);
    if (!d) continue;
    // A range runs forward: "Dec 20 to Jan 4" ends in the next year.
    const fwd: Date = prev && d.getTime() < prev.getTime() ? new Date(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate())) : d;
    out.push(iso(fwd));
    prev = fwd;
    if (out.length === 2) break;
  }
  return out;
}

export function parseWindow(text: string, now = new Date(), zone: string = DEFAULT_ZONE): DateWindow | null {
  const t = fold(text).replace(/[,?!]/g, " ").replace(/\s+/g, " ");
  // A school break has no date the code can know: no window at all, so nothing answers a different question.
  if (schoolBreak(t)) return null;
  const today = todayAsUtcDate(zone, now);
  const overdue = /\b(overdue|past due|late|missed)\b/.test(t);
  const window = forwardWindow(t, today);
  if (overdue && window) return { from: null, to: window.to, label: `overdue and ${window.label}` };
  if (overdue) return { from: null, to: iso(addDays(today, -1)), label: "overdue" };
  return window;
}

function forwardWindow(t: string, today: Date): DateWindow | null {
  const span = (days: number, label: string): DateWindow => ({ from: iso(today), to: iso(addDays(today, days)), label });

  if (/\btoday\b|\btonight\b/.test(t)) return { from: iso(today), to: iso(today), label: "today" };
  if (/\btomorrow\b/.test(t)) {
    const d = iso(addDays(today, 1));
    return { from: d, to: d, label: "tomorrow" };
  }
  const n = new RegExp(`\\b(?:next|coming|within|in|over the next|the next)\\s+(\\d{1,3}|${Object.keys(NUMBER_WORDS).join("|")})\\s+(day|days|week|weeks|month|months)\\b`).exec(t);
  if (n) {
    const count = /^\d+$/.test(n[1]!) ? Number(n[1]) : (NUMBER_WORDS[n[1]!] ?? 1);
    const unit = n[2]!.startsWith("day") ? 1 : n[2]!.startsWith("week") ? 7 : 30;
    const days = Math.min(count * unit, 366);
    return span(days, `next ${days} days`);
  }
  if (/\bthis weekend\b/.test(t)) {
    // Through the coming Sunday. On a Sunday that is today: counting from the next Saturday took in all of next week.
    return { from: iso(today), to: iso(nextWeekday(today, 0)), label: "this weekend" };
  }
  if (/\bnext week\b/.test(t)) {
    const monday = addDays(nextWeekday(addDays(today, 1), 1), 0);
    return { from: iso(monday), to: iso(addDays(monday, 6)), label: "next week" };
  }
  if (/\b(this week|rest of the week|end of the week|by the weekend)\b/.test(t)) {
    const sunday = nextWeekday(today, 0);
    return { from: iso(today), to: iso(sunday), label: "this week" };
  }
  if (/\bend of next month\b/.test(t)) {
    const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 2, 0));
    return { from: iso(today), to: iso(last), label: "by the end of next month" };
  }
  if (/\bend of (the |this )?month\b/.test(t)) {
    const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
    return { from: iso(today), to: iso(last), label: "by the end of the month" };
  }
  if (/\bnext month\b/.test(t)) {
    const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
    const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 2, 0));
    return { from: iso(first), to: iso(last), label: "next month" };
  }
  if (/\bthis month\b/.test(t)) {
    const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
    return { from: iso(today), to: iso(last), label: "this month" };
  }
  const h = holiday(t, today);
  if (h) {
    // "After Thanksgiving" runs to no end the code could pick: no window (the direct answers then step aside).
    if (/\b(after|since|following|past)\b/.test(t)) return null;
    const label = `${h.name} (${shortDay(h.date)})`;
    if (/\b(by|before|until|till|through|ahead of|prior to)\b/.test(t)) return { from: iso(today), to: iso(h.date), label: `by ${label}` };
    if (/\bweek\b/.test(t)) {
      const monday = addDays(h.date, -((h.date.getUTCDay() + 6) % 7));
      return { from: iso(monday), to: iso(addDays(monday, 6)), label: `the week of ${label}` };
    }
    return { from: iso(h.date), to: iso(h.date), label: `on ${label}` };
  }
  const until = /\b(by|before|until|till|through|ahead of)\s+(.+)$/.exec(t);
  if (until) {
    const rest = until[2]!;
    const wd = /^(?:this |next )?([a-z]+)/.exec(rest);
    const idx = wd ? weekdayIndex(wd[1]!) : -1;
    if (idx >= 0) {
      const d = nextWeekday(today, idx);
      return { from: iso(today), to: iso(/^next /.test(rest) ? addDays(d, 7) : d), label: `by ${WEEKDAYS[idx]}` };
    }
    const d = explicitDate(rest, today);
    if (d && d.getTime() >= today.getTime()) return { from: iso(today), to: iso(d), label: `by ${iso(d)}` };
  }
  for (const w of t.split(" ")) {
    const idx = weekdayIndex(w);
    if (idx >= 0 && w.length >= 3 && !(w === "sat" && /\bsat\b(?! (morning|afternoon|night))/.test(t))) {
      const d = nextWeekday(today, idx);
      return { from: iso(d), to: iso(d), label: WEEKDAYS[idx]! };
    }
  }
  const d = explicitDate(t, today);
  if (d) return { from: iso(d), to: iso(d), label: iso(d) };
  return null;
}
