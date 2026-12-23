/**
 * Roster and student detail.
 *
 * `GET /students/:id` assembles the `profile` object the frontend already
 * expects (activities, awards, essays, colleges, notes, flags, reports) from
 * the normalized tables, so meridies-app's existing types keep working while
 * the data underneath is properly relational.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { badRequest, forbidden, fromPostgrest, notFound } from "../lib/errors.js";
import { assertCanEditStudent, assertCanViewStudent, canArchive, requireRole } from "../lib/guards.js";
import { rosterLastActive } from "../lib/inactivity.js";
import { limit } from "../lib/limits.js";
import { isProfileTooLarge, MAX_PROFILE_BYTES, mergeProfile, profileBytes } from "../lib/profileSize.js";
import { signAvatarUrls } from "../lib/studentAvatar.js";
import { many, ofStudent, one, readViewableStudent, type StudentRead } from "../lib/studentReads.js";
import { serviceClient } from "../lib/supabase.js";
import {
  toActivity,
  toAward,
  toCollege,
  toDeadline,
  toEssay,
  toFamilyReport,
  toMeridiesUser,
  toNarrativeFlag,
  toNote,
  toPolygonAxis,
  toSchoolReframing,
  toStudentStatus,
} from "../lib/serialize.js";

const idParam = z.object({ id: z.string().uuid("Not a valid student id") });

const ROSTER_COLUMNS =
  "id, full_name, email, role, onboarding_step, onboarding_complete, counselor_id, avatar_url, timezone, title, headline, hometown, high_school, grad_year, profile, counselor_approved_at, archived_at, last_active_at" as const;

const patchStudentSchema = z
  .object({
    headline: z.string().trim().max(300),
    hometown: z.string().trim().max(200),
    highSchool: z.string().trim().max(200),
    gradYear: z.string().trim().regex(/^(\d{4})?$/, "Use a four-digit year, like 2027"),
    profile: z.record(z.unknown()).refine((p) => profileBytes(p) <= MAX_PROFILE_BYTES, "Profile is too large"),
    archived: z.boolean(),
  })
  .partial()
  .strict();

type Row = Record<string, unknown>;

/** Everything GET /students/:id puts together, as rows. */
type StudentRecord = {
  profile: Row | null;
  counselorName: string | null;
  academics: Row | null;
  /** RLS keeps this counselor-only, so a student reading their own record gets null, not an assessment of them. */
  override: Row | null;
} & Record<
  "activities" | "awards" | "essays" | "colleges" | "notes" | "flags" | "reports" | "reframing" | "axes" | "deadlines",
  Row[]
>;

/** The whole record in one trip (lib/studentReads.ts). The orders and limits are recordRows' own. */
const RECORD_READ: StudentRead = {
  name: "student-record",
  select: [
    "*",
    // The primary counselor. A self-reference is embedded by its column; `profiles!counselor_id` would be the roster.
    "counselor:counselor_id(full_name)",
    ofStudent("academics", "student_academics"),
    ofStudent("activities", "activities"),
    ofStudent("awards", "awards"),
    ofStudent("essays", "essays"),
    ofStudent("colleges", "student_colleges"),
    ofStudent("notes", "meeting_notes"),
    ofStudent("flags", "narrative_flags"),
    ofStudent("reports", "family_reports"),
    ofStudent("reframing", "school_reframing"),
    ofStudent("axes", "student_polygon_axes"),
    ofStudent("deadlines", "deadlines"),
    ofStudent("override", "student_status_overrides"),
  ].join(", "),
  shape: (q) =>
    q
      .order("sort_order", { referencedTable: "activities" })
      .order("sort_order", { referencedTable: "awards" })
      .order("sort_order", { referencedTable: "essays" })
      .order("sort_order", { referencedTable: "colleges" })
      .order("meeting_date", { referencedTable: "notes", ascending: false })
      .limit(100, { referencedTable: "notes" })
      .order("created_at", { referencedTable: "flags", ascending: false })
      .order("created_at", { referencedTable: "reports", ascending: false })
      .limit(50, { referencedTable: "reports" })
      .order("created_at", { referencedTable: "reframing", ascending: false })
      .limit(50, { referencedTable: "reframing" })
      .eq("axes.hidden", false)
      .order("sort_order", { referencedTable: "axes" })
      .order("due_date", { referencedTable: "deadlines", ascending: true, nullsFirst: false }),
};

