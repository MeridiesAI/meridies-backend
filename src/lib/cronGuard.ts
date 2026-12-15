/**
 * What a Railway cron sees, and what the team is told, when something goes wrong.
 *
 * Every cron service is `curl -fsS -X POST ...`: curl exits non-zero on any answer of 400 or more, and Railway
 * emails "Deployment crashed" for every non-zero exit. When the database went unreachable on 2026-12-14 each of
 * the five crons failed every run, and the inbox got one email per cron per run (hundreds) for one incident.
 *
 * So, for the cron routes only:
 *
 *   - `cronGate` (preHandler): the CRON_SECRET check exactly as before (a wrong or missing secret is still 401,
 *     so curl still fails loudly on a misconfigured cron), then a cached 2-second database probe
 *     (lib/dbProbe.ts). When the database is down the run is skipped with 200 `{ ran: false, skipped: true,
 *     reason: "database_unavailable" }`: nothing can be sent without it, and the next run picks up whatever is
 *     due (every dispatcher claims its rows, so a skipped run loses nothing).
 *   - `cronErrorHandler` (route errorHandler): an unexpected 5xx inside a run is logged, written to the job's
 *     heartbeat as before, and answered 200 `{ ran: false, reason: "error" }`. A 4xx (bad secret, bad body)
 *     goes to the app's normal error handler unchanged.
 *   - One email instead of hundreds: the first skipped run of an outage emails ALERT_EMAIL (else
 *     COMPANY_CONTACT_EMAIL) once, and the first clean probe after it emails once more to say it is back. A
 *     failing job emails at most once an hour per route. Counts and route names only, never request contents.
 *
 * /internal/status still answers 503 while jobs are stale or failing, so a monitor watching it keeps working.
 * State is per process, like lib/opsAlerts.ts.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { env } from "../env.js";
import { databaseReachable } from "./dbProbe.js";
import { escapeHtml, sendEmail } from "./email.js";
import { unauthorized, unavailable } from "./errors.js";

const HOUR = 60 * 60 * 1000;

/** Hash both sides first so the comparison is fixed-length (timingSafeEqual throws on a length mismatch). */
function secretMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** The shared-secret check every machine route uses. */
export async function requireCronSecret(request: FastifyRequest): Promise<void> {
  const expected = env.CRON_SECRET;
  if (!expected) throw unavailable("Scheduled jobs are not configured");
  const header = request.headers.authorization ?? "";
  const [scheme, value] = header.split(" ");
  const presented = scheme?.toLowerCase() === "bearer" ? (value ?? "").trim() : "";
  if (!presented || !secretMatches(presented, expected)) throw unauthorized();
}

export type Notice =
  | { kind: "database_down"; since: string }
  | { kind: "database_back"; since: string; downMinutes: number }
  | { kind: "job_failing"; route: string; at: string };

/**
 * Decides when an email is worth sending. Pure apart from the clock it is handed, so it is unit tested.
 * One "down" per outage, one "back" when it ends, and a failing route at most once an hour.
 */
export class CronNotifier {
  private downSince: number | null = null;
  private jobLastSent = new Map<string, number>();

  databaseDown(now: number): Notice | null {
    if (this.downSince !== null) return null;
    this.downSince = now;
    return { kind: "database_down", since: new Date(now).toISOString() };
  }

  databaseUp(now: number): Notice | null {
    if (this.downSince === null) return null;
    const since = this.downSince;
    this.downSince = null;
    return { kind: "database_back", since: new Date(since).toISOString(), downMinutes: Math.max(1, Math.round((now - since) / 60_000)) };
  }

  jobFailed(route: string, now: number): Notice | null {
    const last = this.jobLastSent.get(route);
    if (last !== undefined && now - last < HOUR) return null;
    this.jobLastSent.set(route, now);
    return { kind: "job_failing", route, at: new Date(now).toISOString() };
  }
}

