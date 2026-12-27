/**
 * Application stories (migration 20261228000001; rules in lib/stories.ts; AGENTS.md, "Application stories").
 *
 * From Meridies Match (no user; Bearer STORIES_SYNC_SECRET, compared in constant time):
 *   POST /stories/sync                 { kind: "upsert", workspace_id, profile } | { kind: "remove", workspace_id }
 *                                      → { ok: true } once stored or deleted (Match records that as confirmed)
 *
 * For a consultant (approved counselor) the team switched on (story_access.enabled):
 *   GET  /stories/status               { available, enabled, agreed, version }: anyone signed in; enabled is false
 *                                      for everyone else, so the app hides the tab
 *   POST /stories/agree                { version }  the first-open agreement, stored with its time
 *   GET  /stories?major=&category=&result=   { stories: card[] }  (needs the agreement)
 *   GET  /stories/:id                  one story (needs the agreement); records the open (one row a day)
 *   POST /stories/:id/feedback         { useful, note? }  "Was this useful?" (a new answer replaces the old)
 *
 * For the Meridies team (STORIES_TEAM_EMAILS, the verified login's email; not isAdmin, not a practice role):
 *   GET  /stories/team/access?email=   { email, found, enabled, changedAt }
 *   POST /stories/team/access          { email, enabled }  switch one consultant on or off
 *   GET  /stories/team/summary         pilot numbers: switched on, agreed, opens and answers in the last 30 days
 * The same three for Meridies Match's team screen (Bearer STORIES_SYNC_SECRET; Match checks its own team login and
 * sends that person's email as `actor`):
 *   GET  /stories/team-sync/access?email=    POST /stories/team-sync/access { email, enabled, actor }
 *   GET  /stories/team-sync/summary
 *
 * Not switched on (or not a counselor) answers 404 stories_off, so the library's existence isn't confirmed. Before
 * the migration every route answers 503 stories_unavailable and /status says available: false (the app shows a calm
 * "not available yet"). The tables have no client grants: everything goes through the service role here, always
 * filtered by the caller's verified id, and every answer is a fixed list of fields.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../env.js";
import { badRequest, forbidden, fromPostgrest, HttpError, notFound, unauthorized, unavailable } from "../lib/errors.js";
import { limit } from "../lib/limits.js";
import { isResultsNotApplied } from "../lib/resultsAvailability.js";
import { serviceClient } from "../lib/supabase.js";
import {
  agreeBody, bearerOf, feedbackBody, isStoriesTeam, listQuery, profileRow, secretMatches, storiesTeam, storyCard,
  storyDetail, STORIES_AGREEMENT_VERSION, syncBody, teamAccessBody, teamSyncAccessBody,
} from "../lib/stories.js";

const notAvailable = () => new HttpError(503, "Application stories aren't available yet", "stories_unavailable");
const off = () => new HttpError(404, "Not found", "stories_off");
const needsAgreement = () => new HttpError(403, "Agree to the terms for application stories first", "stories_agreement_needed");
const failed = (e: { code?: string; message?: string }) => (isResultsNotApplied(e) ? notAvailable() : fromPostgrest(e));
const idParam = z.object({ id: z.string().uuid() }).strict();

function svcOrFail() {
  const svc = serviceClient();
  if (!svc) throw unavailable("Application stories need the service role key.");
  return svc;
}
type Svc = NonNullable<ReturnType<typeof serviceClient>>;

/** Is this caller a consultant the team switched on? Throws 503 before the migration. */
async function switchedOn(svc: Svc, request: FastifyRequest): Promise<boolean> {
  if (request.profile.role !== "counselor") return false;
  const { data, error } = await svc.from("story_access").select("enabled").eq("counselor_id", request.auth.userId).maybeSingle();
  if (error) throw failed(error);
  return data?.enabled === true;
}
async function hasAgreed(svc: Svc, userId: string): Promise<boolean> {
  const { data, error } = await svc.from("story_agreements").select("agreed_at").eq("counselor_id", userId).eq("version", STORIES_AGREEMENT_VERSION).maybeSingle();
  if (error) throw failed(error);
  return Boolean(data);
}
/** Switched on and agreed, or the right refusal. */
async function readerGate(svc: Svc, request: FastifyRequest) {
  if (!(await switchedOn(svc, request))) throw off();
  if (!(await hasAgreed(svc, request.auth.userId))) throw needsAgreement();
}
/** Meridies Match's machine calls: Bearer STORIES_SYNC_SECRET, constant time; 503 while it's unset. */
function matchGate(request: FastifyRequest) {
  const expected = env.STORIES_SYNC_SECRET;
  if (!expected) throw unavailable("Application stories sync isn't configured");
  const presented = bearerOf(request.headers.authorization);
  if (!presented || !secretMatches(presented, expected)) throw unauthorized();
}
function teamGate(request: FastifyRequest) {
  if (!isStoriesTeam(request.auth.email, storiesTeam(env.STORIES_TEAM_EMAILS))) throw forbidden();
}

