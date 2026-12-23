/**
 * The student's Events tab: what colleges run for prospective students.
 *
 *   GET    /me/events               { forYourColleges, more, visitPages }: upcoming
 *                                   listings meant for students, the colleges on
 *                                   the student's own list first, and each listed
 *                                   college's visit page ("Plan a visit")
 *   GET    /me/events/calendar      saves sent to the Meridies calendar, as
 *                                   Calendar items (the student Calendar merges them)
 *   PUT    /me/events/:id/save      Add to Calendar (targets + reminder)
 *   DELETE /me/events/:id/save
 *
 * "Me" is the caller's JWT. A student reads only Meridies-wide listings whose
 * audience is student or everyone; RLS (hub_events_select_student) says the
 * same, so a counselor-only row never reaches this code. The card's button
 * opens the college's own sign-up page (`url`); nothing here signs anyone up.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { collegeLogoUrls } from "../lib/collegeLogos.js";
import { loadCollegePhotos, type CollegePhotoRow } from "../lib/collegePhotos.js";
import { fromPostgrest, notFound } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { consumeRateLimit, limit } from "../lib/limits.js";
import {
  CALENDAR_TARGETS,
  EVENT_KIND_LABEL,
  REMINDERS,
  STUDENT_KINDS,
  forStudents,
  isUpcoming,
  toCollegeRef,
  toHubEvent,
  toSave,
  type CollegeRef,
  type HubEvent,
  type SavedState,
} from "../lib/eventsHub.js";
import { collegesOnLists, listRowsFor } from "../lib/rosterColleges.js";
import { LOOKUPS_PER_USER_PER_DAY, cleanSchedule, lookUpSoon, needsLookup, type DiscoveryCollege } from "../lib/eventsDiscovery.js";
import { COLLEGE_WITH_MEDIA, collegeRefOf, hubEventOf, savedCalendarItems } from "../lib/eventReads.js";
import { ifAvailable } from "../lib/ifAvailable.js";
import { rankSimilar, similarColleges, toProfile } from "../lib/similarColleges.js";

type Row = Record<string, unknown>;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

async function hydrate(
  request: FastifyRequest,
  rows: Row[],
  photos?: Map<string, CollegePhotoRow>,
  logos?: Map<string, string>
): Promise<HubEvent[]> {
  const collegeIds = [...new Set(rows.map((r) => String(r.college_id ?? "")).filter(Boolean))];
  const eventIds = rows.map((r) => String(r.id));
  const [colleges, saves] = await Promise.all([
    collegeIds.length
      ? request.db.from("colleges").select("id, slug, name, aka").in("id", collegeIds)
      : Promise.resolve({ data: [], error: null }),
    eventIds.length
      ? request.db.from("hub_event_saves").select("*").eq("profile_id", request.auth.userId).in("event_id", eventIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (colleges.error) throw fromPostgrest(colleges.error);
  if (saves.error) throw fromPostgrest(saves.error);
  const byCollege = new Map<string, CollegeRef>(((colleges.data ?? []) as Row[]).map((r) => [String(r.id), toCollegeRef(r, photos, logos)]));
  const bySave = new Map<string, SavedState>(((saves.data ?? []) as Row[]).map((r) => [String(r.event_id), toSave(r)]));
  return rows.map((r) =>
    toHubEvent(r, request.auth.userId, r.college_id ? (byCollege.get(String(r.college_id)) ?? null) : null, bySave.get(String(r.id)) ?? null)
  );
}

/** The first day a listing may have ended on and still count: a day of slack covers every time zone. */
const sinceDate = () => new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);

/** Upcoming listings this student may see, earliest first. */
async function studentRows(request: FastifyRequest): Promise<Row[]> {
  const since = sinceDate();
  const { data, error } = await request.db
    .from("hub_events")
    .select("*")
    .is("created_by", null)
    .is("firm_id", null)
    .in("audience", ["student", "everyone"])
    .or(`start_date.gte.${since},end_date.gte.${since}`)
    .order("start_date", { ascending: true })
    .order("start_time", { ascending: true, nullsFirst: true })
    .limit(500);
  if (error) throw fromPostgrest(error);
  return ((data ?? []) as Row[]).filter((r) => forStudents(r) && isUpcoming(r));
}

