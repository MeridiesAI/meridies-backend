/**
 * Student accountability + parent communication.
 *
 * Note what is NOT here: there is no in-app inbox. Outbound goes to real email
 * or SMS via `message_deliveries`, because students don't check portals.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { registerCollection } from "../lib/collection.js";
import {
  ALERT_DEFAULTS,
  alertBlockedReason,
  buildBehindList,
  DEFAULT_SETTINGS,
  inQuietHours,
  loadSettings,
  nextSendWindow,
  resolveAlertRecipients,
  runEscalationSweep,
  settingsTimeZone,
} from "../lib/accountability.js";
import { badRequest, conflict, forbidden, fromPostgrest, HttpError, notFound } from "../lib/errors.js";
import { isSchemaMissing } from "../lib/axis/failsafe.js";
import { requireRole, resolveStudentId } from "../lib/guards.js";
import { enforceQuota, limit } from "../lib/limits.js";
import { deliverParentAlert, type ParentAlertRow } from "../lib/parentAlertDelivery.js";
import { recordSweepAudit } from "../lib/sweepSchedule.js";
import { toAlertPref, toFamilyVisibility, toStudentRedFlag } from "../lib/serialize.js";
import {
  FAMILY_CATEGORIES,
  FAMILY_COLUMNS,
  FAMILY_VISIBILITY_UNAVAILABLE,
  FAMILY_VISIBILITY_UNAVAILABLE_MESSAGE,
  loadFamilyVisibility,
} from "../lib/familyVisibility.js";
import { isResultsNotApplied } from "../lib/resultsAvailability.js";

const studentQuery = z.object({ studentId: z.string().uuid().optional() });

const guardianBody = z
  .object({
    full_name: z.string().trim().min(1).max(200),
    email: z.string().trim().email().max(254).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    relationship: z.string().trim().max(60).optional(),
    preferred_channel: z.enum(["email", "sms", "both"]).optional(),
    alerts_enabled: z.boolean().optional(),
    receives_reports: z.boolean().optional(),
    is_primary: z.boolean().optional(),
  })
  .partial({ full_name: true })
  .strict();

const deliverableBody = z
  .object({
    kind: z.enum([
      "essay", "common-app-section", "activity-list", "document",
      "test-registration", "recommendation", "aid-form", "custom",
    ]),
    title: z.string().trim().min(1).max(300),
    essay_id: z.string().uuid().nullable().optional(),
    student_college_id: z.string().uuid().nullable().optional(),
    target_words: z.number().int().min(0).max(100_000).nullable().optional(),
    current_words: z.number().int().min(0).max(100_000).optional(),
    progress_pct: z.number().int().min(0).max(100).optional(),
    status: z.enum(["not-started", "in-progress", "stalled", "review", "complete"]).optional(),
    due_date: z.string().date().nullable().optional(),
  })
  .partial({ kind: true, title: true })
  .strict();

export default async function accountabilityRoutes(app: FastifyInstance) {
  registerCollection(app, {
    path: "guardians", table: "guardians", body: guardianBody,
    toDto: (r) => r, orderBy: { column: "created_at", ascending: true },
  });

  registerCollection(app, {
    path: "deliverables", table: "deliverables", body: deliverableBody,
    toDto: (r) => r, orderBy: { column: "due_date", ascending: true },
  });

  /** The alert list: who is behind, and on what. */
  app.get(
    "/overview",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("accountability:overview", 120, 60)] },
    async (request) => {
      const [students, settings] = await Promise.all([
        buildBehindList(request, request.auth.userId),
        loadSettings(request, request.auth.userId),
      ]);
      return { students, settings, quietHoursNow: inQuietHours(settings) };
    }
  );

  app.get(
    "/settings",
    { preHandler: [app.authenticate, requireRole("counselor")] },
    async (request) => {
      const { studentId } = studentQuery.parse(request.query);
      if (studentId) await resolveStudentId(request, studentId, "view");
      return loadSettings(request, request.auth.userId, studentId);
    }
  );

  app.put(
    "/settings",
    {
      preHandler: [app.authenticate, requireRole("counselor"), limit("accountability:settings", 60, 60)],
    },
    async (request) => {
      const b = z
        .object({
          studentId: z.string().uuid().nullable().optional(),
          enabled: z.boolean().optional(),
          stallAfterDays: z.number().int().min(1).max(90).optional(),
          escalateAfterHours: z.number().int().min(1).max(720).optional(),
          minDaysBetweenAlerts: z.number().int().min(1).max(90).optional(),
          autoSendParentAlerts: z.boolean().optional(),
          alertOnLowQuality: z.boolean().optional(),
          quietHoursStart: z.number().int().min(0).max(23).nullable().optional(),
          quietHoursEnd: z.number().int().min(0).max(23).nullable().optional(),
          // A zone this server can read: quiet hours, held sends and reminders are all told in it.
          timezone: settingsTimeZone.optional(),
          // The alert settings (20261111000003): null switches the inactivity alert off.
          inactiveAlertDays: z.number().int().min(1).max(90).nullable().optional(),
          notifyOnEssay: z.boolean().optional(),
          weeklyDigest: z.enum(["off", "draft"]).optional(),
        })
        .strict()
        .parse(request.body);

      if (b.studentId) await resolveStudentId(request, b.studentId, "edit");

      const row: Record<string, unknown> = {
        counselor_id: request.auth.userId,
        student_id: b.studentId ?? null,
      };
      if (b.enabled !== undefined) row.enabled = b.enabled;
      if (b.stallAfterDays !== undefined) row.stall_after_days = b.stallAfterDays;
      if (b.escalateAfterHours !== undefined) row.escalate_after_hours = b.escalateAfterHours;
      if (b.minDaysBetweenAlerts !== undefined) row.min_days_between_alerts = b.minDaysBetweenAlerts;
      if (b.autoSendParentAlerts !== undefined) row.auto_send_parent_alerts = b.autoSendParentAlerts;
      if (b.alertOnLowQuality !== undefined) row.alert_on_low_quality = b.alertOnLowQuality;
      if (b.quietHoursStart !== undefined) row.quiet_hours_start = b.quietHoursStart;
      if (b.quietHoursEnd !== undefined) row.quiet_hours_end = b.quietHoursEnd;
      if (b.timezone !== undefined) row.timezone = b.timezone;
      if (b.inactiveAlertDays !== undefined) row.inactive_alert_days = b.inactiveAlertDays;
      if (b.notifyOnEssay !== undefined) row.notify_on_essay = b.notifyOnEssay;
      if (b.weeklyDigest !== undefined) row.weekly_digest = b.weeklyDigest;
      const setsAlerts = Object.keys(ALERT_DEFAULTS).some((k) => k in row);

      // The scope's unique index is on (counselor_id, coalesce(student_id, zero uuid)), an expression
      // PostgREST's on_conflict can't name, so an upsert here always failed: find the row, then
      // update it or insert one.
      let existing = request.db
        .from("accountability_settings")
        .select("id")
        .eq("counselor_id", request.auth.userId);
      existing = b.studentId ? existing.eq("student_id", b.studentId) : existing.is("student_id", null);
      const { data: found, error: findErr } = await existing.maybeSingle();
      if (findErr) throw fromPostgrest(findErr);

      // A first save starts from what applies now (the student's counselor-wide settings, or ours),
      // so the keys the request leaves out keep their values instead of falling to the column
      // defaults (no quiet hours, alerts back on).
      // The alert settings are seeded too, so a student's override starts from the counselor's alerts;
      // on a database without their columns the insert is retried without them.
      let seed: Record<string, unknown> = {};
      let alertSeed: Record<string, unknown> = {};
      if (!found) {
        const now = (await loadSettings(request, request.auth.userId, b.studentId ?? undefined)) as Record<string, unknown>;
        seed = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, now[k]]));
        alertSeed = Object.fromEntries(Object.keys(ALERT_DEFAULTS).map((k) => [k, now[k]]));
      }
      let { data, error } = found
        ? await request.db.from("accountability_settings").update(row).eq("id", found.id as string).select("*").single()
        : await request.db.from("accountability_settings").insert({ ...seed, ...alertSeed, ...row }).select("*").single();
      if (error && isSchemaMissing(error) && !found && !setsAlerts) {
        ({ data, error } = await request.db.from("accountability_settings").insert({ ...seed, ...row }).select("*").single());
      }
      if (error && isSchemaMissing(error) && setsAlerts) {
        throw new HttpError(503, "Alert settings aren't switched on yet.", "alert_settings_unavailable");
      }

      if (error) throw fromPostgrest(error);
      return { ...DEFAULT_SETTINGS, ...ALERT_DEFAULTS, ...(data as object) };
    }
  );

  // ---- Alert recipients ----------------------------------------------------
  //
  // Who is copied when an alert or a family update goes out. Counselor-written:
  // a student switching off the alerts about themselves is the one thing this
  // must not permit, which is why it does not use the standard student-scoped
  // policies. Readable by the student, so the arrangement is not a secret.

  app.get(
    "/alert-prefs",
    { preHandler: [app.authenticate, limit("alert-prefs:read", 240, 60)] },
    async (request) => {
      const { studentId } = studentQuery.parse(request.query);
      const student = await resolveStudentId(request, studentId, "view");

      const { data, error } = await request.db
        .from("student_alert_prefs")
        .select("*")
        .eq("student_id", student)
        .maybeSingle();
      if (error) throw fromPostgrest(error);

      // No row means the default, not "unknown": parents on, student off.
      return data
        ? toAlertPref(data as Record<string, unknown>)
        : {
            studentId: student,
            copyParents: true,
            copyStudent: false,
            note: null,
            updatedBy: null,
            updatedAt: null,
          };
    }
  );

  app.put(
    "/alert-prefs",
    {
      preHandler: [app.authenticate, requireRole("counselor"), limit("alert-prefs:put", 120, 60)],
    },
    async (request) => {
      const b = z
        .object({
          studentId: z.string().uuid(),
          copyParents: z.boolean().optional(),
          copyStudent: z.boolean().optional(),
          note: z.string().trim().max(1000).nullable().optional(),
        })
        .strict()
        .parse(request.body);

      const student = await resolveStudentId(request, b.studentId, "edit");

      const row: Record<string, unknown> = {
        student_id: student,
        updated_by: request.auth.userId,
      };
      if (b.copyParents !== undefined) row.copy_parents = b.copyParents;
      if (b.copyStudent !== undefined) row.copy_student = b.copyStudent;
      if (b.note !== undefined) row.note = b.note;

      const { data, error } = await request.db
        .from("student_alert_prefs")
        .upsert(row, { onConflict: "student_id" })
        .select("*")
        .single();
      if (error) throw fromPostgrest(error);
      return toAlertPref(data as Record<string, unknown>);
    }
  );

  /**
   * What this student's parents receive (lib/familyVisibility.ts): one switch per kind of information Meridies
   * sends a family on its own. Readable like the alert prefs (so the arrangement is not a secret), written only by
   * the student's counselor. Every switch is on until the counselor turns it off; before the migration the GET
   * answers `available: false` with everything on, and the PUT answers 503 `family_visibility_unavailable`.
   */
  app.get(
    "/family-visibility",
    { preHandler: [app.authenticate, limit("family-visibility:read", 240, 60)] },
    async (request) => {
      const { studentId } = studentQuery.parse(request.query);
      const student = await resolveStudentId(request, studentId, "view");
      return toFamilyVisibility(student, await loadFamilyVisibility(request.db, student));
    }
  );

  app.put(
    "/family-visibility",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("family-visibility:put", 120, 60)] },
    async (request) => {
      const b = z
        .object({
          studentId: z.string().uuid(),
          categories: z
            .object({ tasks: z.boolean().optional(), colleges: z.boolean().optional(), essays: z.boolean().optional() })
            .strict()
            .refine((c) => Object.keys(c).length > 0, "Name at least one kind of information"),
        })
        .strict()
        .parse(request.body);
      const student = await resolveStudentId(request, b.studentId, "edit");

      // One column per kind, so two switches saved at once can't undo each other.
      const row: Record<string, unknown> = { student_id: student, updated_by: request.auth.userId };
      for (const c of FAMILY_CATEGORIES) {
        const v = b.categories[c];
        if (v !== undefined) row[FAMILY_COLUMNS[c]] = v;
      }
      const { error } = await request.db.from("student_alert_prefs").upsert(row, { onConflict: "student_id" });
      if (error) {
        if (isResultsNotApplied(error)) {
          throw new HttpError(503, FAMILY_VISIBILITY_UNAVAILABLE_MESSAGE, FAMILY_VISIBILITY_UNAVAILABLE);
        }
        throw fromPostgrest(error);
      }
      return toFamilyVisibility(student, await loadFamilyVisibility(request.db, student));
    }
  );

  // ---- Red flags -----------------------------------------------------------

  /**
   * A student's own flags, for `/dashboard/student/flags`. Reads the
   * `student_red_flags` view (security_invoker, so red_flags RLS applies),
   * which leaves out escalation timing and the issuer id. Resolved flags stay
   * for 90 days so a student can see the thing they fixed was noticed.
   */
  app.get(
    "/red-flags/mine",
    { preHandler: [app.authenticate, requireRole("student"), limit("redflags:mine", 240, 60)] },
    async (request) => {
      const student = await resolveStudentId(request, undefined, "view");
      const since = new Date(Date.now() - 90 * 86_400_000).toISOString();

      const { data, error } = await request.db
        .from("student_red_flags")
        .select("*")
        .eq("student_id", student)
        .or(`status.neq.resolved,resolved_at.gte.${since}`)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw fromPostgrest(error);
      const rows = (data ?? []) as Record<string, unknown>[];

      const ids = (key: string) =>
        [...new Set(rows.map((r) => r[key]).filter((v): v is string => typeof v === "string"))];
      const deadlineIds = ids("deadline_id");
      const deliverableIds = ids("deliverable_id");

      const [deadlines, deliverables] = await Promise.all([
        deadlineIds.length
          ? request.db.from("deadlines").select("id, title").in("id", deadlineIds)
          : Promise.resolve({ data: [], error: null }),
        deliverableIds.length
          ? request.db.from("deliverables").select("id, title").in("id", deliverableIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (deadlines.error) throw fromPostgrest(deadlines.error);
      if (deliverables.error) throw fromPostgrest(deliverables.error);

      const titles = (list: { id: unknown; title: unknown }[] | null) =>
        new Map((list ?? []).map((r) => [String(r.id), String(r.title)]));
      const deadlineTitle = titles(deadlines.data);
      const deliverableTitle = titles(deliverables.data);

      return rows.map((r) =>
        toStudentRedFlag(r, {
          deadlineTitle: typeof r.deadline_id === "string" ? deadlineTitle.get(r.deadline_id) ?? null : null,
          deliverableTitle:
            typeof r.deliverable_id === "string" ? deliverableTitle.get(r.deliverable_id) ?? null : null,
        })
      );
    }
  );

  app.get("/red-flags", { preHandler: [app.authenticate, limit("red-flags:list", 240, 60)] }, async (request) => {
    const { studentId } = studentQuery.parse(request.query);

    let builder = request.db.from("red_flags").select("*");
    if (studentId || request.profile.role === "student") {
      const student = await resolveStudentId(request, studentId, "view");
      builder = builder.eq("student_id", student);
    }

    const { data, error } = await builder
      .in("status", ["open", "acknowledged", "escalated"])
      .order("created_at", { ascending: false })
      .limit(500);

    if (error) throw fromPostgrest(error);
    return data ?? [];
  });

  app.post(
    "/red-flags",
    {
      preHandler: [app.authenticate, requireRole("counselor"), limit("redflags:create", 60, 3600)],
    },
    async (request, reply) => {
      const b = z
        .object({
          studentId: z.string().uuid(),
          deliverableId: z.string().uuid().nullable().optional(),
          deadlineId: z.string().uuid().nullable().optional(),
          severity: z.enum(["critical", "high", "medium"]).optional(),
          title: z.string().trim().min(1).max(300),
          message: z.string().trim().min(1).max(4000),
          actionItems: z.array(z.string().trim().max(300)).max(10).optional(),
        })
        .strict()
        .parse(request.body);

      await resolveStudentId(request, b.studentId, "edit");
      const settings = await loadSettings(request, request.auth.userId, b.studentId);

      // Snapshot the word count now, so escalation can ask "did anything move?"
      let baselineWords: number | null = null;
      if (b.deliverableId) {
        const { data } = await request.db
          .from("deliverables")
          .select("current_words, visible_to_student")
          .eq("id", b.deliverableId)
          .maybeSingle();
        // The student is notified of a flag at once; a counselor-only task
        // isn't theirs to hear about.
        if (data && data.visible_to_student === false) {
          throw conflict("Share this task with the student before flagging it");
        }
        baselineWords = data ? Number(data.current_words ?? 0) : null;
      }

      const escalateAt = new Date(
        Date.now() + settings.escalate_after_hours * 3_600_000
      ).toISOString();

      const { data, error } = await request.db
        .from("red_flags")
        .insert({
          student_id: b.studentId,
          deliverable_id: b.deliverableId ?? null,
          deadline_id: b.deadlineId ?? null,
          severity: b.severity ?? "critical",
          title: b.title,
          message: b.message,
          action_items: b.actionItems ?? [],
          trigger: "manual",
          issued_by: "counselor",
          issued_by_id: request.auth.userId,
          baseline_words: baselineWords,
          escalate_at: escalateAt,
        })
        .select("*")
        .single();

      if (error) throw fromPostgrest(error);

      // The student sees it immediately — that's the whole point of a red flag.
      await request.db.from("notifications").insert({
        recipient_id: b.studentId,
        student_id: b.studentId,
        kind: "red-flag",
        urgency: "critical",
        title: b.title,
        body: b.message,
        action_items: b.actionItems ?? [],
        created_by: request.auth.userId,
        href: `/dashboard/student/flags?flag=${String((data as { id: unknown }).id)}`,
      });

      return reply.code(201).send(data);
    }
  );

  /**
   * Counselors acknowledge, resolve or cancel a flag, and each one stops it escalating to the parents: the sweep
   * escalates only `open` flags, and "acknowledged" is the counselor's "seen it, don't escalate" (AxIS's
   * update_red_flag says so). A student can't change a flag at all: their "acknowledged" used to switch off the
   * parent alert their counselor set up, and the app has no student button for it (bug sweep 2026-11-28, A8).
   * Refused before the flag is read, so the answer says nothing about it.
   */
  app.patch(
    "/red-flags/:id",
    { preHandler: [app.authenticate, limit("redflags:update", 120, 60)] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const b = z
        .object({ status: z.enum(["acknowledged", "resolved", "cancelled"]) })
        .strict()
        .parse(request.body);

      if (request.profile.role === "student") {
        throw forbidden("Only your consultant can change a red flag");
      }

      const { data: existing } = await request.db
        .from("red_flags")
        .select("student_id")
        .eq("id", id)
        .maybeSingle();
      if (!existing) throw notFound();

      await resolveStudentId(request, existing.student_id as string, "edit");

      const update: Record<string, unknown> = { status: b.status };
      if (b.status === "acknowledged") update.acknowledged_at = new Date().toISOString();
      if (b.status === "resolved") update.resolved_at = new Date().toISOString();

      const { data, error } = await request.db
        .from("red_flags")
        .update(update)
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (error) throw fromPostgrest(error);
      if (!data) throw notFound();
      return data;
    }
  );

  // ---- Parent alerts -------------------------------------------------------

  app.get(
    "/parent-alerts",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("parent-alerts:list", 240, 60)] },
    async (request) => {
      const { studentId } = studentQuery.parse(request.query);
      let builder = request.db.from("parent_alerts").select("*");
      if (studentId) {
        await resolveStudentId(request, studentId, "view");
        builder = builder.eq("student_id", studentId);
      }
      const { data, error } = await builder
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw fromPostgrest(error);
      return data ?? [];
    }
  );

  /**
   * Send a parent alert. Always goes through the throttle — including the
   * manual "send now" button, unless the counselor explicitly overrides quiet
   * hours. The minimum gap between alerts is never overridable. An alert that
   * clears the gates is delivered in-request (email via Resend, SMS via
   * Twilio) and the response's `status` / `delivery` report the real outcome.
   */
  app.post(
    "/parent-alerts",
    {
      preHandler: [
        app.authenticate,
        requireRole("counselor"),
        limit("parent-alerts:create", 30, 3600),
      ],
    },
    async (request, reply) => {
      const b = z
        .object({
          studentId: z.string().uuid(),
          guardianId: z.string().uuid().optional(),
          redFlagId: z.string().uuid().optional(),
          trigger: z
            .enum(["no-progress", "low-quality", "likely-ai", "missed-deadline", "manual", "escalation"])
            .optional(),
          urgency: z.enum(["critical", "high", "normal"]).optional(),
          subject: z.string().trim().min(1).max(300),
          body: z.string().trim().min(1).max(8000),
          actionItems: z.array(z.string().trim().max(300)).max(10).optional(),
          channel: z.enum(["email", "sms", "both"]).optional(),
          sendNow: z.boolean().optional(),
          overrideQuietHours: z.boolean().optional(),
        })
        .strict()
        .parse(request.body);

      await resolveStudentId(request, b.studentId, "edit");

      await enforceQuota(
        request.auth.userId,
        "parent_alerts",
        "day",
        50,
        "You've queued a lot of parent alerts today."
      );

      const settings = await loadSettings(request, request.auth.userId, b.studentId);
      const blocked = await alertBlockedReason(request, b.studentId, settings, {
        ignoreQuietHours: b.overrideQuietHours === true,
      });

      // Recipients come from `student_alert_prefs` AND the guardian's own
      // opt-out. A guardian who opted out never receives anything, manual or
      // not; a counselor who switched the parents off is not overruled by a
      // guardian still marked enabled.
      const recipients = await resolveAlertRecipients(request, b.studentId, b.guardianId ?? null);
      if (recipients.blockedReason) throw badRequest(recipients.blockedReason);

      const throttled = Boolean(blocked) && !/quiet hours/i.test(blocked ?? "");
      const status = throttled
        ? "suppressed"
        : blocked
          ? "scheduled"
          : b.sendNow
            ? "queued"
            : "queued";

      const { data, error } = await request.db
        .from("parent_alerts")
        .insert({
          student_id: b.studentId,
          guardian_id: recipients.guardianId,
          copy_student: recipients.copyStudent,
          red_flag_id: b.redFlagId ?? null,
          counselor_id: request.auth.userId,
          trigger: b.trigger ?? "manual",
          urgency: b.urgency ?? "high",
          subject: b.subject,
          body: b.body,
          action_items: b.actionItems ?? [],
          channel: b.channel ?? "email",
          status,
          suppressed_reason: throttled ? blocked : null,
          scheduled_for: blocked && !throttled ? nextSendWindow(settings) : null,
        })
        .select("*")
        .single();

      if (error) throw fromPostgrest(error);

      // Cleared every gate: deliver it now, and answer with what actually
      // happened rather than the optimistic `queued` the row was written as.
      // Held or suppressed alerts are not delivered here.
      if (status !== "queued") {
        return reply.code(201).send({ ...data, blockedReason: blocked, delivery: null });
      }
      const delivery = await deliverParentAlert(request, data as ParentAlertRow, request.log, {
        id: request.auth.userId,
        name: request.profile.full_name ?? null,
        email: request.profile.email ?? null,
      });
      return reply.code(201).send({
        ...data,
        status: delivery.status,
        blockedReason: blocked,
        delivery,
      });
    }
  );

  /**
   * Escalation sweep. Turns red flags whose timer expired — and whose
   * deliverable hasn't moved — into queued parent alerts. It only ever touches
   * the caller's own roster (RLS-bound client). The same core also runs on a
   * schedule for every counselor: see `lib/sweepSchedule.ts`.
   */
  app.post(
    "/sweep",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("accountability:sweep", 12, 3600)] },
    async (request) => {
      const startedAt = Date.now();
      const result = await runEscalationSweep(request, request.auth.userId, { log: request.log });
      await recordSweepAudit(request.log, {
        actorId: request.auth.userId,
        trigger: "manual",
        counselors: 1,
        escalated: result.escalated,
        skipped: result.skipped.length,
        failedCounselors: 0,
        durationMs: Date.now() - startedAt,
      });
      return result;
    }
  );
}
