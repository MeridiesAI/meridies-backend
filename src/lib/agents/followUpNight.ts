/**
 * The Follow-up agent's night: looks through each Consultant's students and writes drafts. It never sends.
 *
 * NOTHING IN THIS FILE, OR IN ANYTHING IT IMPORTS, MAY REACH CODE THAT SENDS AN EMAIL OR A TEXT
 * (test/unit/agents-night-imports.test.ts walks the import graph). Sending is lib/agents/followUpSend.ts, run only by a
 * Consultant's own click.
 *
 * Called hourly (POST /internal/agents/follow-up/run). A Consultant is done when it is 2 AM to 5 AM where they are and
 * tonight has no finished run yet: one row per Consultant and night, so calling it twice does nothing twice, and a
 * missed 2 AM call is made up at 3 or 4. One run at a time (the `agent-follow-up` lease); should two ever overlap, the
 * database keeps one waiting draft per student and audience.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../../env.js";
import { approvedCounselorIds } from "../access.js";
import { usageUsd } from "../aiBudget.js";
import { localDate } from "../localDate.js";
import { safeFirstName } from "../parentCopy.js";
import { readPracticeSettingsFor } from "../practiceSettings.js";
import { isResultsNotApplied } from "../resultsAvailability.js";
import { activeStudents, loadFacts, loadHeard, parentsPlan, studentRecipient } from "./followUpFacts.js";
import { findIssues, MAX_ISSUES, notHeardYet, sameIssues, standardText, subjectFor, wrapBody, type Audience, type Issue, type StudentFacts } from "./followUpRules.js";
import { aiFailure, claudeWriter, type Writer } from "./followUpWriter.js";
import { agentsOn, DRAFT_COLUMNS, STALE_RUN_MS, type DraftRecipient, type DraftRow } from "./store.js";

type Row = Record<string, unknown>;
type Log = { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void; error(obj: unknown, msg?: string): void };

export const AGENT_LEASE = "agent-follow-up";
const KIND = "follow_up";
const LEASE_SECONDS = 15 * 60;
const FROM_HOUR = 2;
const TO_HOUR = 5;
const MAX_ATTEMPTS = 3;
const CHUNK = 25;
const AT_ONCE = 3;
/** Two calls in a row that failed for no clear reason: AI is down, stop asking tonight. */
const BUSY_LIMIT = 2;
const DEFAULT_ZONE = "America/New_York";

export type NightTally = { ran: boolean; reason?: string; counselors: number; drafts: number; partial: number; failed: number };
export type NightOptions = {
  now?: Date;
  /** Tests pass a fake. */
  writer?: Writer;
  /** Only these Consultants (tests and a by-hand check). */
  only?: string[];
};

/** The Consultant's zone, when it is one. */
export function zoneOf(tz: string | null | undefined): string {
  try {
    if (tz) return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone && tz;
  } catch { /* not a zone */ }
  return DEFAULT_ZONE;
}

/** Tonight's date for this zone, or null when it isn't the middle of the night there. */
export function nightFor(now: Date, timeZone: string): string | null {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
  return hour >= FROM_HOUR && hour < TO_HOUR ? localDate(timeZone, now) : null;
}

/** One pass over every Consultant who is due. Safe to call as often as you like. */
export async function runFollowUpNight(svc: SupabaseClient, log: Log, opts: NightOptions = {}): Promise<NightTally> {
  const now = opts.now ?? new Date();
  const tally: NightTally = { ran: false, counselors: 0, drafts: 0, partial: 0, failed: 0 };
  if (!agentsOn()) return { ...tally, reason: "off" };
  const holder = `${hostname()}:${process.pid}:${randomUUID()}`;
  const hold = () => svc.rpc("acquire_job_lease", { p_name: AGENT_LEASE, p_holder: holder, p_ttl_seconds: LEASE_SECONDS });
  const lease = await hold();
  if (lease.error) return { ...tally, reason: "lease-error" };
  if (lease.data !== true) return { ...tally, reason: "locked" };
  try {
    const due = await whoIsDue(svc, now, opts.only);
    if (due === "missing") return { ...tally, reason: "migration-not-applied" };
    tally.ran = true;
    for (const c of due) {
      const run = await claimNight(svc, c.id, c.night);
      if (!run) continue;
      tally.counselors += 1;
      const r = await runForConsultant(svc, log, c, run, now, opts.writer ?? claudeWriter(log, env.AGENT_NIGHTLY_USD), async () => {
        const again = await hold();
        if (again.error || again.data !== true) throw new Error("the lease was lost");
      });
      tally.drafts += r.drafts;
      if (r.status === "partial") tally.partial += 1;
      if (r.status === "failed") tally.failed += 1;
    }
    log.info(tally, "follow-up agent finished");
    return tally;
  } finally {
    const { error } = await svc.rpc("release_job_lease", { p_name: AGENT_LEASE, p_holder: holder });
    if (error) log.warn({ code: error.code }, "follow-up agent: lease release failed");
  }
}

