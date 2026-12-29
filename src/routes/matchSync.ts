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
 *   POST /match/student-links/consent   Match: the student (or their parent) said yes to, or withdrew from, a link
 *   POST /match/student-links/snapshot  Match: what it knows about a linked student, kept as a suggestion
 *
 * Match decides what a counselor may see; this side only stores what it is sent.
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../env.js";
import { HttpError, fromPostgrest, unauthorized, unavailable } from "../lib/errors.js";
import { dataMayFlow } from "../lib/matchLink.js";
import { COLUMNS as LINK_COLUMNS, matchLinkEnabled, stateOf, type Row as LinkRow } from "./matchLinks.js";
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

const consentBody = z.object({ matchStudentId: uuid, matchConsultantId: uuid, consented: z.boolean() }).strict();

// The only fields Match may send about a student. Everything else is refused (strict), so a new field is a decision.
const snapshotBody = z
  .object({
    matchStudentId: uuid,
    matchConsultantId: uuid,
    profile: z
      .object({
        gradYear: z.number().int().min(2000).max(2100).nullable(),
        gpaUnweighted: text(10),
        gpaWeighted: text(10),
        sat: z.number().int().min(400).max(1600).nullable(),
        act: z.number().int().min(1).max(36).nullable(),
        dreamSchool: text(120),
        activities: z.array(text(100)).max(3),
      })
      .strict(),
  })
  .strict();

/** The open student link Match is talking about: this consultant (by their Match id) and this Match student. */
async function openStudentLink(matchConsultantId: string, matchStudentId: string): Promise<LinkRow | null> {
  const svc = serviceClient();
  if (!svc) throw unavailable("Student links need the service role key");
  const c = await svc.from("match_links").select("profile_id").eq("match_consultant_id", matchConsultantId).maybeSingle();
  if (c.error) throw fromPostgrest(c.error);
  const counselorId = (c.data as { profile_id: string } | null)?.profile_id;
  if (!counselorId) return null;
  const l = await svc
    .from("match_student_links")
    .select(LINK_COLUMNS)
    .eq("counselor_id", counselorId)
    .eq("match_student_ref", matchStudentId)
    .neq("status", "ended")
    .maybeSingle();
  if (l.error) throw fromPostgrest(l.error);
  return (l.data as unknown as LinkRow | null) ?? null;
}

/**
 * The Connect is gone (a parent ended it, or the card was deleted), so is the basis of any student link made from
 * it: end them and drop what Match sent. A missing table (the migration isn't in) means there is nothing to end.
 */
async function endStudentLinks(matchStudentId: string, matchConsultantId: string | null): Promise<void> {
  const svc = serviceClient();
  if (!svc) return;
  let q = svc.from("match_student_links").select("id, counselor_id").eq("match_student_ref", matchStudentId).neq("status", "ended");
  if (matchConsultantId) {
    const c = await svc.from("match_links").select("profile_id").eq("match_consultant_id", matchConsultantId).maybeSingle();
    const counselorId = (c.data as { profile_id: string } | null)?.profile_id;
    if (!counselorId) return;
    q = q.eq("counselor_id", counselorId);
  }
  const { data, error } = await q;
  if (error || !data?.length) return;
  const ids = (data as { id: string }[]).map((r) => r.id);
  const now = new Date().toISOString();
  await svc.from("match_student_links").update({ status: "ended", ended_at: now, ended_by: "student", match_consented_at: null }).in("id", ids).neq("status", "ended");
  await svc.from("match_student_snapshots").delete().in("link_id", ids);
}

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
    await endStudentLinks(b.matchStudentId, b.matchConsultantId);
    return { removed: data as number };
  });
  // The Match side's own consent for a link made here (the student, or their parent while a minor). Withdrawing it
  // ends the link and drops what Match sent, so the workspace keeps nothing it no longer has a yes for.
  app.post("/student-links/consent", machine, async (request) => {
    if (!matchLinkEnabled()) throw new HttpError(404, "Not found", "match_link_off");
    const b = consentBody.parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Student links need the service role key");
    const link = await openStudentLink(b.matchConsultantId, b.matchStudentId);
    if (!link) return { applied: false };
    const now = new Date().toISOString();
    const patch = b.consented
      ? { match_consented_at: link.match_consented_at ?? now }
      : { status: "ended", ended_at: now, ended_by: "student", match_consented_at: null };
    const { error } = await svc.from("match_student_links").update(patch).eq("id", link.id).neq("status", "ended");
    if (error) throw fromPostgrest(error);
    if (!b.consented) await svc.from("match_student_snapshots").delete().eq("link_id", link.id);
    return { applied: true };
  });

  // What Match knows about a linked student. Kept for a person to review; the sync never writes it into the record.
  app.post("/student-links/snapshot", machine, async (request) => {
    if (!matchLinkEnabled()) throw new HttpError(404, "Not found", "match_link_off");
    const b = snapshotBody.parse(request.body);
    const svc = serviceClient();
    if (!svc) throw unavailable("Student links need the service role key");
    const link = await openStudentLink(b.matchConsultantId, b.matchStudentId);
    if (!link || !dataMayFlow(stateOf(link), { studentRef: b.matchStudentId, consentedAt: link.match_consented_at }, true)) {
      throw new HttpError(409, "There is no active, consented link for that student.", "match_link_not_active");
    }
    const { error } = await svc
      .from("match_student_snapshots")
      .upsert({ link_id: link.id, payload: b.profile, received_at: new Date().toISOString() });
    if (error) throw fromPostgrest(error);
    return { stored: true };
  });
}