function recordFrom(row: Row): StudentRecord {
  return {
    profile: row,
    counselorName: (one(row.counselor)?.full_name as string | null | undefined) ?? null,
    academics: one(row.academics),
    activities: many(row.activities),
    awards: many(row.awards),
    essays: many(row.essays),
    colleges: many(row.colleges),
    notes: many(row.notes),
    flags: many(row.flags),
    reports: many(row.reports),
    reframing: many(row.reframing),
    axes: many(row.axes),
    deadlines: many(row.deadlines),
    override: one(row.override),
  };
}

/** The same record table by table, access check first: for a caller the one-trip read doesn't settle. */
async function recordRows(request: FastifyRequest, id: string): Promise<StudentRecord> {
  await assertCanViewStudent(request, id);

  const db = request.db;
  const [
    profile,
    academics,
    activities,
    awards,
    essays,
    colleges,
    notes,
    flags,
    reports,
    reframing,
    axes,
    deadlines,
    override,
  ] = await Promise.all([
    db.from("profiles").select("*").eq("id", id).maybeSingle(),
    db.from("student_academics").select("*").eq("student_id", id).maybeSingle(),
    db.from("activities").select("*").eq("student_id", id).order("sort_order"),
    db.from("awards").select("*").eq("student_id", id).order("sort_order"),
    db.from("essays").select("*").eq("student_id", id).order("sort_order"),
    db.from("student_colleges").select("*").eq("student_id", id).order("sort_order"),
    db.from("meeting_notes").select("*").eq("student_id", id).order("meeting_date", { ascending: false }).limit(100),
    db.from("narrative_flags").select("*").eq("student_id", id).order("created_at", { ascending: false }),
    db.from("family_reports").select("*").eq("student_id", id).order("created_at", { ascending: false }).limit(50),
    db.from("school_reframing").select("*").eq("student_id", id).order("created_at", { ascending: false }).limit(50),
    db.from("student_polygon_axes").select("*").eq("student_id", id).eq("hidden", false).order("sort_order"),
    db.from("deadlines").select("*").eq("student_id", id).order("due_date", { ascending: true, nullsFirst: false }),
    db.from("student_status_overrides").select("*").eq("student_id", id).maybeSingle(),
  ]);
  if (profile.error) throw fromPostgrest(profile.error);

  let counselorName: string | null = null;
  if (profile.data?.counselor_id) {
    const { data } = await db.from("profiles").select("full_name").eq("id", profile.data.counselor_id).maybeSingle();
    counselorName = data?.full_name ?? null;
  }
  const rows = (r: { data: unknown }) => (r.data ?? []) as Row[];
  return {
    profile: profile.data as Row | null,
    counselorName,
    academics: academics.data as Row | null,
    activities: rows(activities),
    awards: rows(awards),
    essays: rows(essays),
    colleges: rows(colleges),
    notes: rows(notes),
    flags: rows(flags),
    reports: rows(reports),
    reframing: rows(reframing),
    axes: rows(axes),
    deadlines: rows(deadlines),
    override: override.data as Row | null,
  };
}