type Due = { id: string; night: string; zone: string; name: string | null; firmId: string | null };

/** Allowed by Meridies, switched on by themselves, approved, and it is the middle of their night. */
async function whoIsDue(svc: SupabaseClient, now: Date, only?: string[]): Promise<Due[] | "missing"> {
  const access = await svc.from("agent_access").select("counselor_id").eq("enabled", true).limit(1000);
  if (access.error) {
    if (isResultsNotApplied(access.error)) return "missing";
    throw new Error(`agent access unreadable (${access.error.code ?? "unknown"})`);
  }
  const allowed = (access.data ?? []).map((r) => String(r.counselor_id)).filter((id) => !only || only.includes(id));
  if (!allowed.length) return [];
  const on = await svc.from("agent_settings").select("counselor_id").eq("kind", KIND).eq("enabled", true).in("counselor_id", allowed);
  if (on.error) throw new Error(`agent settings unreadable (${on.error.code ?? "unknown"})`);
  const wanted = (on.data ?? []).map((r) => String(r.counselor_id));
  if (!wanted.length) return [];
  const approved = await approvedCounselorIds(svc, wanted);
  const people = await svc.from("profiles").select("id, full_name, timezone, firm_id").in("id", wanted.filter((id) => approved.has(id))).order("id");
  if (people.error) throw new Error(`consultants unreadable (${people.error.code ?? "unknown"})`);
  return ((people.data ?? []) as Row[]).flatMap((p) => {
    const zone = zoneOf(p.timezone as string | null);
    const night = nightFor(now, zone);
    return night ? [{ id: String(p.id), night, zone, name: (p.full_name as string | null) ?? null, firmId: (p.firm_id as string | null) ?? null }] : [];
  });
}

/** Tonight's run is ours: a new row, or one that failed or died and may be tried again. */
async function claimNight(svc: SupabaseClient, counselorId: string, night: string): Promise<string | null> {
  const fresh = await svc.from("agent_runs").insert({ counselor_id: counselorId, kind: KIND, night }).select("id").single();
  if (!fresh.error) return String(fresh.data.id);
  if (fresh.error.code !== "23505") throw new Error(`run not recorded (${fresh.error.code ?? "unknown"})`);
  const { data: row, error } = await svc.from("agent_runs").select("id, status, attempts, beat_at").eq("counselor_id", counselorId).eq("kind", KIND).eq("night", night).single();
  if (error) throw new Error(`run unreadable (${error.code ?? "unknown"})`);
  const died = row.status === "running" && Date.now() - Date.parse(row.beat_at as string) > STALE_RUN_MS;
  if (!(row.status === "failed" || died) || Number(row.attempts) >= MAX_ATTEMPTS) return null;
  const again = await svc
    .from("agent_runs")
    .update({ status: "running", message: null, attempts: Number(row.attempts) + 1, beat_at: new Date().toISOString(), finished_at: null })
    .eq("id", row.id).eq("status", row.status).eq("attempts", row.attempts).select("id").maybeSingle();
  if (again.error) throw new Error(`run not recorded (${again.error.code ?? "unknown"})`);
  return again.data ? String(again.data.id) : null;
}

type Candidate = { facts: StudentFacts; audience: Audience; issues: Issue[]; recipients: DraftRecipient[]; replace: string | null };

