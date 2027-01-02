/**
 * Agents (lib/agents/; AGENTS.md, "Agents"): what the app's Agents page reads and does.
 *
 *   GET   /agents                       { available, ready, agents }: anyone signed in; available is false unless
 *                                       AGENTS_ENABLED=true, the migration is in and Meridies put this Consultant on
 *                                       agent_access
 *   PUT   /agents/follow_up { on }      the Consultant's own switch
 *   GET   /agents/drafts                what is waiting for them, oldest first
 *   PATCH /agents/drafts/:id            change the words
 *   POST  /agents/drafts/:id/approve    send this one (checked again first: lib/agents/followUpSend.ts)
 *   POST  /agents/drafts/:id/dismiss    don't send it
 *
 * Not available answers 404 on every route but the first, so nothing confirms the feature exists. Drafts are read with
 * the caller's own login, so the database decides whose they are; writes are the service role's, by that draft's id
 * after that read. There is no approve-all, on purpose: each send is its own click.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { fromPostgrest, notFound, unavailable } from "../lib/errors.js";
import { limit } from "../lib/limits.js";
import { essayShaped } from "../lib/proseGuard.js";
import { reasonText } from "../lib/agents/followUpRules.js";
import { approveDraft, changeWaiting, draftChanged, draftClosed, essayRefusal, ownDraft } from "../lib/agents/followUpSend.js";
import { agentIsOn, agentsAllowed, DRAFT_COLUMNS, lastRun, recipientText, type DraftRow } from "../lib/agents/store.js";
import { serviceClient } from "../lib/supabase.js";

const KIND = "follow_up" as const;
const idParam = z.object({ id: z.string().uuid() });
const onBody = z.object({ on: z.boolean() }).strict();
const editBody = z
  .object({ subject: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(5000), updatedAt: z.string().min(10).max(50) })
  .strict();
const approveBody = z.object({ updatedAt: z.string().min(10).max(50) }).strict();

type Svc = NonNullable<ReturnType<typeof serviceClient>>;

/** The service client, for a Consultant who may use agents; a plain 404 for everyone else. */
async function gate(request: FastifyRequest): Promise<Svc> {
  const svc = serviceClient();
  if (request.profile.role !== "counselor") throw notFound();
  if (!svc) throw unavailable("Agents need the service role key.");
  if (!(await agentsAllowed(svc, request.auth.userId))) throw notFound();
  return svc;
}

function draftId(request: FastifyRequest): string {
  const p = idParam.safeParse(request.params);
  if (!p.success) throw notFound();
  return p.data.id;
}

const toDraft = (d: DraftRow, studentName: string) => ({
  id: d.id,
  studentId: d.student_id,
  studentName,
  audience: d.audience,
  to: d.recipients.map(recipientText),
  reasons: d.issues.map(reasonText),
  subject: d.subject,
  body: d.body,
  edited: d.edited_at !== null,
  writtenBy: d.written_by,
  updatedAt: d.updated_at,
  createdAt: d.created_at,
});

async function withName(request: FastifyRequest, d: DraftRow) {
  const { data, error } = await request.db.from("profiles").select("full_name").eq("id", d.student_id).maybeSingle();
  if (error) throw fromPostgrest(error);
  return toDraft(d, String(data?.full_name ?? "Student"));
}

async function agentOf(request: FastifyRequest, svc: Svc) {
  const me = request.auth.userId;
  const [on, last] = await Promise.all([agentIsOn(svc, me, KIND), lastRun(request.db, me, KIND)]);
  return { kind: KIND, on, lastRun: last };
}

export default async function agentRoutes(app: FastifyInstance) {
  const read = { preHandler: [app.authenticate, limit("agents:read", 600, 3600)] };
  const write = { preHandler: [app.authenticate, limit("agents:write", 300, 3600)] };

  app.get("/", read, async (request) => {
    const svc = serviceClient();
    if (!svc || request.profile.role !== "counselor" || !(await agentsAllowed(svc, request.auth.userId))) return { available: false };
    const agent = await agentOf(request, svc);
    let ready = 0;
    if (agent.on) {
      const { count, error } = await request.db.from("agent_drafts").select("id", { count: "exact", head: true }).eq("counselor_id", request.auth.userId).eq("kind", KIND).eq("status", "waiting");
      if (error) throw fromPostgrest(error);
      ready = count ?? 0;
    }
    return { available: true, ready, agents: [agent] };
  });

  app.put("/follow_up", write, async (request) => {
    const svc = await gate(request);
    const { on } = onBody.parse(request.body);
    const { error } = await svc.from("agent_settings").upsert({ counselor_id: request.auth.userId, kind: KIND, enabled: on, updated_at: new Date().toISOString() }, { onConflict: "counselor_id,kind" });
    if (error) throw fromPostgrest(error);
    return agentOf(request, svc);
  });

  app.get("/drafts", read, async (request) => {
    const svc = await gate(request);
    if (!(await agentIsOn(svc, request.auth.userId, KIND))) return { drafts: [] };
    const { data, error } = await request.db
      .from("agent_drafts")
      .select(`${DRAFT_COLUMNS}, student:profiles!agent_drafts_student_id_fkey(full_name)`)
      .eq("counselor_id", request.auth.userId)
      .eq("kind", KIND)
      .eq("status", "waiting")
      .order("created_at")
      .order("id")
      .limit(1000);
    if (error) throw fromPostgrest(error);
    return { drafts: ((data ?? []) as unknown as (DraftRow & { student: { full_name: string | null } | null })[]).map((d) => toDraft(d, d.student?.full_name ?? "Student")) };
  });

  app.patch("/drafts/:id", write, async (request) => {
    const svc = await gate(request);
    const id = draftId(request);
    const { subject, body, updatedAt } = editBody.parse(request.body);
    const d = await ownDraft(request.db, request.auth.userId, id);
    if (d.status !== "waiting") throw draftClosed();
    if (d.updated_at !== updatedAt) throw draftChanged();
    if (essayShaped(body)) throw essayRefusal();
    if (subject === d.subject && body === d.body) return withName(request, d);
    const next = await changeWaiting(svc, d, { subject, body, edited_at: new Date().toISOString() });
    if (!next) throw draftChanged();
    return withName(request, next);
  });

  app.post("/drafts/:id/approve", write, async (request) => {
    const svc = await gate(request);
    const id = draftId(request);
    const { updatedAt } = approveBody.parse(request.body);
    const r = await approveDraft({ svc, db: request.db, me: request.auth.userId, log: request.log }, id, updatedAt);
    const { draft, ...answer } = r;
    return draft ? { ...answer, draft: await withName(request, draft) } : answer;
  });

  app.post("/drafts/:id/dismiss", write, async (request) => {
    const svc = await gate(request);
    const d = await ownDraft(request.db, request.auth.userId, draftId(request));
    if (d.status === "waiting") {
      const { error } = await svc.from("agent_drafts").update({ status: "dismissed", decided_by: request.auth.userId, decided_at: new Date().toISOString() }).eq("id", d.id).eq("status", "waiting");
      if (error) throw fromPostgrest(error);
    } else if (d.status === "approved") throw draftClosed();
    return { ok: true };
  });
}