/** What the page is built from, however it was read. */
type MyEventsRead = {
  events: HubEvent[];
  /** The colleges on the student's own list, in list order. */
  mine: Set<string>;
  /** Up to six like them, each with the listed college it is closest to. */
  similarIds: { id: string; similarTo: string }[];
  /** `colleges` rows of both. */
  byId: Map<string, Row>;
  refOf: (id: string) => CollegeRef | null;
  offerings: Row[];
  /** The colleges being looked up on their own sites now. */
  lookups: Promise<DiscoveryCollege[]>;
};

/** A college as the lookup rule reads it. */
type LookupRow = { id: string; name: unknown; website: unknown; visit_url_checked_at: unknown };

/**
 * Look up, in the background, what nobody has looked up this week: the student's own colleges first (up to four a
 * load), then two similar ones. Each lookup is a Sonnet research run on the shared events-discovery budget, so one
 * account's page loads queue at most a few a day (lib/eventsDiscovery.ts).
 */
async function startLookups(request: FastifyRequest, mine: LookupRow[], similar: LookupRow[]): Promise<DiscoveryCollege[]> {
  const stale = (rows: LookupRow[], n: number) =>
    rows
      .filter((r) => needsLookup(r.visit_url_checked_at as string | null))
      .slice(0, n)
      .map((r) => ({ id: r.id, name: String(r.name), website: (r.website as string | null) ?? null }));
  const wanted = [...stale(mine, 4), ...stale(similar, 2)];
  if (!wanted.length) return [];
  const allowed = await consumeRateLimit(`events:lookup:${request.auth.userId}`, LOOKUPS_PER_USER_PER_DAY, 86_400);
  return allowed ? lookUpSoon(wanted, request.log) : [];
}

/** The listed ids, a typed name counting as the college it was matched to (lib/rosterColleges.ts collegesOnLists). */
function listedIds(list: Row[], matches: Row[]): Set<string> {
  const byName = new Map<string, string>();
  for (const m of matches) if (m.college_id) byName.set(String(m.name).toLowerCase(), String(m.college_id));
  const out = new Set<string>();
  for (const r of list) {
    const id = (r.college_id as string | null) ?? byName.get(String(r.name ?? "").toLowerCase()) ?? null;
    if (id) out.add(id);
  }
  return out;
}

const SIMILAR_MAX = 6;

/**
 * `public.my_events_rows` (20261223200002) answers everything but the similar colleges' own rows, which wait on the
 * ranking (lib/similarColleges.ts): two steps in all. Null until the function is there.
 */
async function readAtOnce(request: FastifyRequest): Promise<MyEventsRead | null> {
  const rows = await ifAvailable<Record<string, Row[]>>("my_events_rows", () => request.db.rpc("my_events_rows", { p_since: sinceDate() }));
  if (!rows) return null;
  const me = request.auth.userId;
  const mine = listedIds(rows.list!, rows.matches!);
  const candidates = new Map(rows.candidates!.map((r) => [String(r.college_id), r]));
  const similarIds = rankSimilar(rows.stats!.map((r) => toProfile(r)), rows.candidates!.map((r) => toProfile(r)), SIMILAR_MAX).map(
    ({ id, similarTo }) => ({ id, similarTo })
  );
  const byId = new Map(rows.colleges!.map((r) => [String(r.id), r]));
  const lookups = startLookups(
    request,
    [...mine].map((id) => byId.get(id)).filter((r): r is Row => Boolean(r)) as LookupRow[],
    similarIds.map(({ id }) => ({ ...candidates.get(id)!, id }) as LookupRow)
  );
  // Awaited with the answer; this keeps an early failure from counting as unhandled meanwhile.
  lookups.catch(() => {});

  let offerings = rows.offerings!;
  if (similarIds.length) {
    const { data, error } = await request.db
      .from("colleges")
      .select(`${COLLEGE_WITH_MEDIA}, website, visit_url, visit_url_checked_at, offerings:college_visit_offerings(*)`)
      .in("id", similarIds.map((x) => x.id));
    if (error) throw fromPostgrest(error);
    const extra = (data ?? []) as unknown as Row[];
    for (const r of extra) byId.set(String(r.id), r);
    offerings = [...offerings, ...extra.flatMap((r) => (r.offerings ?? []) as Row[])].sort((a, b) =>
      String(a.kind) < String(b.kind) ? -1 : String(a.kind) > String(b.kind) ? 1 : 0
    );
  }
  return {
    events: rows.events!.filter((r) => forStudents(r) && isUpcoming(r)).map((r) => hubEventOf(r, me)),
    mine,
    similarIds,
    byId,
    refOf: (id) => (byId.has(id) ? collegeRefOf(byId.get(id)!) : null),
    offerings,
    lookups,
  };
}