async function runForConsultant(svc: SupabaseClient, log: Log, c: Due, runId: string, now: Date, write: Writer, keepLease: () => Promise<void>) {
  const sum = { students: 0, drafts: 0, ai_calls: 0, input_tokens: 0, output_tokens: 0, ai_cost_usd: 0 };
  let status: "done" | "partial" | "failed" = "done";
  let message: string | null = null;
  const save = (extra: Row = {}) => svc.from("agent_runs").update({ ...sum, beat_at: new Date().toISOString(), ...extra }).eq("id", runId).then(({ error }) => {
    if (error) log.warn({ code: error.code, runId }, "follow-up agent: run not updated");
  });

  try {
    // The practice's own AI switch. No answer means no AI, never "allowed".
    const aiAllowed = (await readPracticeSettingsFor(svc, c.firmId, c.id))?.aiSummaries === true;
    const roster = await activeStudents(svc, c.id);
    sum.students = roster.length;
    const candidates: Candidate[] = [];
    let unread = 0;
    for (let i = 0; i < roster.length; i += CHUNK) {
      await keepLease();
      const part = roster.slice(i, i + CHUNK);
      const r = await findCandidates(svc, log, c, part, now);
      candidates.push(...r.found);
      unread += r.unread;
      await save();
    }
    // The most pressing first, so a night cut short has done what matters most.
    const rank = { overdue: 0, due_soon: 1, deadline: 2, missing: 3, quiet: 4 };
    candidates.sort((a, b) => rank[a.issues[0]!.kind] - rank[b.issues[0]!.kind] || (a.issues[0]!.date ?? "9999").localeCompare(b.issues[0]!.date ?? "9999"));

    let ai: "on" | "off" | "refused" | "down" | "cap" = aiAllowed ? "on" : "off";
    let busy = 0;
    let standard = 0;
    let next = 0;
    const leftOut = new Set<string>();
    const one = async (k: Candidate) => {
      const first = safeFirstName(k.facts.fullName);
      const input = { counselorId: c.id, studentId: k.facts.id, studentFirst: first, audience: k.audience, issues: k.issues };
      let text: string | null = null;
      let used = { model: null as string | null, inputTokens: 0, outputTokens: 0, usd: 0 };
      if (ai === "on") {
        try {
          sum.ai_calls += 1;
          const w = await write(input);
          busy = 0;
          text = w.text;
          used = { model: w.model, ...w.usage, usd: (await usageUsd(w.model, { input: w.usage.inputTokens, output: w.usage.outputTokens }, log)) ?? 0 };
          sum.input_tokens += used.inputTokens;
          sum.output_tokens += used.outputTokens;
          sum.ai_cost_usd = Math.round((sum.ai_cost_usd + used.usd) * 1e6) / 1e6;
          if (w.rejected) log.warn({ runId, reason: w.rejected }, "follow-up agent: a draft didn't pass its checks; standard wording used");
        } catch (err) {
          const why = aiFailure(err);
          if (why === "cap") ai = "cap";
          else if (why === "refused") ai = "refused";
          else if (++busy >= BUSY_LIMIT) ai = "down";
          if (why !== "cap") standard += 1;
          log.warn({ runId, why }, "follow-up agent: AI call failed");
        }
      } else if (ai === "refused" || ai === "down") standard += 1;
      // At the night's limit everything stops, standard wording included: the run says it was cut short.
      if (ai === "cap" && !text) return void leftOut.add(k.facts.id);
      const body = wrapBody(k.audience, text ?? standardText(k.audience, k.issues, first), first, c.name);
      const put = await svc.rpc("agent_draft_put", {
        p_draft: {
          run_id: runId, counselor_id: c.id, student_id: k.facts.id, kind: KIND, audience: k.audience, issues: k.issues, recipients: k.recipients,
          subject: subjectFor(k.audience, k.issues, first).slice(0, 200), body, written_by: text ? "ai" : "standard",
          model: used.model, input_tokens: used.inputTokens, output_tokens: used.outputTokens, ai_cost_usd: used.usd,
        },
        p_replace: k.replace,
      });
      if (put.error) {
        // The student may have just moved to another Consultant or been archived: nothing is left behind for them.
        if (put.error.code !== "42501") unread += 1;
        log.warn({ runId, code: put.error.code }, "follow-up agent: draft not stored");
      } else if (put.data) sum.drafts += 1;
    };
    // In rounds, so the lease and the run's sign of life keep up with a long night.
    while (next < candidates.length) {
      await keepLease();
      const end = Math.min(candidates.length, next + CHUNK);
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (next < end) await one(candidates[next++]!);
      }));
      await save();
    }

    const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;
    const notes: string[] = [];
    if (leftOut.size) notes.push(`Tonight's AI limit was reached, so ${many(leftOut.size, "student wasn't", "students weren't")} covered. The next check is tomorrow night.`);
    if (standard) notes.push(`AI couldn't be used for ${many(standard, "message, so it has", "messages, so they have")} standard wording. Please read ${standard === 1 ? "it" : "them"} before sending.`);
    if (unread) notes.push(`${many(unread, "student", "students")} couldn't be checked. The next check is tomorrow night.`);
    if (notes.length) status = "partial";
    else if (ai === "off" && sum.drafts) notes.push("AI is switched off in your practice's settings, so these messages have standard wording.");
    message = notes.join(" ") || null;
  } catch (err) {
    status = "failed";
    message = "The nightly check couldn't finish. It tries again on its own.";
    log.error({ err, runId }, "follow-up agent: run failed");
  }
  await save({ status, message, finished_at: new Date().toISOString() });
  return { status, drafts: sum.drafts };
}

