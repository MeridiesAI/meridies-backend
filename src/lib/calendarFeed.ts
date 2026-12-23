/**
 * The Calendar's one feed (Demo v9: Apple-Calendar Day / Week / Month / Year
 * over a single grid).
 *
 * Everything with a date lands on the same board, so the board reads one
 * list instead of stitching five fetches together in the browser:
 *
 *   deadline   `deadlines` rows — except the ones a task stage or task owns,
 *              which are shown once, as the task.
 *   meeting    `meetings`, by start time. Cancelled sessions only on request.
 *   task       each dated stage of an assigned task; a task without stages
 *              by its own due date.
 *   milestone  the counselor's own practice events (`calendar_events`), and a
 *              student's own events (`student_calendar_events`, `personal`).
 *   deadline   also each school's application deadline on the student's
 *              college list (`student_colleges.deadline`), id `college:<row>`,
 *              until a decision is in, and the counselor's internal date for
 *              it ("Your deadline", `custom_deadline`), id `college-custom:<row>`.
 *   milestone  also a student's planned SAT/ACT date (`student_academics`),
 *              id `test:<student>`, pseudo-type `test`, until it is taken
 *              (never for a test-optional student).
 *
 * Saved Events Hub events ("Professional events", kind `event`) are owned by
 * the Events Hub routes and merged by the client; the type reassignments that
 * apply to them are returned here so the client can apply them the same way.
 *
 * Every read runs on the caller's RLS-bound client. Nothing is invented: a
 * deadline with no date cannot be placed on a grid, so it is not in a feed
 * that is by definition a grid (the Tasks view still lists it).
 */

import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";
import type { FastifyRequest } from "fastify";
import { fromPostgrest } from "./errors.js";
import { googleEventHtmlLink } from "./calendarLink.js";
import { publicBookingReady } from "./publicBookingStore.js";
import { seriesReady } from "./seriesSchema.js";
import type { Role } from "./serialize.js";

type Row = Record<string, unknown>;

export const BUILTIN_TYPES = ["deadline", "meeting", "task", "milestone", "event"] as const;
export type BuiltinType = (typeof BUILTIN_TYPES)[number];
export type FeedKind = Exclude<BuiltinType, "event">;

export type CalendarFeedItem = {
  /** `${kind}:${ref}` — stable across reads, used as the React key. */
  id: string;
  kind: FeedKind;
  /** The source row's id (a stage id for a staged task). */
  ref: string;
  /**
   * The type it shows as: its own kind, or where the counselor moved it — a
   * built-in key or the id of one of their event types.
   */
  type: string;
  title: string;
  /** Calendar day, `YYYY-MM-DD`, in the requested time zone. */
  date: string;
  /** ISO datetimes for a timed item; null for all-day. */
  startsAt: string | null;
  endsAt: string | null;
  allDay: boolean;
  /** Null for a practice-wide item. */
  studentId: string | null;
  /** Every student on a meeting, primary first. Empty for other kinds. */
  attendeeIds: string[];
  detail: string | null;
  done: boolean;
  /** Meetings only: scheduled / held / cancelled / no-show. */
  meetingStatus: string | null;
  /**
   * `meetings` rows only: the link the Join button opens, and how the meeting is held
   * (google-meet / teams / zoom / in-person / phone). Counselors and students read the feed, both already
   * read a meeting's link through /meetings. The subscribed .ics never carries it: feedIcsEvents names the fields it writes.
   */
  joinUrl?: string | null;
  mode?: string | null;
  /** Tasks only: the task (deliverable) a stage belongs to. */
  taskId: string | null;
  /** Deadlines only: the school it is for. */
  school: string | null;
  /** A student's own event (`student_calendar_events`): theirs to edit and delete. */
  personal?: boolean;
  /**
   * A practice event (`calendar_events`, `ref` its id). The counselor can move their own; a student's feed also
   * carries `practice: true` on the events shared with them, so gate dragging on role as well.
   */
  practice?: true;
  /**
   * The repeating series a meeting or practice event belongs to (null when it is a one-off). Absent until
   * 20261129000003 is applied (`seriesReady`), so an app reads absent as null.
   */
  seriesId?: string | null;
  /**
   * A booking made through the counselor's public booking link (`public_bookings`, 20261121000001): kind
   * `meeting`, no student, `ref` the booking's id. Not a `meetings` row, so not editable through /meetings.
   */
  publicBooking?: boolean;
  /**
   * Public bookings only: the Google event's own page on the counselor's calendar (lib/calendarLink.ts), when the
   * booking's event is on Google and the feed was built with `googleAccountEmail`. Absent otherwise.
   */
  htmlLink?: string | null;
};

