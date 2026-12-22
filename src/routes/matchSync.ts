/**
 * Meridies Match lead sync. Match (its own product and database) pushes a
 * consultant's active Connects here; each becomes a card in their Contact
 * Pipeline. See migration 20261221000001_match_lead_sync.sql.
 *
 *   POST /match/link-code   counselor, signed in: a one-time code to type into Match
 *   POST /match/link        Match (bearer MATCH_SYNC_SECRET): redeem the code
 *   POST /match/unlink      Match: forget the link
 *   POST /match/leads       Match: create or refresh one lead
 *   POST /match/leads/remove  Match: a Connect ended or a card was deleted
 *
 * Match decides what a counselor may see; this side only stores what it is sent.
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../env.js";
import { fromPostgrest, unauthorized, unavailable } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { serviceClient } from "../lib/supabase.js";
import { crmError } from "../lib/crm.js";

// No 0/O/1/I/L: the code is read off a screen and typed.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newLinkCode(): string {
  let c = "";
  for (let i = 0; i < 8; i++) c += ALPHABET[randomInt(ALPHABET.length)];
  return c;
}

/** Forgiving about case, spaces and dashes, since people type it. */
export function hashLinkCode(code: string): string {
  return createHash("sha256").update(code.toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");
}

function secretMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

async function requireMatchSecret(request: FastifyRequest): Promise<void> {
  const expected = env.MATCH_SYNC_SECRET;
  if (!expected) throw unavailable("Meridies Match sync is not configured");
  const [scheme, value] = (request.headers.authorization ?? "").split(" ");
  const presented = scheme?.toLowerCase() === "bearer" ? (value ?? "").trim() : "";
  if (!presented || !secretMatches(presented, expected)) throw unauthorized();
}

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);

const leadBody = z
  .object({
    matchConsultantId: uuid,
    matchStudentId: uuid,
    name: text(200).min(1),
    gradYear: z.number().int().min(2000).max(2100).nullable(),
    parentEmail: z.union([z.literal(""), z.string().trim().toLowerCase().email().max(320)]),
    nextStep: text(300),
    gpaUnweighted: text(10),
    gpaWeighted: text(10),
  })
  .strict();

const removeBody = z
  .object({
    matchStudentId: uuid,
    matchConsultantId: uuid.nullable(),
    reason: z.enum(["connection_ended", "card_deleted"]),
  })
  .strict();

export default async function matchSyncRoutes(app: FastifyInstance) {
  app.post(
    "/link-code",
    {
      preHandler: [app.authenticate, requireRole("counselor")],
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
    },
    async (request) => {
      const svc = serviceClient();
      if (!svc) throw unavailable("Linking needs the service role key");
      const code = newLinkCode();
      const { error } = await svc.rpc("match_link_start", { p_profile: request.auth.userId, p_code_hash: hashLinkCode(code) });
      if (error) throw crmError(error);
      return { code, expiresInMinutes: 15 };
    }
  );

  const machine = { preHandler: [requireMatchSecret] };

  app.post("/link", { ...machine, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => {
    const b = z.object({ code: text(32).min(6), matchConsultantId: uuid }).strict().parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Linking needs the service role key");
    const { error } = await svc.rpc("match_link_redeem", { p_code_hash: hashLinkCode(b.code), p_match_consultant: b.matchConsultantId });
    if (error) throw crmError(error);
    return { linked: true };
  });

  app.post("/unlink", machine, async (request) => {
    const b = z.object({ matchConsultantId: uuid }).strict().parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Unlinking needs the service role key");
    const { error } = await svc.rpc("match_unlink", { p_match_consultant: b.matchConsultantId });
    if (error) throw fromPostgrest(error);
    return { linked: false };
  });

  app.post("/leads", machine, async (request) => {
    const b = leadBody.parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Lead sync needs the service role key");
    const { data, error } = await svc.rpc("match_upsert_lead", {
      p_match_consultant: b.matchConsultantId,
      p_match_student: b.matchStudentId,
      p_name: b.name,
      p_grad_year: b.gradYear,
      p_parent_email: b.parentEmail,
      p_next_step: b.nextStep,
      p_gpa_unweighted: b.gpaUnweighted,
      p_gpa_weighted: b.gpaWeighted,
    });
    if (error) throw crmError(error);
    return { contactId: (data as string | null) ?? null };
  });

  app.post("/leads/remove", machine, async (request) => {
    const b = removeBody.parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Lead sync needs the service role key");
    const { data, error } = await svc.rpc("match_remove_lead", {
      p_match_student: b.matchStudentId,
      p_match_consultant: b.matchConsultantId,
      p_reason: b.reason,
    });
    if (error) throw crmError(error);
    return { removed: data as number };
  });
}
