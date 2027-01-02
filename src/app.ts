import { AlertTracker, alertText, kindOf } from "./lib/opsAlerts.js";
import { escapeHtml, sendEmail } from "./lib/email.js";
import compress from "@fastify/compress";
import { COMPRESS_OPTIONS } from "./lib/compression.js";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyError } from "fastify";
import { ZodError } from "zod";
import { corsOrigins, env, hasAnthropic, hasServiceRole, hasTwilio, trustProxy } from "./env.js";
import { proxyMismatch, trustProxyOption } from "./lib/proxyTrust.js";
import { HttpError } from "./lib/errors.js";
import { serializeErr, serializeReq } from "./lib/requestLog.js";
import { bodyTooComplex, cappedValidationDetails } from "./lib/requestGuards.js";
import rateLimitPlugin from "./plugins/rateLimit.js";
import supabaseAuth from "./plugins/supabaseAuth.js";
import { startExtractionRecovery } from "./lib/documentExtraction.js";
import { startSweepInterval } from "./lib/sweepSchedule.js";
import accountabilityRoutes from "./routes/accountability.js";
import aidRoutes from "./routes/aid.js";
import aiRoutes from "./routes/ai.js";
import meetingSummaryRoutes from "./routes/meetingSummary.js";
import accessReviewRoutes from "./routes/accessReview.js";
import kpiUnsubscribeRoutes from "./routes/kpiUnsubscribe.js";
import authRoutes from "./routes/auth.js";
import blastRoutes from "./routes/blasts.js";
import guardianRoutes from "./routes/guardians.js";
import myGuardianRoutes from "./routes/myGuardians.js";
import parentRoutes from "./routes/parent.js";
import parentInviteRoutes from "./routes/parentInvites.js";
import chatRoutes from "./routes/chat.js";
import axisRoutes from "./routes/axis.js";
import axisEvalRoutes from "./routes/axisEval.js";
import { evalClockOn } from "./lib/axis/clock.js";
import collegeRoutes from "./routes/colleges.js";
import deadlineRoutes from "./routes/deadlines.js";
import fileRoutes from "./routes/files.js";
import firmRoutes from "./routes/firms.js";
import brandingRoutes from "./routes/branding.js";
import healthRoutes from "./routes/health.js";
import intakeRoutes from "./routes/intake.js";
import accountRoutes from "./routes/account.js";
import collegeIntelRoutes from "./routes/collegeIntel.js";
import majorAliasRoutes from "./routes/majorAliases.js";
import webhookRoutes from "./routes/webhooks.js";
import stripeWebhookRoutes from "./routes/stripeWebhook.js";
import payRoutes from "./routes/pay.js";
import agreementRoutes from "./routes/agreements.js";
import resourceRoutes from "./routes/resources.js";
import searchRoutes from "./routes/search.js";
import settingsRoutes from "./routes/settings.js";
import internalRoutes from "./routes/internal.js";
import matchSyncRoutes from "./routes/matchSync.js";
import integrationRoutes from "./routes/integrations.js";
import inviteRoutes from "./routes/invites.js";
import meetingRoutes from "./routes/meetings.js";
import notificationRoutes from "./routes/notifications.js";
import opportunityRoutes from "./routes/opportunities.js";
import preferenceRoutes from "./routes/preferences.js";
import recordRoutes from "./routes/records.js";
import reportRoutes from "./routes/reports.js";
import importRoutes from "./routes/imports.js";
import rosterRoutes from "./routes/roster.js";
import studentRoutes from "./routes/students.js";
import aiContextRoutes from "./routes/aiContext.js";
import studentAvatarRoutes from "./routes/studentAvatar.js";
import counselorAvatarRoutes from "./routes/counselorAvatar.js";
import researchRoutes from "./routes/research.js";
import taskRoutes from "./routes/tasks.js";
// v10 sync imports: foundations
// v10 sync imports: overview
import workItemRoutes from "./routes/workItems.js";
import pinRoutes from "./routes/pins.js";
import kpiRoutes from "./routes/kpi.js";
import outcomeRoutes, { alumniRoutes } from "./routes/outcomes.js";
import referralRoutes from "./routes/referrals.js";
import overviewSummaryRoutes from "./routes/overviewSummaries.js";
// v10 sync imports: student-application
import applicationRoutes from "./routes/application.js";
import applicationAiRoutes from "./routes/applicationAi.js";
// v10 sync imports: student-aid-comms
import studentPageRoutes from "./routes/studentPage.js";
import studentAidRoutes from "./routes/studentAid.js";
import communicationRoutes from "./routes/communication.js";
import messagingRoutes from "./routes/messaging.js";
// v10 sync imports: colleges-events
import collegeV10Routes from "./routes/collegesV10.js";
import collegeAccessibilityRoutes from "./routes/collegeAccessibility.js";
import learningSupportRoutes from "./routes/learningSupport.js";
import { collegeListV2Routes, studentListFormRoutes } from "./routes/listForm.js";
import collegeAiRoutes from "./routes/collegeAi.js";
import eventRoutes from "./routes/events.js";
// v10 sync imports: management-pipeline
import emailTemplateRoutes from "./routes/emailTemplates.js";
import managementRoutes from "./routes/management.js";
import taskSetRoutes from "./routes/taskSets.js";
import pipelineRoutes from "./routes/pipeline.js";
import pipelineActivityRoutes from "./routes/pipelineActivity.js";
import pipelineSequenceRoutes from "./routes/pipelineSequences.js";
import pipelineUnsubscribeRoutes from "./routes/pipelineUnsubscribe.js";
import pipelineStripeRoutes from "./routes/pipelineStripe.js";
import invoiceSettingsRoutes from "./routes/invoiceSettings.js";
import contractRoutes from "./routes/contracts.js";
import contractDraftRoutes from "./routes/contractDrafts.js";
import invoiceDraftRoutes from "./routes/invoiceDrafts.js";
// v10 sync imports: calendar-files-axis
import calendarRoutes from "./routes/calendar.js";
import calendarIcalRoutes from "./routes/calendarIcal.js";
// SV Demo v2: the student view
import meRoutes from "./routes/me.js";
import myEventRoutes from "./routes/myEvents.js";
import profileUpdateRoutes from "./routes/profileUpdates.js";
import resumeRoutes from "./routes/resume.js";
import familyConsentRoutes from "./routes/familyConsent.js";
import platformTermsRoutes from "./routes/platformTerms.js";
import storyRoutes from "./routes/stories.js";
import agentRoutes from "./routes/agents.js";
import { setCeilingSender } from "./lib/aiBudget.js";
import { sendCeilingEmail } from "./lib/ceilingEmail.js";
import studentOwnRoutes from "./routes/studentOwn.js";
import highSchoolProfileRoutes from "./routes/highSchoolProfile.js";
import intakeFillRoutes from "./routes/intakeFill.js";
import schoolScholarshipRoutes from "./routes/schoolScholarships.js";
import bookingRoutes from "./routes/booking.js";
import pushRoutes from "./routes/push.js";
import studentBookingRoutes from "./routes/studentBooking.js";
import contractHubRoutes from "./routes/contractHub.js";
import forumRoutes from "./routes/forums.js";
import matchLinkRoutes from "./routes/matchLinks.js";
import publicBookingRoutes from "./routes/publicBooking.js";

