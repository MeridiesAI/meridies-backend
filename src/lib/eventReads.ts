/**
 * The Events reads that take one round trip (routes/events.ts, routes/myEvents.ts): a listing is read together with
 * its college, that college's photo and logo and the caller's own save, instead of listings first and the rest after.
 * Everything runs on the caller's client, so RLS decides every row as it does for a plain read.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { logoUrlOf, type CollegeLogoRow } from "./collegeLogos.js";
import { PHOTO_COLUMNS, toCollegePhoto, type CollegePhotoRow } from "./collegePhotos.js";
import { fromPostgrest } from "./errors.js";
import { toCalendarItem, toCollegeRef, toHubEvent, toSave, type CollegeRef, type HubEvent } from "./eventsHub.js";

type Row = Record<string, unknown>;

/** A college as an event card needs it, for an embedded select. */
export const COLLEGE_WITH_MEDIA =
  `id, slug, name, aka, photo:college_photos(${PHOTO_COLUMNS}), logo:college_logos(college_id, storage_path, checked_at)`;

/** `toCollegeRef` for a college row that carries its own `photo` and `logo`. */
export function collegeRefOf(r: Row): CollegeRef {
  const ref = toCollegeRef(r);
  return { ...ref, photo: toCollegePhoto(r.photo as CollegePhotoRow | null, ref.name), logoUrl: logoUrlOf(r.logo as CollegeLogoRow | null) };
}

/** A listing read with its college (`college_ref`) and the caller's save (`save`). */
export function hubEventOf(r: Row, viewerId: string): HubEvent {
  const college = r.college_ref as Row | null;
  const save = r.save as Row | null;
  return toHubEvent(r, viewerId, college ? collegeRefOf(college) : null, save ? toSave(save) : null);
}

const MISSING_TTL_MS = 60_000;
/** PostgREST's and Postgres's "that relation, column or function isn't here". */
const NOT_HERE = new Set(["PGRST200", "PGRST202", "PGRST204", "PGRST205", "42P01", "42703", "42883"]);
const missingUntil = new Map<string, number>();

/**
 * One of these reads, or null when the database doesn't have what it needs yet (remembered for a minute): the
 * caller then reads the older way. Any other failure is the caller's error, as before.
 */
export async function ifAvailable<T>(
  name: string,
  read: () => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>,
  now: number = Date.now()
): Promise<T | null> {
  if (now < (missingUntil.get(name) ?? 0)) return null;
  const { data, error } = await read();
  if (!error) return data as T;
  if (!NOT_HERE.has(error.code ?? "")) throw fromPostgrest(error);
  missingUntil.set(name, now + MISSING_TTL_MS);
  return null;
}

/** For tests. */
export function resetEventReads(): void {
  missingUntil.clear();
}

/**
 * The caller's saves sent to the Meridies calendar that overlap [from, to], as Calendar items, earliest first. One
 * read whoever asks: a save with its listing and the college's name, which is all a calendar item shows.
 */
export async function savedCalendarItems(db: SupabaseClient, userId: string, range: { from?: string; to?: string }) {
  let builder = db
    .from("hub_event_saves")
    .select("event_id, event:hub_events!inner(*, college_ref:colleges(id, slug, name, aka))")
    .eq("profile_id", userId)
    .contains("targets", ["meridies"]);
  if (range.to) builder = builder.lte("event.start_date", range.to);
  const { data, error } = await builder.limit(1000);
  if (error) throw fromPostgrest(error);
  return ((data ?? []) as unknown as { event: Row }[])
    .map((r) => r.event)
    .filter((e) => !range.from || String(e.end_date ?? e.start_date) >= range.from)
    .sort((a, b) => (String(a.start_date) < String(b.start_date) ? -1 : String(a.start_date) > String(b.start_date) ? 1 : 0))
    .map((e) => toCalendarItem(hubEventOf(e, userId)));
}