export default async function storyRoutes(app: FastifyInstance) {
  // ---- From Match ----------------------------------------------------------
  app.post("/sync", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request) => {
    matchGate(request);
    const parsed = syncBody.safeParse(request.body);
    // Never echo the body or the field names Match sent: a stray name or email must not land in a log or answer.
    if (!parsed.success) throw badRequest("That profile doesn't match the de-identified shape");
    const svc = svcOrFail();
    const body = parsed.data;
    if (body.kind === "remove") {
      // Opens and answers go with it (on delete cascade). Removing what isn't there is still done.
      const { error } = await svc.from("story_profiles").delete().eq("workspace_id", body.workspace_id);
      if (error) throw failed(error);
      return { ok: true };
    }
    const { error } = await svc.from("story_profiles").upsert(profileRow(body.workspace_id, body.profile, new Date().toISOString()), { onConflict: "workspace_id" });
    if (error) throw failed(error);
    return { ok: true };
  });

  // ---- Consultants ---------------------------------------------------------
  app.get("/status", { preHandler: [app.authenticate] }, async (request) => {
    const svc = svcOrFail();
    try {
      const enabled = await switchedOn(svc, request);
      const agreed = enabled ? await hasAgreed(svc, request.auth.userId) : false;
      return { available: true, enabled, agreed, version: STORIES_AGREEMENT_VERSION };
    } catch (err) {
      if (err instanceof HttpError && err.code === "stories_unavailable") return { available: false, enabled: false, agreed: false, version: STORIES_AGREEMENT_VERSION };
      throw err;
    }
  });

  app.post("/agree", { preHandler: [app.authenticate, limit("stories:agree", 20, 3600)] }, async (request) => {
    const { version } = agreeBody.parse(request.body);
    const svc = svcOrFail();
    if (!(await switchedOn(svc, request))) throw off();
    // Only the text in force can be agreed to: a stale page can't record an old version as current.
    if (version !== STORIES_AGREEMENT_VERSION) throw badRequest("These terms have been updated. Reload and read the new version.");
    const { error } = await svc
      .from("story_agreements")
      .upsert({ counselor_id: request.auth.userId, version }, { onConflict: "counselor_id,version", ignoreDuplicates: true });
    if (error) throw failed(error);
    return { agreed: true, version };
  });

  app.get("/", { preHandler: [app.authenticate, limit("stories:list", 300, 3600)] }, async (request) => {
    const q = listQuery.safeParse(request.query ?? {});
    if (!q.success) throw badRequest("Unknown filter");
    const svc = svcOrFail();
    await readerGate(svc, request);
    let read = svc.from("story_profiles").select("workspace_id, profile, published_at").order("published_at", { ascending: false }).limit(500);
    if (q.data.major) read = read.eq("major_area", q.data.major);
    if (q.data.category) read = read.contains("categories", [q.data.category]);
    if (q.data.result) read = read.contains("results", [q.data.result]);
    const { data, error } = await read;
    if (error) throw failed(error);
    return { stories: (data ?? []).map(storyCard).filter((c) => c !== null) };
  });

  app.get("/:id", { preHandler: [app.authenticate, limit("stories:open", 600, 3600)] }, async (request) => {
    const p = idParam.safeParse(request.params);
    if (!p.success) throw notFound();
    const svc = svcOrFail();
    await readerGate(svc, request);
    const { data, error } = await svc.from("story_profiles").select("workspace_id, profile, published_at").eq("workspace_id", p.data.id).maybeSingle();
    if (error) throw failed(error);
    const story = data ? storyDetail(data) : null;
    if (!story) throw notFound();
    const open = await svc
      .from("story_opens")
      .upsert({ counselor_id: request.auth.userId, workspace_id: p.data.id }, { onConflict: "counselor_id,workspace_id,day", ignoreDuplicates: true });
    if (open.error) request.log.warn({ code: open.error.code }, "stories: open not recorded");
    const fb = await svc.from("story_feedback").select("useful").eq("counselor_id", request.auth.userId).eq("workspace_id", p.data.id).maybeSingle();
    return { story, feedback: fb.data ? { useful: fb.data.useful } : null };
  });

  app.post("/:id/feedback", { preHandler: [app.authenticate, limit("stories:feedback", 60, 3600)] }, async (request) => {
    const p = idParam.safeParse(request.params);
    if (!p.success) throw notFound();
    const { useful, note } = feedbackBody.parse(request.body);
    const svc = svcOrFail();
    await readerGate(svc, request);
    const { error } = await svc.from("story_feedback").upsert(
      { counselor_id: request.auth.userId, workspace_id: p.data.id, useful, note: (note ?? "").trim(), created_at: new Date().toISOString() },
      { onConflict: "counselor_id,workspace_id" },
    );
    if (error?.code === "23503") throw notFound(); // the story was removed
    if (error) throw failed(error);
    return { saved: true };
  });

  // ---- The Meridies team ---------------------------------------------------
  // Two doors to the same three actions: a Workspace login on STORIES_TEAM_EMAILS (/team/*), or Meridies Match's
  // team screen (/team-sync/*, Bearer STORIES_SYNC_SECRET), where Match has already checked its own team login and
  // passes that person's email as `actor` for the record.
  const teamConfig = { allowPending: true };
  const machine = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };
  const emailQuery = z.object({ email: z.string().trim().email().max(320) }).strict();

  app.get("/team/access", { preHandler: [app.authenticate, limit("stories:team", 300, 3600)], config: teamConfig }, async (request) => {
    teamGate(request);
    const q = emailQuery.safeParse(request.query);
    if (!q.success) throw badRequest("Give a consultant's email");
    return readAccess(svcOrFail(), q.data.email);
  });
  app.post("/team/access", { preHandler: [app.authenticate, limit("stories:team", 300, 3600)], config: teamConfig }, async (request) => {
    teamGate(request);
    const { email, enabled } = teamAccessBody.parse(request.body);
    return setAccess(svcOrFail(), email, enabled, request.auth.email ?? "", request);
  });
  app.get("/team/summary", { preHandler: [app.authenticate, limit("stories:team", 300, 3600)], config: teamConfig }, async (request) => {
    teamGate(request);
    return summary(svcOrFail());
  });

  app.get("/team-sync/access", machine, async (request) => {
    matchGate(request);
    const q = emailQuery.safeParse(request.query);
    if (!q.success) throw badRequest("Give a consultant's email");
    return readAccess(svcOrFail(), q.data.email);
  });
  app.post("/team-sync/access", machine, async (request) => {
    matchGate(request);
    const { email, enabled, actor } = teamSyncAccessBody.parse(request.body);
    return setAccess(svcOrFail(), email, enabled, actor, request);
  });
  app.get("/team-sync/summary", machine, async (request) => {
    matchGate(request);
    return summary(svcOrFail());
  });
}