/** The same, read step by step, for a database without `my_events_rows`. */
async function readInSteps(request: FastifyRequest): Promise<MyEventsRead> {
  const [rows, myList] = await Promise.all([studentRows(request), listRowsFor(request.db, [request.auth.userId])]);
  const mine = new Set((await collegesOnLists(request.db, myList)).keys());
  const similarIds = await similarColleges(request.db, [...mine], SIMILAR_MAX);
  const allIds = [...mine, ...similarIds.map((x) => x.id)];
  // One photo read for every college the page names. Never throws.
  const named = [...allIds, ...rows.map((r) => String(r.college_id ?? ""))];
  const [photos, logos] = await Promise.all([loadCollegePhotos(request.db, named, request.log), collegeLogoUrls(request.db, named, request.log)]);
  const events = await hydrate(request, rows, photos, logos);
  if (!allIds.length) {
    return { events, mine, similarIds, byId: new Map(), refOf: () => null, offerings: [], lookups: Promise.resolve([]) };
  }
  const [colleges, offered] = await Promise.all([
    request.db.from("colleges").select("id, slug, name, aka, website, visit_url, visit_url_checked_at").in("id", allIds),
    request.db.from("college_visit_offerings").select("*").in("college_id", allIds).order("kind"),
  ]);
  if (colleges.error) throw fromPostgrest(colleges.error);
  if (offered.error) throw fromPostgrest(offered.error);
  const byId = new Map(((colleges.data ?? []) as Row[]).map((r) => [String(r.id), r]));
  const rowsOf = (ids: string[]) => ids.map((id) => byId.get(id)).filter((r): r is Row => Boolean(r)) as LookupRow[];
  const lookups = startLookups(request, rowsOf([...mine]), rowsOf(similarIds.map((x) => x.id)));
  lookups.catch(() => {});
  return {
    events,
    mine,
    similarIds,
    byId,
    refOf: (id) => (byId.has(id) ? toCollegeRef(byId.get(id)!, photos, logos) : null),
    offerings: (offered.data ?? []) as Row[],
    lookups,
  };
}

/** A college_visit_offerings row as a card: dates on the college's own site. */
function toOffering(r: Row, college: CollegeRef | null) {
  const kind = String(r.kind);
  return {
    id: String(r.id),
    collegeId: String(r.college_id),
    college,
    kind,
    kindLabel: (EVENT_KIND_LABEL as Record<string, string>)[kind] ?? kind,
    title: String(r.title),
    schedule: cleanSchedule(r.schedule as string | null),
    url: String(r.url),
    checkedAt: String(r.checked_at),
    cta: kind === "campus-tour" || kind === "open-house" ? "Plan a visit" : "Register",
  };
}

function offeringMatches(o: ReturnType<typeof toOffering>, q: string): boolean {
  if (!q) return true;
  return [o.title, o.kindLabel, o.schedule ?? "", o.college?.name ?? "", o.college?.shortName ?? ""].join(" ").toLowerCase().includes(q);
}