export type EventTypeDto = {
  id: string;
  name: string;
  description: string | null;
  timeZone: string;
  color: string;
  sortOrder: number;
  createdAt: string;
};

export type TypeAssignmentDto = {
  eventKind: BuiltinType;
  eventRef: string;
  /** A built-in key or an event type id. */
  type: string;
};

const s = (v: unknown): string => (v == null ? "" : String(v));
const ns = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

export const toEventType = (r: Row): EventTypeDto => ({
  id: s(r.id),
  name: s(r.name),
  description: ns(r.description),
  timeZone: s(r.time_zone),
  color: s(r.color),
  sortOrder: Number(r.sort_order ?? 0),
  createdAt: s(r.created_at),
});

export const toAssignment = (r: Row): TypeAssignmentDto => ({
  eventKind: s(r.event_kind) as BuiltinType,
  eventRef: s(r.event_ref),
  type: r.type_id ? s(r.type_id) : s(r.builtin_type),
});

export const toPracticeEvent = (r: Row) => ({
  id: s(r.id),
  studentId: ns(r.student_id),
  title: s(r.title),
  detail: ns(r.detail),
  onDate: s(r.on_date),
  startsAt: ns(r.starts_at),
  endsAt: ns(r.ends_at),
  typeId: ns(r.type_id),
  sharedWithStudent: Boolean(r.shared_with_student),
  ...("series_id" in r ? { seriesId: ns(r.series_id) } : {}),
  createdAt: s(r.created_at),
  updatedAt: s(r.updated_at),
});

/** True when `tz` is an IANA zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** One formatter per zone: building one costs far more than using it, and a feed asks once per meeting. */
const dayFormats = new Map<string, Intl.DateTimeFormat>();
function dayFormat(tz: string): Intl.DateTimeFormat {
  let f = dayFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    // Zone names come from requests in any letter case, so the map is bounded.
    if (dayFormats.size >= 500) dayFormats.clear();
    dayFormats.set(tz, f);
  }
  return f;
}