export default async function studentRoutes(app: FastifyInstance) {
  /** The counselor's roster, each with their next open deadline. `?archived=true` lists the archived ones instead (to restore one). */
  app.get("/", { preHandler: [app.authenticate, requireRole("counselor"), limit("students:list", 120, 60)] }, async (request) => {
    const { archived } = z.object({ archived: z.enum(["true", "false"]).optional() }).parse(request.query ?? {});
    // Named columns, not `*`: only what the roster card needs. The profile blob
    // stays because the app draws from its keys here (the strength shape,
    // AxIS's panel, search); it is bounded on every write
    // (lib/profileSize.ts, and 20261024000081 in the database), like every
    // other text column below.
    let query = request.db.from("profiles").select(ROSTER_COLUMNS).eq("counselor_id", request.auth.userId);
    query = archived === "true" ? query.not("archived_at", "is", null) : query.is("archived_at", null);
    const { data: students, error } = await query.order("full_name");

    if (error) throw fromPostgrest(error);
    const rows = students ?? [];
    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id as string);

    // One query for every roster member's open deadlines, then pick the
    // earliest per student in memory — N+1 across a 60-student roster is the
    // difference between a snappy dashboard and a spinner. The counselor's own
    // read on each student (where they have overruled what the work implies)
    // is fetched alongside, because the sidebar renders it.
    // Photos: one signing batch, only for the rows this counselor's own RLS query just returned.
    const [{ data: deadlines }, { data: overrides }, avatars] = await Promise.all([
      request.db
        .from("deadlines")
        .select("*")
        .in("student_id", ids)
        .eq("done", false)
        .order("due_date", { ascending: true, nullsFirst: false }),
      request.db.from("student_status_overrides").select("*").in("student_id", ids),
      signAvatarUrls(serviceClient(), rows),
    ]);

    const next = new Map<string, unknown>();
    for (const d of deadlines ?? []) {
      const sid = d.student_id as string;
      if (!next.has(sid)) next.set(sid, toDeadline(d as never));
    }

    const status = new Map<string, unknown>();
    for (const o of overrides ?? []) {
      status.set(o.student_id as string, toStudentStatus(o as never));
    }

    return rows.map((row) => ({
      ...toMeridiesUser(row as never, {
        counselorName: request.profile.full_name,
        avatarUrl: avatars.get(row.id as string) ?? null,
      }),
      nextDeadline: next.get(row.id as string) ?? null,
      counselorStatus: status.get(row.id as string) ?? null,
      lastActiveAt: rosterLastActive(row as never),
    }));
  });

  app.get("/:id", { preHandler: app.authenticate }, async (request) => {
    const { id } = idParam.parse(request.params);
    const row = await readViewableStudent(request, id, RECORD_READ);
    const record = row ? recordFrom(row) : await recordRows(request, id);
    const { profile, counselorName } = record;
    if (!profile) throw notFound("That student isn't on your roster");
    const a = record.academics;

    // The photo is signed only after the caller's own client returned the row (readViewableStudent or assertCanViewStudent).
    const avatars = await signAvatarUrls(serviceClient(), [profile as { id: unknown; avatar_url?: unknown }]);
    const user = toMeridiesUser(profile as never, {
      counselorName,
      avatarUrl: avatars.get(id) ?? null,
      // The student themselves, or their primary counselor (profiles' update policy); routes/studentAvatar.ts.
      avatarEditable:
        profile.role === "student" &&
        (request.auth.userId === id || profile.counselor_id === request.auth.userId),
      extraProfile: {
        gpaWeighted: a?.gpa_weighted ?? undefined,
        gpaUnweighted: a?.gpa_unweighted ?? undefined,
        gpaScale: a?.gpa_scale ?? undefined,
        rigor: a?.rigor_context ?? undefined,
        sat: a?.sat_superscore ?? undefined,
        act: a?.act_composite ?? undefined,
        testStatus: a?.test_status ?? undefined,
        activities: record.activities.map((r) => toActivity(r as never)),
        awards: record.awards.map((r) => toAward(r as never)),
        essays: record.essays.map((r) => toEssay(r as never)),
        colleges: record.colleges.map((r) => toCollege(r as never)),
        notes: record.notes.map((r) => toNote(r as never)),
        narrativeFlags: record.flags.map((r) => toNarrativeFlag(r as never)),
        familyReports: record.reports.map((r) => toFamilyReport(r as never)),
        schoolReframing: record.reframing.map((r) => toSchoolReframing(r as never)),
        polygon: record.axes.map((r) => toPolygonAxis(r as never)),
      },
    });

    return {
      ...user,
      deadlines: record.deadlines.map((r) => toDeadline(r as never)),
      counselorStatus: record.override ? toStudentStatus(record.override as never) : null,
    };
  });

  app.patch(
    "/:id",
    { preHandler: [app.authenticate, limit("students:patch", 120, 60)] },
    async (request) => {
      const { id } = idParam.parse(request.params);
      await assertCanEditStudent(request, id);
      const patch = patchStudentSchema.parse(request.body);
      // Archiving takes a student out of the escalation sweep, scheduled
      // parent messages and reminders, so it is the counselor's call alone:
      // a student can neither archive nor restore themselves (the database
      // refuses it too, 20261024000025).
      if (patch.archived !== undefined && !canArchive(request.profile.role, request.auth.userId, id)) {
        throw forbidden("Only the student's counselor can archive or restore them");
      }

      // Read only when the profile is being merged: a failed read must not
      // become an empty base that the merge would then write over the stored one.
      let current: { profile?: unknown } | null = null;
      if (patch.profile !== undefined) {
        const read = await request.db.from("profiles").select("profile").eq("id", id).maybeSingle();
        if (read.error) throw fromPostgrest(read.error);
        current = read.data as { profile?: unknown } | null;
      }

      const update: Record<string, unknown> = {};
      if (patch.headline !== undefined) update.headline = patch.headline;
      if (patch.hometown !== undefined) update.hometown = patch.hometown;
      if (patch.highSchool !== undefined) update.high_school = patch.highSchool;
      if (patch.gradYear !== undefined) update.grad_year = patch.gradYear;
      if (patch.archived !== undefined)
        update.archived_at = patch.archived ? new Date().toISOString() : null;
      if (patch.profile !== undefined) {
        const { merged, tooLarge } = mergeProfile(current?.profile, patch.profile);
        if (tooLarge) throw badRequest("Profile is too large");
        update.profile = merged;
      }

      const { data, error } = await request.db
        .from("profiles")
        .update(update)
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (isProfileTooLarge(error)) throw badRequest("Profile is too large");
      if (error) throw fromPostgrest(error);
      if (!data) throw notFound("That student isn't on your roster");
      const avatars = await signAvatarUrls(serviceClient(), [data]);
      return toMeridiesUser(data as never, { counselorName: request.profile.full_name, avatarUrl: avatars.get(id) ?? null });
    }
  );

  // ---- The counselor's status override -------------------------------------
  //
  // Counselor-only in both directions. "At risk" is a professional assessment
  // about a student rather than a record belonging to them, which is the same
  // reasoning that keeps `parent_alerts` away from the student they concern.

  app.put(
    "/:id/status",
    {
      preHandler: [app.authenticate, requireRole("counselor"), limit("students:status", 120, 60)],
    },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = z
        .object({
          status: z.enum(["on-track", "at-risk", "ahead"]),
          note: z.string().trim().max(2000).nullable().optional(),
        })
        .strict()
        .parse(request.body);

      await assertCanEditStudent(request, id);

      const { data, error } = await request.db
        .from("student_status_overrides")
        .upsert(
          {
            student_id: id,
            status: body.status,
            note: body.note ?? null,
            set_by: request.auth.userId,
          },
          { onConflict: "student_id" }
        )
        .select("*")
        .single();
      if (error) throw fromPostgrest(error);
      return toStudentStatus(data as never);
    }
  );

  /** Drop the override and fall back to the status the work implies. */
  app.delete(
    "/:id/status",
    {
      preHandler: [app.authenticate, requireRole("counselor"), limit("students:status", 120, 60)],
    },
    async (request) => {
      const { id } = idParam.parse(request.params);
      await assertCanEditStudent(request, id);

      const { error } = await request.db
        .from("student_status_overrides")
        .delete()
        .eq("student_id", id);
      if (error) throw fromPostgrest(error);
      return { deleted: true };
    }
  );

  /** Archive rather than delete — the record is the counselor's work product. */
  app.delete("/:id", { preHandler: [app.authenticate, requireRole("counselor")] }, async (request) => {
    const { id } = idParam.parse(request.params);
    await assertCanEditStudent(request, id);

    const { error } = await request.db
      .from("profiles")
      .update({ archived_at: new Date().toISOString() })
      .eq("id", id);

    if (error) throw fromPostgrest(error);
    return { archived: true };
  });
}