function matches(e: HubEvent, q: string): boolean {
  if (!q) return true;
  return [e.name, e.host, e.kindLabel, e.place, e.description ?? "", e.college?.name ?? "", e.college?.shortName ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

export default async function myEventRoutes(app: FastifyInstance) {
  const student = [app.authenticate, requireRole("student")];

  app.get("/", { preHandler: [...student, limit("me:events", 120, 60)] }, async (request) => {
    const q = z
      .object({
        q: z.string().trim().max(120).optional(),
        kind: z.enum(["all", ...STUDENT_KINDS] as [string, ...string[]]).optional(),
      })
      .parse(request.query);

    const read = (await readAtOnce(request)) ?? (await readInSteps(request));
    const { mine, similarIds, byId, refOf } = read;
    const needle = (q.q ?? "").toLowerCase();
    const events = read.events.filter((e) => (!q.kind || q.kind === "all" || e.kind === q.kind) && matches(e, needle));

    let visitPages: { college: CollegeRef; url: string; checkedAt: string | null }[] = [];
    let offerings: ReturnType<typeof toOffering>[] = [];
    let similar: {
      college: CollegeRef;
      similarTo: CollegeRef | null;
      visitUrl: string | null;
      events: HubEvent[];
      offerings: ReturnType<typeof toOffering>[];
    }[] = [];
    if (mine.size || similarIds.length) {
      const allOfferings = read.offerings
        .map((r) => toOffering(r, refOf(String(r.college_id))))
        .filter((o) => (!q.kind || q.kind === "all" || o.kind === q.kind) && offeringMatches(o, needle));

      // Each listed college's visit page: somewhere to sign up even when its
      // dates aren't listed.
      visitPages = [...mine]
        .map((id) => byId.get(id))
        .filter((r): r is Row => Boolean(r?.visit_url))
        .map((r) => ({ college: refOf(String(r.id))!, url: String(r.visit_url), checkedAt: (r.visit_url_checked_at as string | null) ?? null }))
        .sort((a, b) => a.college.shortName.localeCompare(b.college.shortName));
      offerings = allOfferings.filter((o) => mine.has(o.collegeId));

      similar = similarIds
        .map(({ id, similarTo }) => {
          const r = byId.get(id);
          if (!r) return null;
          return {
            college: refOf(id)!,
            similarTo: refOf(similarTo),
            visitUrl: (r.visit_url as string | null) ?? null,
            events: events.filter((e) => e.college?.id === id),
            offerings: allOfferings.filter((o) => o.collegeId === id),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
    }
    const lookingUp = (await read.lookups).map((c) => refOf(c.id)).filter((x): x is CollegeRef => x !== null);

    const similarSet = new Set(similarIds.map((x) => x.id));
    return {
      forYourColleges: events.filter((e) => e.college && mine.has(e.college.id)),
      /** What the student's colleges offer whose dates aren't listed: a card each, "dates on the college's site". */
      offerings,
      visitPages,
      /** Colleges like the student's, each with its events, offerings and visit page. */
      similar,
      more: events.filter((e) => !e.college || (!mine.has(e.college.id) && !similarSet.has(e.college.id))),
      /** Colleges being looked up right now; their events land in a minute or so. */
      lookingUp,
      /** How many colleges the student has listed, so the page can say "add colleges" when it's none. */
      listedColleges: mine.size,
    };
  });

  app.get("/calendar", { preHandler: [...student, limit("me:events-calendar", 240, 60)] }, async (request) => {
    const q = z.object({ from: isoDate.optional(), to: isoDate.optional() }).parse(request.query);
    return savedCalendarItems(request.db, request.auth.userId, q);
  });

  app.put("/:id/save", { preHandler: [...student, limit("me:events-save", 120, 60)] }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const b = z
      .object({ targets: z.array(z.enum(CALENDAR_TARGETS)).min(1).max(4), reminder: z.enum(REMINDERS).optional() })
      .strict()
      .parse(request.body);
    const { data: listing, error: e1 } = await request.db.from("hub_events").select("id").eq("id", id).maybeSingle();
    if (e1) throw fromPostgrest(e1);
    if (!listing) throw notFound("That event isn't available");
    const { data, error } = await request.db
      .from("hub_event_saves")
      .upsert(
        {
          profile_id: request.auth.userId,
          event_id: id,
          targets: [...new Set(b.targets)],
          reminder: b.reminder ?? "none",
          saved_at: new Date().toISOString(),
        },
        { onConflict: "profile_id,event_id" }
      )
      .select("*")
      .single();
    if (error) throw fromPostgrest(error);
    return toSave(data as Row);
  });

  app.delete("/:id/save", { preHandler: [...student, limit("me:events-unsave", 120, 60)] }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { error } = await request.db.from("hub_event_saves").delete().eq("profile_id", request.auth.userId).eq("event_id", id);
    if (error) throw fromPostgrest(error);
    return { deleted: true };
  });
}