/** The calendar day an instant falls on, in `tz`. */
export function dayIn(iso: string, tz: string): string {
  const parts = dayFormat(tz).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function addDays(isoDate: string, n: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export type FeedQuery = {
  from: string;
  to: string;
  tz: string;
  /** A counselor narrowing to one student (already authorized by the route). */
  studentId?: string;
  includeDone: boolean;
  includeCancelled: boolean;
};

/** Who the feed is for, and the client it reads with. */
export type FeedContext = {
  /**
   * The caller's RLS-bound client, or the service client for the public iCal
   * feed (no user is signed in there), in which case every read below must be
   * scoped by `ownerId` / `caseload` in the query itself.
   */
  db: SupabaseClient;
  /** The caller, or the counselor whose iCal token it is. */
  ownerId: string;
  role: Role;
  /**
   * A counselor's whole calendar: every student they may view (their roster,
   * archived included, the students shared with them, and themselves), as
   * `private.can_view_student` decides. MANDATORY for a counselor's whole
   * calendar: without it the builder throws rather than read unscoped.
   * `calendar_feed_rows` works the same ids out itself from `ownerId`, so this
   * is read only when that function isn't there yet: pass a function to keep
   * from loading a caseload nobody needs.
   */
  caseload?: string[] | (() => Promise<string[]>);
  /**
   * The owner's connected Google address, read only when a public booking has a Google event, for its `htmlLink`.
   * The app's feed passes it; the subscribed iCal feed doesn't (it says only "Meeting").
   */
  googleAccountEmail?: () => Promise<string | null>;
};

/** Ids named in one `.in()` filter (a URL), so a caseload of any size is read in batches. */
export const FEED_ID_CHUNK = 200;

/**
 * Batch reads in flight at once for one feed build, across every
 * student-spanning table: a 2,000-student caseload is 40 reads, and they must
 * not all hit PostgREST together.
 */
export const FEED_BATCH_CONCURRENCY = 4;

export function inChunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function loadAssignmentsFor(db: SupabaseClient, ownerId: string): Promise<TypeAssignmentDto[]> {
  const { data, error } = await db
    .from("calendar_event_type_assignments")
    .select("event_kind, event_ref, builtin_type, type_id")
    .eq("owner_id", ownerId)
    .limit(5000);
  if (error) throw fromPostgrest(error);
  return (data ?? []).map((r) => toAssignment(r as Row));
}

async function loadEventTypesFor(db: SupabaseClient, ownerId: string): Promise<EventTypeDto[]> {
  const { data, error } = await db
    .from("calendar_event_types")
    .select("*")
    .eq("owner_id", ownerId)
    .order("sort_order")
    .order("created_at")
    .limit(200);
  if (error) throw fromPostgrest(error);
  return (data ?? []).map((r) => toEventType(r as Row));
}

export async function loadAssignments(request: FastifyRequest): Promise<TypeAssignmentDto[]> {
  if (request.profile.role !== "counselor") return [];
  return loadAssignmentsFor(request.db, request.auth.userId);
}

export async function loadEventTypes(request: FastifyRequest): Promise<EventTypeDto[]> {
  if (request.profile.role !== "counselor") return [];
  return loadEventTypesFor(request.db, request.auth.userId);
}

const ROUND_NAMES: Record<string, string> = {
  ED: "Early Decision",
  ED2: "Early Decision II",
  EA: "Early Action",
  REA: "Restrictive Early Action",
  SCEA: "Single-Choice Early Action",
  RD: "Regular Decision",
  rolling: "Rolling",
  priority: "Priority",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `2027-01-05` -> `Jan 5, 2027`. */
function longDay(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return `${MONTHS[(m ?? 1) - 1]} ${d}, ${y}`;
}

type Window = { from: string; to: string };
const inWindow = (date: string | null, w: Window): date is string => !!date && date >= w.from && date <= w.to;

const NO_EXTRAS = { attendeeIds: [] as string[], meetingStatus: null, taskId: null, school: null };

/**
 * A college list row's dates: the school's own deadline (`college:<row>`)
 * and the counselor's internal one, "Your deadline" (`college-custom:<row>`,
 * `student_colleges.custom_deadline`), each only when it falls inside the
 * window and the counselor hasn't entered the same school and date by hand
 * as a deadline. Both share the row id as `ref`, so a type reassignment of
 * one moves both. The rows are already filtered by status (undecided only).
 */
export function collegeFeedItems(
  rows: Row[],
  w: Window,
  handEntered: Set<string>,
  typeOf: (kind: FeedKind, ref: string) => string
): CalendarFeedItem[] {
  const items: CalendarFeedItem[] = [];
  for (const r of rows) {
    const ref = s(r.id);
    const name = s(r.name);
    const student = s(r.student_id);
    const school = ns(r.deadline);
    const custom = ns(r.custom_deadline);
    const done = s(r.status) === "submitted";
    const shown = (date: string) => !handEntered.has(`${student}|${date}|${name.toLowerCase()}`);
    const common = {
      ...NO_EXTRAS,
      kind: "deadline" as const,
      ref,
      type: typeOf("deadline", ref),
      startsAt: null,
      endsAt: null,
      allDay: true,
      studentId: student,
      done,
      school: name,
    };
    if (inWindow(school, w) && shown(school)) {
      const round = ns(r.round);
      items.push({
        ...common,
        id: `college:${ref}`,
        title: `${name} application due`,
        date: school,
        detail: round ? `${ROUND_NAMES[round] ?? round} deadline` : null,
      });
    }
    if (inWindow(custom, w) && shown(custom)) {
      items.push({
        ...common,
        id: `college-custom:${ref}`,
        title: `${name}: your deadline`,
        date: custom,
        detail: school && school !== custom ? `The school's deadline is ${longDay(school)}` : null,
      });
    }
  }
  return items;
}

const TEST_STATUS_LABEL: Record<string, string> = {
  prepping: "Prepping",
  scheduled: "Scheduled",
  retaking: "Retaking",
};

/**
 * A student's planned SAT/ACT date (`student_academics.planned_test_date`)
 * as a `milestone` of the pseudo-type `test` (like `personal`, not a
 * FeedKind: `calendar_event_type_assignments.event_kind` is check-constrained),
 * id `test:<student>`. Skipped once the test is taken or the student is
 * test-optional.
 */
export function testFeedItems(rows: Row[], w: Window): CalendarFeedItem[] {
  const items: CalendarFeedItem[] = [];
  for (const r of rows) {
    const date = ns(r.planned_test_date);
    const status = ns(r.test_status);
    if (!inWindow(date, w)) continue;
    if (status === "taken" || status === "test-optional") continue;
    const student = s(r.student_id);
    items.push({
      ...NO_EXTRAS,
      id: `test:${student}`,
      kind: "milestone",
      ref: student,
      type: "test",
      title: "Planned test date",
      date,
      startsAt: null,
      endsAt: null,
      allDay: true,
      studentId: student,
      detail: (status && TEST_STATUS_LABEL[status]) ?? null,
      done: false,
    });
  }
  return items;
}

/** Postgres / PostgREST answers for a table that isn't there yet. */
export function isMissingTable(error: { code?: string } | null | undefined): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

export const toPersonalEvent = (r: Row) => ({
  id: s(r.id),
  studentId: s(r.student_id),
  title: s(r.title),
  detail: ns(r.detail),
  onDate: s(r.on_date),
  startsAt: ns(r.starts_at),
  endsAt: ns(r.ends_at),
  createdAt: s(r.created_at),
  updatedAt: s(r.updated_at),
});

/**
 * A student's own events in a window (`student_calendar_events`, migration
 * 20261105000017). A database without the table answers nothing, not an error.
 */
async function loadPersonalEvents(db: SupabaseClient, studentId: string, from: string, to: string): Promise<Row[]> {
  const { data, error } = await db
    .from("student_calendar_events")
    .select("id, student_id, title, detail, on_date, starts_at, ends_at")
    .eq("student_id", studentId)
    .gte("on_date", addDays(from, -1))
    .lte("on_date", addDays(to, 1))
    .order("on_date")
    .limit(1000);
  if (error) {
    if (isMissingTable(error)) return [];
    throw fromPostgrest(error);
  }
  return ((data ?? []) as Row[]).filter((r) => {
    const d = s(r.on_date);
    return d >= addDays(from, -1) && d <= addDays(to, 1);
  });
}

/**
 * The counselor's own bookings through their public link (20261121000001), keyed by `counselorId` in the query
 * itself (the iCal feed reads with the service role). None before the migration (publicBookingReady).
 */
async function loadPublicBookings(
  db: SupabaseClient,
  counselorId: string,
  fromInstant: string,
  toInstant: string,
  includeCancelled: boolean
): Promise<Row[]> {
  if (!(await publicBookingReady(db))) return [];
  let b = db
    .from("public_bookings")
    .select("id, type_name, name, email, phone, note, starts_at, ends_at, status, calendar_provider, calendar_event_id")
    .eq("counselor_id", counselorId)
    .gte("starts_at", fromInstant)
    .lt("starts_at", toInstant);
  if (!includeCancelled) b = b.neq("status", "cancelled");
  const { data, error } = await b.order("starts_at").limit(2000);
  if (error) {
    if (isMissingTable(error)) return [];
    throw fromPostgrest(error);
  }
  return (data ?? []) as Row[];
}

/** Everything the items are built from, whichever way it was read. */
type FeedRows = {
  deadlines: Row[];
  /** Deadlines a task or a stage stands for. The table reader leaves this empty: its tasks carry their own `deadline_id`s. */
  ownedDeadlines: string[];
  /** Each with `deliverable_stages`; `other_stages` when the task has stages that were left out of it. */
  tasks: Row[];
  /** Each with `attendee_ids`. */
  meetings: Row[];
  practice: Row[];
  eventTypes: EventTypeDto[];
  assignments: TypeAssignmentDto[];
  colleges: Row[];
  academics: Row[];
  personal: Row[];
  bookings: Row[];
  /** Whether the meetings were read with `series_id` (20261129000003). */
  withSeries: boolean;
};

/** Postgres / PostgREST answers for a database without `calendar_feed_rows` (or a table it reads). */
const FUNCTION_MISSING = new Set(["PGRST202", "42883", "42P01", "42703"]);
const MISSING_TTL_MS = 60_000;
let functionMissingUntil = 0;

/** For tests. */
export function resetFeedFunction(): void {
  functionMissingUntil = 0;
}

/**
 * The rows from `public.calendar_feed_rows` (20261223200001): one round trip, the caseload worked out in the
 * database from `ownerId`, no ids in URLs and no 1,000-row cut. A whole calendar asks for its two halves side by
 * side, since the tasks are most of the work. Null when the function isn't there yet, remembered for a minute so
 * the reads that replace it don't wait on the question each time.
 */
async function readFeedFunction(ctx: FeedContext, q: FeedQuery): Promise<FeedRows | null> {
  if (Date.now() < functionMissingUntil) return null;
  const isStudent = ctx.role === "student";
  const args = {
    p_owner: ctx.ownerId,
    p_from: q.from,
    p_to: q.to,
    p_student: isStudent ? null : (q.studentId ?? null),
    p_as_student: isStudent,
    p_include_done: q.includeDone,
    p_include_cancelled: q.includeCancelled,
  };
  const parts = isStudent || q.studentId ? ["all"] : ["tasks", "rest"];
  const answers = await Promise.all(parts.map((part) => ctx.db.rpc("calendar_feed_rows", { ...args, p_part: part })));
  for (const { error } of answers) {
    if (!error) continue;
    if (FUNCTION_MISSING.has(error.code ?? "")) {
      functionMissingUntil = Date.now() + MISSING_TTL_MS;
      return null;
    }
    throw fromPostgrest(error);
  }
  const first = answers[0]!.data as Record<string, Row[]>;
  const rest = (answers[1]?.data ?? first) as Record<string, Row[]>;

  const stages = new Map<string, Row[]>();
  for (const st of first.stages!) {
    const id = s(st.deliverable_id);
    const list = stages.get(id);
    if (list) list.push(st);
    else stages.set(id, [st]);
  }
  return {
    deadlines: rest.deadlines!,
    ownedDeadlines: rest.owned_deadlines as unknown as string[],
    tasks: first.tasks!.map((r) => ({ ...r, deliverable_stages: stages.get(s(r.id)) ?? [] })),
    meetings: rest.meetings!,
    practice: rest.practice!,
    eventTypes: rest.event_types!.map(toEventType),
    assignments: rest.assignments!.map(toAssignment),
    colleges: rest.colleges!,
    academics: rest.academics!,
    personal: rest.personal!,
    bookings: rest.bookings!,
    withSeries: true,
  };
}

/** The same rows table by table, for a database without `calendar_feed_rows`. */
async function readFeedTables(ctx: FeedContext, q: FeedQuery): Promise<FeedRows> {
  const { db } = ctx;
  const isStudent = ctx.role === "student";
  const me = ctx.ownerId;
  const scopeStudent = isStudent ? me : q.studentId;
  const caseload = scopeStudent ? [] : typeof ctx.caseload === "function" ? await ctx.caseload() : (ctx.caseload ?? []);
  // One batch per FEED_ID_CHUNK students; `undefined` = one student, already scoped.
  const batches: Array<string[] | undefined> = scopeStudent ? [undefined] : inChunks(caseload, FEED_ID_CHUNK);

  // Meetings are timed; widen the instant window by a day either side so a
  // session late in the evening in `tz` is not lost to UTC, then filter by
  // its local day below.
  const fromInstant = `${addDays(q.from, -1)}T00:00:00Z`;
  const toInstant = `${addDays(q.to, 2)}T00:00:00Z`;

  /** Each student-spanning read, once per batch, its rows concatenated. */
  type Q = PromiseLike<{ data: unknown[] | null; error: PostgrestError | null }>;
  // One small pool for every batch read of this build (FEED_BATCH_CONCURRENCY in flight).
  let running = 0;
  const waiting: Array<() => void> = [];
  async function pooled<T>(run: () => PromiseLike<T>): Promise<T> {
    // A finished read hands its slot straight to the next waiting one, so the count never overshoots.
    if (running >= FEED_BATCH_CONCURRENCY) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  }
  async function perBatch(build: (ids: string[] | undefined) => Q): Promise<Row[]> {
    // Each answer keeps its batch's place, so the rows come back in caseload order.
    const answers = await Promise.all(batches.map((ids) => pooled(() => build(ids))));
    const rows: Row[] = [];
    for (const r of answers) {
      if (r.error) throw fromPostgrest(r.error);
      rows.push(...((r.data ?? []) as Row[]));
    }
    return rows;
  }
  const one = scopeStudent ?? "";

  // ---- deadlines ----
  const deadlines = (ids: string[] | undefined) => {
    let b = db.from("deadlines").select("id, student_id, title, school, type, due_date, done, description").gte("due_date", q.from).lte("due_date", q.to);
    b = ids ? b.in("student_id", ids) : b.eq("student_id", one);
    if (!q.includeDone) b = b.eq("done", false);
    return b.order("due_date").limit(3000);
  };

  // ---- meetings ----
  // A student's own and the ones they are invited to arrive through RLS; a
  // counselor reads the calendar they own.
  let attendeeMeetingIds: string[] | null = null;
  if (scopeStudent) {
    const { data, error } = await db
      .from("meeting_attendees")
      .select("meeting_id")
      .eq("student_id", scopeStudent)
      .limit(2000);
    if (error) throw fromPostgrest(error);
    attendeeMeetingIds = (data ?? []).map((r) => s((r as Row).meeting_id));
  }
  // series_id only once the column exists: an explicit select naming a missing column is a 42703 and a 500.
  const withSeries = await seriesReady(db);
  let meetings = db
    .from("meetings")
    .select(
      withSeries
        ? "id, student_id, counselor_id, title, starts_at, ends_at, status, agenda, location, mode, join_url, series_id"
        : "id, student_id, counselor_id, title, starts_at, ends_at, status, agenda, location, mode, join_url"
    )
    .gte("starts_at", fromInstant)
    .lt("starts_at", toInstant);
  if (!isStudent) meetings = meetings.eq("counselor_id", me);
  if (scopeStudent) {
    const ids = attendeeMeetingIds ?? [];
    meetings = ids.length
      ? meetings.or(`student_id.eq.${scopeStudent},id.in.(${ids.join(",")})`)
      : meetings.eq("student_id", scopeStudent);
  }
  if (!q.includeCancelled) meetings = meetings.neq("status", "cancelled");

  // ---- tasks (with their stages) ----
  const tasks = (ids: string[] | undefined) => {
    let b = db
      .from("deliverables")
      .select("id, student_id, title, status, due_date, instructions, deadline_id, deliverable_stages(id, name, detail, due_date, done, deadline_id, sequence)");
    b = ids ? b.in("student_id", ids) : b.eq("student_id", one);
    // RLS already hides counselor-only tasks from a student; say so here too.
    if (isStudent) b = b.eq("visible_to_student", true);
    if (!q.includeDone) b = b.neq("status", "complete");
    return b.limit(1000);
  };

  // ---- practice events ----
  let practice = db
    .from("calendar_events")
    .select("*")
    .gte("on_date", q.from)
    .lte("on_date", q.to);
  if (isStudent) practice = practice.eq("student_id", me).eq("shared_with_student", true);
  else {
    practice = practice.eq("owner_id", me);
    if (scopeStudent) practice = practice.eq("student_id", scopeStudent);
  }

  // ---- college list dates: the school's own deadline or the counselor's
  // internal one ("Your deadline") in the window, until a decision ----
  const colleges = (ids: string[] | undefined) => {
    const b = db
      .from("student_colleges")
      .select("id, student_id, name, round, deadline, custom_deadline, status")
      .or(`and(deadline.gte.${q.from},deadline.lte.${q.to}),and(custom_deadline.gte.${q.from},custom_deadline.lte.${q.to})`)
      .in("status", q.includeDone ? ["not-started", "in-progress", "submitted"] : ["not-started", "in-progress"]);
    return (ids ? b.in("student_id", ids) : b.eq("student_id", one)).order("deadline").limit(3000);
  };

  // ---- planned test dates (until taken; never for a test-optional student) ----
  const academics = (ids: string[] | undefined) => {
    const b = db
      .from("student_academics")
      .select("student_id, planned_test_date, test_status")
      .gte("planned_test_date", q.from)
      .lte("planned_test_date", q.to);
    return (ids ? b.in("student_id", ids) : b.eq("student_id", one)).order("planned_test_date").limit(3000);
  };

  const counselor = ctx.role === "counselor";
  const [dlRows, mt, tkRows, pe, eventTypes, assignments, clRows, personal, acRows, publicRows] = await Promise.all([
    perBatch(deadlines),
    meetings.order("starts_at").limit(2000),
    perBatch(tasks),
    practice.order("on_date").limit(2000),
    counselor ? loadEventTypesFor(db, me) : Promise.resolve([] as EventTypeDto[]),
    counselor ? loadAssignmentsFor(db, me) : Promise.resolve([] as TypeAssignmentDto[]),
    perBatch(colleges),
    // One student's own events: the student themselves, or a counselor looking at that student.
    scopeStudent ? loadPersonalEvents(db, scopeStudent, q.from, q.to) : Promise.resolve([] as Row[]),
    perBatch(academics),
    // The counselor's whole calendar only: bookings through their public link belong to no student.
    counselor && !scopeStudent ? loadPublicBookings(db, me, fromInstant, toInstant, q.includeCancelled) : Promise.resolve([] as Row[]),
  ]);
  for (const r of [mt, pe]) if (r.error) throw fromPostgrest(r.error);

  // (via unknown: the select is one of two strings, which the client's column parser can't type)
  const meetingRows = (mt.data ?? []) as unknown as Row[];
  // Named batch by batch: every meeting of a 400-student practice in one URL is refused as too long.
  const attendees = new Map<string, string[]>();
  const attendeeReads = await Promise.all(
    inChunks(meetingRows.map((m) => s(m.id)), FEED_ID_CHUNK).map((ids) =>
      pooled(() => db.from("meeting_attendees").select("meeting_id, student_id").in("meeting_id", ids).limit(5000))
    )
  );
  for (const { data, error } of attendeeReads) {
    if (error) throw fromPostgrest(error);
    for (const a of (data ?? []) as Row[]) {
      const list = attendees.get(s(a.meeting_id)) ?? [];
      list.push(s(a.student_id));
      attendees.set(s(a.meeting_id), list);
    }
  }
  return {
    deadlines: dlRows,
    ownedDeadlines: [],
    tasks: tkRows,
    meetings: meetingRows.map((m) => ({ ...m, attendee_ids: attendees.get(s(m.id)) ?? [] })),
    practice: (pe.data ?? []) as Row[],
    eventTypes,
    assignments,
    colleges: clRows,
    academics: acRows,
    personal,
    bookings: publicRows,
    withSeries,
  };
}

/**
 * Build the feed. `q.studentId` is set only after the route proved the caller
 * may view that student; a student caller is always scoped to themselves. A
 * counselor's whole calendar needs `ctx.caseload` (see FeedContext): the
 * student-spanning reads name those students and never run unscoped, because
 * under the service role (the iCal feed) nothing else would hold them to this
 * counselor's students. `calendar_feed_rows` keeps the same rule in SQL.
 */
export async function buildCalendarFeed(
  ctx: FeedContext,
  q: FeedQuery
): Promise<{ items: CalendarFeedItem[]; eventTypes: EventTypeDto[]; assignments: TypeAssignmentDto[] }> {
  if (ctx.role !== "student" && !q.studentId && !ctx.caseload) {
    throw new Error("A counselor's whole calendar needs their caseload");
  }
  const rows = (await readFeedFunction(ctx, q)) ?? (await readFeedTables(ctx, q));
  const { eventTypes, assignments } = rows;

  const moved = new Map(assignments.map((a) => [`${a.eventKind}:${a.eventRef}`, a.type]));
  const typeOf = (kind: FeedKind, ref: string) => moved.get(`${kind}:${ref}`) ?? kind;

  const items: CalendarFeedItem[] = [];
  const base = {
    attendeeIds: [] as string[],
    meetingStatus: null,
    taskId: null,
    school: null,
  };

  // Tasks first, so the deadlines they own can be skipped.
  const ownedDeadlines = new Set<string>(rows.ownedDeadlines);
  for (const raw of rows.tasks) {
    const stages = ((raw.deliverable_stages as Row[] | null) ?? []).slice();
    if (raw.deadline_id) ownedDeadlines.add(s(raw.deadline_id));
    for (const st of stages) if (st.deadline_id) ownedDeadlines.add(s(st.deadline_id));

    const done = s(raw.status) === "complete";
    if (stages.length > 0 || raw.other_stages === true) {
      const several = stages.length + (raw.other_stages === true ? 1 : 0) > 1;
      stages.sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0));
      for (const st of stages) {
        const date = ns(st.due_date);
        if (!date || date < q.from || date > q.to) continue;
        if (!q.includeDone && st.done) continue;
        const ref = s(st.id);
        items.push({
          ...base,
          id: `task:${ref}`,
          kind: "task",
          ref,
          type: typeOf("task", ref),
          title: several ? `${s(raw.title)}: ${s(st.name)}` : s(raw.title),
          date,
          startsAt: null,
          endsAt: null,
          allDay: true,
          studentId: s(raw.student_id),
          detail: ns(st.detail) ?? ns(raw.instructions),
          done: done || Boolean(st.done),
          taskId: s(raw.id),
        });
      }
    } else {
      const date = ns(raw.due_date);
      if (!date || date < q.from || date > q.to) continue;
      const ref = s(raw.id);
      items.push({
        ...base,
        id: `task:${ref}`,
        kind: "task",
        ref,
        type: typeOf("task", ref),
        title: s(raw.title),
        date,
        startsAt: null,
        endsAt: null,
        allDay: true,
        studentId: s(raw.student_id),
        detail: ns(raw.instructions),
        done,
        taskId: ref,
      });
    }
  }

  for (const r of rows.deadlines) {
    const ref = s(r.id);
    if (ownedDeadlines.has(ref)) continue;
    items.push({
      ...base,
      id: `deadline:${ref}`,
      kind: "deadline",
      ref,
      type: typeOf("deadline", ref),
      title: s(r.title),
      date: s(r.due_date),
      startsAt: null,
      endsAt: null,
      allDay: true,
      studentId: s(r.student_id),
      detail: ns(r.description),
      done: Boolean(r.done),
      school: ns(r.school),
    });
  }

  // A school's deadline the counselor also entered by hand as a deadline is shown once.
  const handEntered = new Set(
    rows.deadlines.map((r) => `${s(r.student_id)}|${s(r.due_date)}|${s(r.school).toLowerCase()}`)
  );
  items.push(...collegeFeedItems(rows.colleges, q, handEntered, typeOf));
  items.push(...testFeedItems(rows.academics, q));

  for (const r of rows.personal) {
    const ref = s(r.id);
    const startsAt = ns(r.starts_at);
    const date = startsAt ? dayIn(startsAt, q.tz) : s(r.on_date);
    if (date < q.from || date > q.to) continue;
    items.push({
      ...base,
      id: `personal:${ref}`,
      kind: "milestone",
      ref,
      type: "personal",
      title: s(r.title),
      date,
      startsAt,
      endsAt: ns(r.ends_at),
      allDay: startsAt === null,
      studentId: s(r.student_id),
      detail: ns(r.detail),
      done: false,
      personal: true,
    });
  }

  for (const r of rows.meetings) {
    const startsAt = s(r.starts_at);
    const date = dayIn(startsAt, q.tz);
    if (date < q.from || date > q.to) continue;
    const ref = s(r.id);
    const primary = s(r.student_id);
    const others = (r.attendee_ids as string[]).filter((id) => id !== primary);
    items.push({
      ...base,
      id: `meeting:${ref}`,
      kind: "meeting",
      ref,
      type: typeOf("meeting", ref),
      title: s(r.title),
      date,
      startsAt,
      endsAt: ns(r.ends_at),
      allDay: false,
      studentId: primary,
      attendeeIds: [primary, ...others],
      detail: ns(r.agenda),
      done: s(r.status) === "held",
      meetingStatus: s(r.status),
      joinUrl: ns(r.join_url),
      mode: ns(r.mode),
      ...(rows.withSeries ? { seriesId: ns(r.series_id) } : {}),
    });
  }

  // A booking through the counselor's public link shows as a meeting "<type> with <name>", with no student
  // (`publicBooking: true`: it isn't a `meetings` row, so the app doesn't open it with /meetings/:id).
  const googleBooked = rows.bookings.some((r) => r.calendar_provider === "google" && Boolean(r.calendar_event_id));
  const googleAddress =
    googleBooked && ctx.googleAccountEmail ? await ctx.googleAccountEmail().catch(() => null) : null;
  for (const r of rows.bookings) {
    const startsAt = s(r.starts_at);
    const date = dayIn(startsAt, q.tz);
    if (date < q.from || date > q.to) continue;
    const ref = s(r.id);
    const contact = [s(r.email), ns(r.phone)].filter(Boolean).join(" · ");
    items.push({
      ...base,
      id: `meeting:${ref}`,
      kind: "meeting",
      ref,
      type: typeOf("meeting", ref),
      title: `${s(r.type_name)} with ${s(r.name)}`,
      date,
      startsAt,
      endsAt: ns(r.ends_at),
      allDay: false,
      studentId: null,
      attendeeIds: [],
      detail: [contact, ns(r.note)].filter(Boolean).join("\n\n") || null,
      done: false,
      meetingStatus: s(r.status),
      publicBooking: true,
      ...(ctx.googleAccountEmail
        ? {
            htmlLink:
              r.calendar_provider === "google" ? googleEventHtmlLink(ns(r.calendar_event_id), googleAddress) : null,
          }
        : {}),
    });
  }

  for (const r of rows.practice) {
    const ref = s(r.id);
    const own = r.type_id ? s(r.type_id) : null;
    const startsAt = ns(r.starts_at);
    items.push({
      ...base,
      id: `milestone:${ref}`,
      kind: "milestone",
      ref,
      // A practice event made on a custom type is that type; a reassignment
      // still wins, as everywhere else.
      type: moved.get(`milestone:${ref}`) ?? own ?? "milestone",
      title: s(r.title),
      date: s(r.on_date),
      startsAt,
      endsAt: ns(r.ends_at),
      allDay: startsAt === null,
      studentId: ns(r.student_id),
      detail: ns(r.detail),
      done: false,
      practice: true,
      // `select *`: the key is there once the column is, and absent on an older database.
      ...("series_id" in r ? { seriesId: ns(r.series_id) } : {}),
    });
  }

  items.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      Number(b.allDay) - Number(a.allDay) ||
      (a.startsAt ?? "").localeCompare(b.startsAt ?? "") ||
      a.title.localeCompare(b.title)
  );

  return { items, eventTypes, assignments };
}