export function noticeText(n: Notice): { subject: string; lines: string[] } {
  switch (n.kind) {
    case "database_down":
      return {
        subject: "Meridies alert: the database is unreachable; scheduled jobs are paused",
        lines: [
          `The API could not reach the database (Supabase) as of ${n.since}.`,
          "Scheduled jobs (message dispatch, sequences, blasts, invoices, reminders) are skipping their runs until it answers again. Nothing is lost: each picks up what is due on its next run.",
          "",
          "Where to look: the Supabase dashboard (project status, Database health, Logs). /health answers 503 with database: false meanwhile.",
          "",
          "You get this email once per outage, and one more when the database is back.",
        ],
      };
    case "database_back":
      return {
        subject: "Meridies: the database is reachable again; scheduled jobs resumed",
        lines: [
          `The database is answering again. It was unreachable from ${n.since} for about ${n.downMinutes} minute${n.downMinutes === 1 ? "" : "s"}.`,
          "Scheduled jobs resumed on their next run.",
        ],
      };
    case "job_failing":
      return {
        subject: `Meridies alert: the scheduled job ${n.route} failed`,
        lines: [
          `A run of ${n.route} failed at ${n.at}. The cron was answered 200 so Railway does not email on every run.`,
          "",
          "Where to look: Railway, the meridies-backend service, Logs: filter for \"cron run failed\" around this time. GET /internal/status shows which jobs are failing.",
          "",
          "You get at most one email per job per hour.",
        ],
      };
  }
}

const notifier = new CronNotifier();

/** Fire and forget: an alert must never hold up or fail the cron's answer. */
function deliver(n: Notice, log: FastifyRequest["log"]): void {
  const { subject, lines } = noticeText(n);
  void sendEmail({
    to: env.ALERT_EMAIL ?? env.COMPANY_CONTACT_EMAIL,
    recipient_kind: "counselor",
    logger: log,
    subject,
    text: lines.join("\n"),
    html: lines.map((l) => (l ? `<p style="margin:0 0 6px;">${escapeHtml(l)}</p>` : "<br>")).join(""),
    template: `ops-alert-${n.kind.replace(/_/g, "-")}`,
  })
    .then((r) => {
      if (!r.sent) log.error({ kind: n.kind, err: r.error }, "cron alert email not sent");
    })
    .catch((err: unknown) => log.error({ kind: n.kind, err }, "cron alert email threw"));
}

/** The answer a skipped run gets. */
export const DATABASE_SKIP = { ran: false, skipped: true, reason: "database_unavailable" } as const;

/** Requests whose secret was accepted: only their failures are answered 200. */
const passedGate = new WeakSet<FastifyRequest>();

type Probe = (log: FastifyRequest["log"]) => Promise<boolean>;

/**
 * preHandler for cron routes: the secret, then the database. Returns the reply when it answered, which stops
 * the chain (Fastify's async hook rule). `probe` and `n` are injectable for tests.
 */
export function makeCronGate(probe: Probe = databaseReachable, n: CronNotifier = notifier, send = deliver) {
  return async function cronGate(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    await requireCronSecret(request);
    passedGate.add(request);
    const ok = await probe(request.log);
    const now = Date.now();
    if (!ok) {
      request.log.warn({ route: request.routeOptions.url }, "cron run skipped: database unreachable");
      const down = n.databaseDown(now);
      if (down) send(down, request.log);
      return reply.code(200).send(DATABASE_SKIP);
    }
    const back = n.databaseUp(now);
    if (back) send(back, request.log);
    return undefined;
  };
}

export const cronGate = makeCronGate();

/**
 * Route errorHandler for cron routes. A client error goes on to the app's error handler unchanged; a server
 * error is logged, alerted (at most hourly per route) and answered 200 so curl exits 0.
 */
export function makeCronErrorHandler(n: CronNotifier = notifier, send = deliver) {
  return function cronErrorHandler(err: FastifyError, request: FastifyRequest, reply: FastifyReply) {
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    // Before the secret was accepted (no CRON_SECRET, a wrong one) the app's own answer stands, so a
    // misconfigured cron still fails loudly.
    if (!passedGate.has(request) || status < 500 || err.validation || err.name === "ZodError") throw err;
    const route = request.routeOptions.url ?? "cron";
    request.log.error({ err, route }, "cron run failed");
    const notice = n.jobFailed(route, Date.now());
    if (notice) send(notice, request.log);
    return reply.code(200).send({ ran: false, reason: "error" });
  };
}

export const cronErrorHandler = makeCronErrorHandler();
