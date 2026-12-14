import type { FastifyInstance } from "fastify";
import { hasServiceRole } from "../env.js";
import { anthropicKeyWorks } from "../lib/anthropic.js";
import { missingSchema } from "../lib/schemaCheck.js";
import { anonClient, serviceClient } from "../lib/supabase.js";
import { databaseReachable, PROBE_CACHE_MS, PROBE_TIMEOUT_MS } from "../lib/dbProbe.js";

/**
 * Whether the tables and columns this build needs exist (lib/schemaCheck.ts).
 * A schema does not go backwards, so a good answer is kept for the life of
 * the process; a bad one is asked again after the same short pause as the
 * database probe, so applying the migration is noticed within seconds.
 */
let schemaOk = false;
let schemaCheckedAt = 0;
let schemaInFlight: Promise<boolean> | null = null;

async function schemaPresent(log: FastifyInstance["log"]): Promise<boolean> {
  if (schemaOk) return true;
  if (schemaInFlight) return schemaInFlight;
  if (Date.now() - schemaCheckedAt < PROBE_CACHE_MS) return false;
  schemaInFlight = missingSchema(serviceClient() ?? anonClient())
    .then((missing) => {
      schemaOk = missing !== null && missing.length === 0;
      schemaCheckedAt = Date.now();
      if (missing === null) {
        log.warn("health: schema probe inconclusive; retrying before this deployment serves traffic.");
      } else if (!schemaOk) {
        log.error({ missing }, "health: the database is missing what this build needs. Apply the migration; this deployment must not serve traffic.");
      }
      return schemaOk;
    })
    .finally(() => {
      schemaInFlight = null;
    });
  return schemaInFlight;
}

/**
 * Railway's deploy healthcheck (railway.json). Stricter than "is the process up", looser than /health: a build is
 * refused only when the schema probe CONFIRMS something it needs is missing (an unapplied migration). An unreachable
 * or hanging database is inconclusive and lets the build go live, so a database outage can't also block shipping a
 * fix (2026-12-14: the cron-alert fix could not deploy while Supabase was down because /health answered 503).
 * Answers within about 3 seconds either way. Monitors should keep watching /health.
 */
const DEPLOY_SCHEMA_WAIT_MS = 3000;
let deploySchemaConfirmed = false;

async function schemaConfirmedMissing(log: FastifyInstance["log"]): Promise<string[] | null> {
  if (deploySchemaConfirmed || schemaOk) return null;
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), DEPLOY_SCHEMA_WAIT_MS).unref());
  const missing = await Promise.race([missingSchema(serviceClient() ?? anonClient()).catch(() => null), timeout]);
  if (missing === null) {
    log.warn("deploy healthcheck: schema probe inconclusive (database unreachable?); letting the build go live");
    return null;
  }
  if (missing.length === 0) {
    deploySchemaConfirmed = true;
    return null;
  }
  log.error({ missing }, "deploy healthcheck: the database is missing what this build needs. Apply the migration.");
  return missing;
}

export default async function healthRoutes(app: FastifyInstance) {
  app.get("/health/deploy", async (_request, reply) => {
    const missing = await schemaConfirmedMissing(app.log);
    return reply.code(missing ? 503 : 200).send({ status: missing ? "schema_missing" : "ok" });
  });

  app.get("/health", async (_request, reply) => {
    const [database, schema, anthropic] = await Promise.all([
      databaseReachable(app.log),
      schemaPresent(app.log),
      // Never waits past the probe timeout: a slow Anthropic can't slow the healthcheck.
      anthropicKeyWorks(app.log, { waitMs: PROBE_TIMEOUT_MS }),
    ]);
    const healthy = database && schema;
    // Config presence and reachability only — never values, URLs or error text.
    // `anthropic` is true when Anthropic accepted the key, false only when no
    // key is set or Anthropic refused it (401/403), and null before the first
    // firm answer; a slow or failing Anthropic keeps the last answer. AxIS
    // being down doesn't make the API unhealthy, so only the database and its
    // schema set the code. Railway's healthcheck reads that code (railway.json): a
    // build whose migration has not been applied answers 503 and never goes live.
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? "ok" : "degraded",
      database,
      schema,
      anthropic,
      serviceRole: hasServiceRole,
    });
  });
}
