/**
 * What every agent shares: who may use them, a Consultant's own switch, and the run and draft rows. A later agent is a
 * new `kind` here, not a new table.
 *
 * Writes go through the service role and always name the Consultant; clients can only read (20270101010000_agents.sql).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../../env.js";
import { fromPostgrest } from "../errors.js";
import { isResultsNotApplied } from "../resultsAvailability.js";
import type { Audience, Issue } from "./followUpRules.js";

export const AGENT_KINDS = ["follow_up"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export type DraftRecipient = { kind: "guardian" | "student"; id: string; name: string; email: string };
export type DraftRow = {
  id: string;
  counselor_id: string;
  student_id: string;
  audience: Audience;
  issues: Issue[];
  recipients: DraftRecipient[];
  subject: string;
  body: string;
  written_by: "ai" | "standard";
  edited_at: string | null;
  status: "waiting" | "approved" | "dismissed" | "resolved" | "withdrawn";
  message_id: string | null;
  created_at: string;
  updated_at: string;
};
export const DRAFT_COLUMNS =
  "id, counselor_id, student_id, audience, issues, recipients, subject, body, written_by, edited_at, status, message_id, created_at, updated_at";

/** A run with no sign of life for this long has died. */
export const STALE_RUN_MS = 15 * 60_000;

export const agentsOn = (): boolean => env.AGENTS_ENABLED === "true";

/** May this Consultant use agents? False while the server switch is off, and before the migration. */
export async function agentsAllowed(svc: SupabaseClient, counselorId: string): Promise<boolean> {
  if (!agentsOn()) return false;
  const { data, error } = await svc.from("agent_access").select("enabled").eq("counselor_id", counselorId).maybeSingle();
  if (error) {
    if (isResultsNotApplied(error)) return false;
    throw fromPostgrest(error);
  }
  return data?.enabled === true;
}

export async function agentIsOn(svc: SupabaseClient, counselorId: string, kind: AgentKind): Promise<boolean> {
  const { data, error } = await svc.from("agent_settings").select("enabled").eq("counselor_id", counselorId).eq("kind", kind).maybeSingle();
  if (error) throw fromPostgrest(error);
  return data?.enabled === true;
}

export type LastRun = { startedAt: string; finishedAt: string | null; status: "running" | "done" | "partial" | "failed"; message: string | null; drafts: number };

export const DIED_MESSAGE = "Last night's check stopped before it finished. It tries again tonight.";

export async function lastRun(db: SupabaseClient, counselorId: string, kind: AgentKind, now = Date.now()): Promise<LastRun | null> {
  const { data, error } = await db
    .from("agent_runs")
    .select("status, message, drafts, started_at, beat_at, finished_at")
    .eq("counselor_id", counselorId)
    .eq("kind", kind)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw fromPostgrest(error);
  if (!data) return null;
  const died = data.status === "running" && now - Date.parse(data.beat_at as string) > STALE_RUN_MS;
  return {
    startedAt: data.started_at as string,
    finishedAt: (data.finished_at as string | null) ?? null,
    status: died ? "failed" : (data.status as LastRun["status"]),
    message: died ? DIED_MESSAGE : ((data.message as string | null) ?? null),
    drafts: Number(data.drafts ?? 0),
  };
}

/** "Maya Chen (maya@example.com)", as the To line shows it. */
export const recipientText = (r: DraftRecipient): string => `${r.name} (${r.email})`;