export function buildApp() {
  const app = Fastify({
    logger: {
      // Query values and the account review token are dropped, and errors keep
      // only a redacted message, stack and codes (lib/requestLog.ts).
      serializers: {
        err: serializeErr,
        req: serializeReq,
      },
    },
    // Railway sits behind one proxy, which appends the address it saw to
    // X-Forwarded-For. Trusting exactly that many hops (lib/proxyTrust.ts)
    // gives the per-IP limiter and the request log the edge's view; trusting
    // every hop (`true`) took the leftmost entry, which the client writes, so a
    // fresh header each request got a fresh rate-limit bucket. The count goes
    // in as a function: Fastify 5.12 reads a bare number as "trust nothing".
    trustProxy: trustProxyOption(trustProxy.hops),
    bodyLimit: 1_048_576,
    // A client whose base URL ends in "/" sends "//auth/me". Fastify treats
    // that as a distinct, unrouted path and 404s, which reads like the endpoint
    // is missing rather than like a config typo. Collapse them instead.
    ignoreDuplicateSlashes: true,
    ignoreTrailingSlash: true,
  });

  // The hop count is a deployment fact the process can't verify; say what was decided, and
  // complain once if requests show more proxies than are trusted.
  if (trustProxy.source === "default") {
    app.log.error("TRUST_PROXY_HOPS is unset outside Railway: trusting no proxy. Behind a proxy every caller shares its address; set TRUST_PROXY_HOPS to the number of proxies.");
  } else {
    app.log.info({ trustProxyHops: trustProxy.hops, source: trustProxy.source }, "proxy hops trusted for the client address");
  }
  // Nothing here may be kept by a browser or a proxy: every answer is one person's, as of now. A route that wants
  // otherwise (the subscribed calendar feed) sets its own Cache-Control over this one. Said by the API so that the
  // app's browser calls don't have to ask for it: a fetch with `cache: "no-store"` makes Chrome skip its preflight
  // cache too, and every call then pays an OPTIONS round trip first, whatever maxAge below says.
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });

  let proxyWarned = false;
  app.addHook("onRequest", async (request) => {
    if (proxyWarned) return;
    const why = proxyMismatch(request.headers, trustProxy.hops);
    if (why) {
      proxyWarned = true;
      request.log.error(why);
    }
  });

  // Before any schema runs: zod 3 validates every element of an array however
  // small its `.max()`, so a body with a huge array or a huge number of keys is
  // refused here (lib/requestGuards.ts). Added before the routes so it covers all of them.
  app.addHook("preValidation", async (request) => {
    if (bodyTooComplex(request.body)) {
      throw new HttpError(413, "That request has too many items. Send it in smaller parts.", "body_too_complex");
    }
  });

  // Paged lists (GET /colleges/search) carry their total and next cursor in headers.
  // maxAge: the browser keeps a preflight answer for two hours (the most Chrome allows; Safari keeps it for less),
  // so the app's direct calls don't pay an OPTIONS round trip each time (browsers otherwise keep it for about
  // 5 seconds). It is kept per URL, and only for a fetch in the default cache mode (see Cache-Control above).
  // What it answers is the same for every signed-in person: the allowed origin, methods and headers.
  app.register(cors, {
    origin: corsOrigins,
    credentials: true,
    exposedHeaders: ["X-Total-Count", "X-Next-Cursor"],
    maxAge: 7200,
  });
  // JSON answers over 1 KB go out compressed; event streams never (lib/compression.ts).
  app.register(compress, COMPRESS_OPTIONS);
  app.register(rateLimitPlugin);
  // Interactive API reference at /docs (spec at /docs/json). Registered before
  // the routes so every route lands in the spec. Most routes validate with zod
  // inside the handler rather than a Fastify schema, so the spec lists paths
  // and methods without request bodies. Never in production: the spec is the
  // whole route map, cron and token paths included. NODE_ENV is read raw, like
  // the test doubles in index.ts (env.NODE_ENV defaults to development when unset).
  if (process.env.NODE_ENV !== "production") {
    app.register(swagger, {
      openapi: {
        info: { title: "Meridies API", version: "0.1.0" },
        components: {
          securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
        },
        security: [{ bearerAuth: [] }],
      },
    });
    app.register(swaggerUi, { routePrefix: "/docs" });
  }
  app.register(supabaseAuth);

  app.register(healthRoutes);
  app.register(authRoutes, { prefix: "/auth" });
  // Absolute paths (/access-review/:token): no prefix.
  app.register(accessReviewRoutes);
  app.register(kpiUnsubscribeRoutes);
  app.register(inviteRoutes, { prefix: "/invites" });
  app.register(studentRoutes, { prefix: "/students" });
  app.register(aiContextRoutes, { prefix: "/students" });
  app.register(studentAvatarRoutes, { prefix: "/students" });
  app.register(learningSupportRoutes, { prefix: "/students" });
  app.register(studentListFormRoutes, { prefix: "/students" });
  app.register(counselorAvatarRoutes, { prefix: "/profile/avatar" });
  // Absolute paths (/students/:id/research/:feature, /recommendations/:id/...): no prefix.
  app.register(researchRoutes);
  app.register(deadlineRoutes, { prefix: "/deadlines" });
  app.register(recordRoutes);
  // Catalog reads (/colleges, /high-schools) sit at the root like recordRoutes.
  app.register(collegeRoutes);
  app.register(intakeRoutes, { prefix: "/intake" });
  app.register(aidRoutes, { prefix: "/aid" });
  app.register(accountabilityRoutes, { prefix: "/accountability" });
  app.register(taskRoutes, { prefix: "/tasks" });
  app.register(fileRoutes, { prefix: "/files" });
  app.register(blastRoutes, { prefix: "/blasts" });
  app.register(guardianRoutes, { prefix: "/guardians" });
  app.register(firmRoutes, { prefix: "/firms" });
  app.register(brandingRoutes, { prefix: "/branding" });
  app.register(opportunityRoutes, { prefix: "/opportunities" });
  app.register(preferenceRoutes, { prefix: "/preference-cards" });
  app.register(meetingRoutes, { prefix: "/meetings" });
  app.register(notificationRoutes, { prefix: "/notifications" });
  app.register(integrationRoutes, { prefix: "/integrations" });
  app.register(reportRoutes, { prefix: "/reports" });
  app.register(rosterRoutes, { prefix: "/roster" });
  app.register(importRoutes, { prefix: "/imports" });
  app.register(aiRoutes, { prefix: "/ai" });
  app.register(chatRoutes, { prefix: "/chat" });
  app.register(axisRoutes, { prefix: "/axis" });
  // The evals' clock control: only in eval clock mode, which never boots outside a local stack (src/index.ts).
  if (evalClockOn()) app.register(axisEvalRoutes, { prefix: "/axis/eval" });
  // v10 sync routes: foundations
  // v10 sync routes: overview
  app.register(workItemRoutes, { prefix: "/work-items" });
  app.register(pinRoutes, { prefix: "/pins" });
  app.register(kpiRoutes, { prefix: "/kpi" });
  app.register(outcomeRoutes, { prefix: "/outcomes" });
  app.register(alumniRoutes, { prefix: "/alumni" });
  app.register(referralRoutes, { prefix: "/referrals" });
  app.register(overviewSummaryRoutes, { prefix: "/overview" });
  // v10 sync routes: student-application
  app.register(applicationRoutes, { prefix: "/application" });
  app.register(applicationAiRoutes, { prefix: "/application" });
  // v10 sync routes: student-aid-comms
  app.register(studentPageRoutes, { prefix: "/student-page" });
  app.register(studentAidRoutes, { prefix: "/student-aid" });
  app.register(communicationRoutes, { prefix: "/communication" });
  app.register(messagingRoutes, { prefix: "/messaging" });
  // v10 sync routes: colleges-events
  app.register(collegeV10Routes, { prefix: "/colleges" });
  app.register(collegeListV2Routes, { prefix: "/colleges" });
  app.register(collegeAccessibilityRoutes, { prefix: "/colleges" });
  app.register(collegeIntelRoutes, { prefix: "/colleges" });
  app.register(majorAliasRoutes, { prefix: "/colleges" });
  app.register(collegeAiRoutes, { prefix: "/ai" });
  app.register(meetingSummaryRoutes, { prefix: "/ai" });
  app.register(eventRoutes, { prefix: "/events" });
  // v10 sync routes: management-pipeline
  app.register(pipelineRoutes, { prefix: "/pipeline" });
  app.register(pipelineActivityRoutes, { prefix: "/pipeline" });
  app.register(resumeRoutes, { prefix: "/resume" });
  app.register(familyConsentRoutes);
  app.register(platformTermsRoutes, { prefix: "/terms" });
  app.register(storyRoutes, { prefix: "/stories" });
  app.register(agentRoutes, { prefix: "/agents" });
  app.register(pipelineSequenceRoutes, { prefix: "/pipeline" });
  app.register(pipelineUnsubscribeRoutes);
  app.register(pipelineStripeRoutes, { prefix: "/pipeline" });
  app.register(invoiceSettingsRoutes, { prefix: "/pipeline" });
  app.register(contractRoutes, { prefix: "/pipeline" });
  app.register(contractDraftRoutes, { prefix: "/pipeline" });
  app.register(invoiceDraftRoutes, { prefix: "/pipeline" });
  // Absolute paths (/pay/:token): the public pay link page.
  app.register(payRoutes);
  app.register(agreementRoutes);
  app.register(managementRoutes, { prefix: "/management" });
  app.register(emailTemplateRoutes, { prefix: "/email-templates" });
  app.register(taskSetRoutes, { prefix: "/task-sets" });
  // v10 sync routes: calendar-files-axis
  app.register(calendarRoutes, { prefix: "/calendar" });
  // Absolute paths (/calendar/ical, /calendar/ical/:token.ics): no prefix.
  app.register(calendarIcalRoutes);
  // SV Demo v2 routes: the student view. profileUpdateRoutes sits at the root
  // because it also serves the counselor's /students/:id/profile-updates.
  app.register(meRoutes, { prefix: "/me" });
  app.register(myEventRoutes, { prefix: "/me/events" });
  app.register(myGuardianRoutes, { prefix: "/me/guardians" });
  // Parent accounts (20261123000002): the read-only Parent view and its invitations.
  app.register(parentRoutes, { prefix: "/parent" });
  app.register(parentInviteRoutes, { prefix: "/parent-invites" });
  app.register(profileUpdateRoutes);
  // Machine-to-machine (CRON_SECRET), not the app. See lib/sweepSchedule.ts.
  app.register(resourceRoutes, { prefix: "/resources" });
  app.register(searchRoutes, { prefix: "/search" });
  app.register(settingsRoutes, { prefix: "/settings" });
  app.register(accountRoutes, { prefix: "/account" });
  app.register(webhookRoutes, { prefix: "/webhooks" });
  app.register(stripeWebhookRoutes, { prefix: "/webhooks" });
  app.register(internalRoutes, { prefix: "/internal" });
  app.register(matchSyncRoutes, { prefix: "/match" });
  // A student messaging their counselor, and their own calendar events (QA round 10).
  app.register(studentOwnRoutes, { prefix: "/me" });
  // QA round 10: a high school's published profile, found on request.
  app.register(highSchoolProfileRoutes, { prefix: "/high-school-profile" });
  // AI help for the questionnaire's tables (POST /me/intake/fill).
  app.register(intakeFillRoutes);
  app.register(schoolScholarshipRoutes);
  // Student self-booking: the counselor's hours and types, the student's slots.
  app.register(bookingRoutes, { prefix: "/booking" });
  app.register(pushRoutes, { prefix: "/push" });
  app.register(studentBookingRoutes, { prefix: "/me/booking" });
  // Absolute paths (/public/book/:slug...): a counselor's public booking link, no sign-in.
  app.register(publicBookingRoutes);
  app.register(contractHubRoutes);
  app.register(forumRoutes);
  app.register(matchLinkRoutes);
  setCeilingSender(sendCeilingEmail);
  startSweepInterval(app);
  startExtractionRecovery(app);

  app.addHook("onReady", async () => {
    if (!hasServiceRole) {
      app.log.warn(
        "SUPABASE_SERVICE_ROLE_KEY is not set: rate limits and AI quotas are " +
          "per-process only and reset on every deploy."
      );
    }
    if (!hasAnthropic) {
      app.log.warn("ANTHROPIC_API_KEY is not set: /ai/* will return 503.");
    }
    if (!hasTwilio) {
      app.log.warn(
        "Twilio is not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and " +
          "TWILIO_FROM_NUMBER or TWILIO_MESSAGING_SERVICE_SID): SMS is recorded " +
          "as queued and not sent."
      );
    }
  });

  // Basic alerts (lib/opsAlerts.ts). Reads only the status code and whether the path is a webhook; changes nothing.
  if (env.OPS_ALERTS_ENABLED === "true") {
    const tracker = new AlertTracker();
    app.addHook("onResponse", async (request, reply) => {
      const kind = kindOf(reply.statusCode, request.url);
      if (!kind) return;
      const breach = tracker.record(kind, Date.now());
      if (!breach) return;
      const { subject, lines } = alertText(breach);
      const sent = await sendEmail({
        to: env.ALERT_EMAIL ?? env.COMPANY_CONTACT_EMAIL,
        recipient_kind: "counselor",
        logger: request.log,
        subject,
        text: lines.join("\n"),
        html: lines.map((l) => (l ? `<p style="margin:0 0 6px;">${escapeHtml(l)}</p>` : "<br>")).join(""),
        template: `ops-alert-${kind}`,
      }).catch((err: unknown) => ({ sent: false, error: err instanceof Error ? err.message : "send failed" }));
      if (!sent.sent) request.log.error({ kind, err: sent.error }, "ops alert email not sent");
    });
  }

  app.setErrorHandler((err: FastifyError | ZodError | HttpError, request, reply) => {
    if (err instanceof ZodError) {
      // The first issues only, in flatten()'s shape: a body built to fail in a
      // hundred thousand places must not come back as megabytes (lib/requestGuards.ts).
      return reply.code(400).send({ error: "Invalid request", details: cappedValidationDetails(err.issues) });
    }
    if (err instanceof HttpError) {
      if (err.statusCode >= 500) request.log.error(err);
      return reply
        .code(err.statusCode)
        .send(err.code ? { error: err.message, code: err.code } : { error: err.message });
    }
    if ((err as FastifyError).validation) {
      return reply
        .code(400)
        .send({ error: "Invalid request", details: (err as FastifyError).validation });
    }

    const statusCode = (err as FastifyError).statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error(err);
      // Never leak internals — no stack traces, no key hints. The request id is
      // the one every log line of this request carries, so a report can be matched to it.
      return reply.code(500).send({ error: "Something went wrong on our end", requestId: request.id });
    }
    return reply.code(statusCode).send({ error: err.message ?? "Request failed" });
  });

  return app;
}

export const isProduction = env.NODE_ENV === "production";
