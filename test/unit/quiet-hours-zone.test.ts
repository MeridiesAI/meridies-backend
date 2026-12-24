// Quiet hours with a time zone this server can't read (accountability_settings.timezone is free text a counselor
// writes: the app offers the BROWSER's zone list, and the table takes any string). Reading it used to throw a
// RangeError out of inQuietHours, which the scheduled-message dispatcher and the student reminders call inside one
// loop over every practice's rows: one counselor's bad zone stopped the run for everyone behind them, every run.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_SETTINGS, inQuietHours, nextSendWindow, quietHoursZone, settingsTimeZone } from "../../src/lib/accountability.js";
import { dispatchDueMessages } from "../../src/lib/studentMessages.js";

const UNREADABLE = ["", "   ", "New York", "America/New York", "GMT+5", "Not/AZone"];
const NIGHT = new Date("2026-10-09T02:00:00Z"); // 22:00 in New York
const NOON = new Date("2026-10-09T16:00:00Z"); // 12:00 in New York

test("a zone this server can't read is read as the default zone, never a throw", () => {
  const ny = { ...DEFAULT_SETTINGS, quiet_hours_start: 21, quiet_hours_end: 8, timezone: "America/New_York" };
  for (const timezone of UNREADABLE) {
    const s = { ...ny, timezone };
    assert.equal(quietHoursZone(timezone), "America/New_York", JSON.stringify(timezone));
    assert.equal(inQuietHours(s, NIGHT), true, JSON.stringify(timezone));
    assert.equal(inQuietHours(s, NOON), false, JSON.stringify(timezone));
    assert.equal(nextSendWindow(s, NIGHT), nextSendWindow(ny, NIGHT), JSON.stringify(timezone));
  }
  assert.equal(quietHoursZone(null), "America/New_York");
  assert.equal(quietHoursZone(undefined), "America/New_York");
  // A real zone is used as saved.
  assert.equal(quietHoursZone("America/Los_Angeles"), "America/Los_Angeles");
  assert.equal(inQuietHours({ ...ny, timezone: "America/Los_Angeles" }, NIGHT), false, "19:00 in Los Angeles");
});

test("the settings route's zone is one this server knows", () => {
  for (const z of ["America/New_York", "Asia/Kolkata", "UTC", " Europe/London "]) assert.equal(settingsTimeZone.safeParse(z).success, true, z);
  assert.equal(settingsTimeZone.parse(" Europe/London "), "Europe/London");
  for (const z of UNREADABLE) assert.equal(settingsTimeZone.safeParse(z).success, false, JSON.stringify(z));
  assert.equal(settingsTimeZone.safeParse("x".repeat(61)).success, false);
});

test("the midnight hour is hour 0 on every Node (hour12: false wrote it as 24 on Node 20)", () => {
  // 00:30 in New York.
  const at = new Date("2026-10-09T04:30:00Z");
  const from = (start: number, end: number) => ({ ...DEFAULT_SETTINGS, quiet_hours_start: start, quiet_hours_end: end, timezone: "America/New_York" });
  assert.equal(inQuietHours(from(0, 7), at), true, "0 to 7 holds at 00:30");
  assert.equal(inQuietHours(from(21, 8), at), true, "21 to 8 holds at 00:30");
  assert.equal(inQuietHours(from(22, 0), at), false, "22 to 0 has ended by 00:30");
  assert.equal(inQuietHours(from(1, 5), at), false, "1 to 5 hasn't started at 00:30");
});

/** A service client that answers the three reads and writes the dispatcher makes before it decides to hold a row. */
function fakeClient(messages: Record<string, unknown>[], zoneOf: Record<string, string>) {
  const held: { id: unknown; scheduledFor: unknown }[] = [];
  const from = (table: string) => {
    const filters: Record<string, unknown> = {};
    let update: Record<string, unknown> | null = null;
    const answer = () => {
      if (table === "student_messages" && update) {
        held.push({ id: filters.id, scheduledFor: update.scheduled_for });
        return { data: null, error: null };
      }
      if (table === "student_messages") return { data: messages, error: null };
      if (table === "accountability_settings") {
        const counselor = String(filters.counselor_id);
        return { data: [{ ...DEFAULT_SETTINGS, counselor_id: counselor, student_id: null, timezone: zoneOf[counselor] }], error: null };
      }
      throw new Error(`unexpected read of ${table}`);
    };
    const b: Record<string, unknown> = {
      select: () => b,
      update: (v: Record<string, unknown>) => ((update = v), b),
      eq: (k: string, v: unknown) => ((filters[k] = v), b),
      lte: () => b,
      order: () => b,
      limit: () => b,
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(answer).then(ok, bad),
    };
    return b;
  };
  return { svc: { from } as unknown as SupabaseClient, held };
}

test("one counselor's unreadable zone doesn't stop the scheduled-message run for the practices behind it", async () => {
  mock.timers.enable({ apis: ["Date"], now: NIGHT.getTime() });
  try {
    const row = (id: string, counselor: string) => ({ id, counselor_id: counselor, student_id: `s-${id}`, status: "scheduled", scheduled_for: "2026-10-09T01:00:00Z" });
    const { svc, held } = fakeClient([row("m1", "c-bad"), row("m2", "c-ok")], { "c-bad": "Not/AZone", "c-ok": "America/New_York" });
    const log = { info() {}, warn() {}, error() {} };
    // Was: RangeError (Invalid time zone specified) at m1, so m2 was never reached, on this run and every later one.
    const tally = await dispatchDueMessages(svc, log as never);
    assert.deepEqual(tally, { sent: 0, queued: 0, failed: 0, held: 2 });
    assert.deepEqual(held.map((h) => h.id), ["m1", "m2"]);
    // Both wait for 09:00 New York: the unreadable zone is read as the default one.
    assert.deepEqual(held.map((h) => h.scheduledFor), ["2026-10-09T13:00:00.000Z", "2026-10-09T13:00:00.000Z"]);
  } finally {
    mock.timers.reset();
  }
});