async function findCounselor(svc: Svc, email: string): Promise<string | null> {
  const { data, error } = await svc.from("profiles").select("id").eq("role", "counselor").ilike("email", email.replace(/[\\%_]/g, (m) => `\\${m}`)).limit(2);
  if (error) throw fromPostgrest(error);
  return data?.length === 1 ? (data[0].id as string) : null;
}

async function readAccess(svc: Svc, email: string) {
  const id = await findCounselor(svc, email);
  if (!id) return { email, found: false, enabled: false, changedAt: null };
  const { data, error } = await svc.from("story_access").select("enabled, changed_at").eq("counselor_id", id).maybeSingle();
  if (error) throw failed(error);
  return { email, found: true, enabled: data?.enabled === true, changedAt: data?.changed_at ?? null };
}

async function setAccess(svc: Svc, email: string, enabled: boolean, actor: string, request: FastifyRequest) {
  const id = await findCounselor(svc, email);
  if (!id) throw notFound("No consultant account has that email");
  const changedAt = new Date().toISOString();
  const { error } = await svc
    .from("story_access")
    .upsert({ counselor_id: id, enabled, changed_by: actor.toLowerCase(), changed_at: changedAt }, { onConflict: "counselor_id" });
  if (error) throw failed(error);
  request.log.info({ enabled }, "stories: consultant access changed");
  return { email, found: true, enabled, changedAt };
}

/** Pilot numbers for the team: totals and the latest notes. Never shown to consultants. */
async function summary(svc: Svc) {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  type Q = { eq: (c: string, v: unknown) => Q; gte: (c: string, v: unknown) => Q } & PromiseLike<{ count: number | null; error: { code?: string; message?: string } | null }>;
  const count = async (table: string, f: (q: Q) => Q = (q) => q) => {
    const { count: n, error } = await f(svc.from(table).select("*", { count: "exact", head: true }) as unknown as Q);
    if (error) throw failed(error);
    return n ?? 0;
  };
  const [stories, switchedOnCount, agreed, opens, useful, notUseful] = await Promise.all([
    count("story_profiles"),
    count("story_access", (q) => q.eq("enabled", true)),
    count("story_agreements", (q) => q.eq("version", STORIES_AGREEMENT_VERSION)),
    count("story_opens", (q) => q.gte("day", since)),
    count("story_feedback", (q) => q.eq("useful", true).gte("created_at", since)),
    count("story_feedback", (q) => q.eq("useful", false).gte("created_at", since)),
  ]);
  const { data: notes, error } = await svc.from("story_feedback").select("useful, note, created_at").neq("note", "").gte("created_at", since).order("created_at", { ascending: false }).limit(50);
  if (error) throw failed(error);
  return {
    stories, switchedOn: switchedOnCount, agreed,
    last30Days: { opens, useful, notUseful },
    notes: (notes ?? []).map((n) => ({ useful: n.useful as boolean, note: n.note as string, at: n.created_at as string })),
  };
}