/** What each student (and family) needs to hear tonight, after everything they already heard; old drafts tidied. */
async function findCandidates(svc: SupabaseClient, log: Log, c: Due, part: Row[], now: Date): Promise<{ found: Candidate[]; unread: number }> {
  const ids = part.map((s) => String(s.id));
  const [facts, heard, waitingRead] = await Promise.all([
    loadFacts(svc, part),
    loadHeard(svc, ids, now),
    svc.from("agent_drafts").select(DRAFT_COLUMNS).eq("counselor_id", c.id).eq("kind", KIND).eq("status", "waiting").in("student_id", ids),
  ]);
  if (waitingRead.error) throw new Error(`drafts unreadable (${waitingRead.error.code ?? "unknown"})`);
  const waiting = (waitingRead.data ?? []) as unknown as DraftRow[];
  const found: Candidate[] = [];
  let unread = 0;

  const consider = async (f: StudentFacts, audience: Audience, open: Issue[], issues: Issue[], recipients: DraftRecipient[]) => {
    const old = waiting.find((d) => d.student_id === f.id && d.audience === audience) ?? null;
    if (old) {
      // Nothing in it is true any more, or (untouched) there is nothing left to say: take it back.
      const stillOpen = old.issues.some((i) => open.some((o) => o.key === i.key));
      if (!stillOpen || (!issues.length && !old.edited_at)) {
        const { error } = await svc.from("agent_drafts").update({ status: "withdrawn", subject: "", body: "", recipients: [], decided_at: new Date().toISOString() })
          .eq("id", old.id).eq("status", "waiting").eq("updated_at", old.updated_at);
        if (error) throw new Error(`draft not withdrawn (${error.code ?? "unknown"})`);
      } else if (old.edited_at || sameIssues(old.issues, issues)) return;
      else if (issues.length) {
        found.push({ facts: f, audience, issues, recipients, replace: old.id });
        return;
      }
    }
    if (issues.length && recipients.length) found.push({ facts: f, audience, issues, recipients, replace: null });
  };

  const known = new Set(facts.map((f) => f.id));
  for (const d of waiting.filter((w) => !known.has(w.student_id))) {
    // A past student: nothing waits for them.
    await svc.from("agent_drafts").update({ status: "withdrawn", subject: "", body: "", recipients: [], decided_at: new Date().toISOString() }).eq("id", d.id).eq("status", "waiting");
  }
  for (const f of facts) {
    try {
      const open = findIssues(f, now, c.zone);
      const h = heard.get(f.id)!;
      const to = studentRecipient(f);
      await consider(f, "student", open, to ? notHeardYet(open, h.student).slice(0, MAX_ISSUES) : [], to ? [to] : []);
      const overdue = open.filter((i) => i.kind === "overdue");
      const plan = overdue.length ? await parentsPlan(svc, c.id, f.id, overdue) : { recipients: [], issues: [], blocked: null };
      await consider(f, "parents", plan.issues, notHeardYet(plan.issues, h.parents).slice(0, MAX_ISSUES), plan.recipients);
    } catch (err) {
      unread += 1;
      log.error({ counselorId: c.id, studentId: f.id, reason: err instanceof Error ? err.message : "unknown" }, "follow-up agent: student skipped");
    }
  }
  return { found, unread };
}
