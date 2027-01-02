/**
 * The record behind the Follow-up agent: read fresh at night and again when a Consultant presses send. Only the
 * columns the rules need, scoped to ids the caller already proved are this Consultant's. Every read throws on error:
 * a half-read record is never "nothing to say".
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { alertBlockedReason, loadAlertPrefs, loadSettings } from "../accountability.js";
import { loadFamilyVisibility } from "../familyVisibility.js";
import { normEmail } from "../parentCopy.js";
import { OPEN_COLLEGE, OPEN_TASK, parentIssues, REPEAT_DAYS, type CollegeRow, type Heard, type Issue, type StudentFacts, type TaskRow } from "./followUpRules.js";
import type { DraftRecipient } from "./store.js";

type Row = Record<string, unknown>;
const PAGE = 1000;

function fail(what: string, error: { code?: string }): Error {
  return new Error(`${what} unreadable (${error.code ?? "unknown"})`);
}

/** Every row, past PostgREST's 1,000 a request. `read` must order by something unique. */
async function all(what: string, read: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string } | null }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await read(from, from + PAGE - 1);
    if (error) throw fail(what, error);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/** The Consultant's own active students, among `ids` when given. */
export async function activeStudents(svc: SupabaseClient, counselorId: string, ids?: string[]): Promise<Row[]> {
  return all("roster", (a, b) => {
    let q = svc.from("profiles").select("id, full_name, email, created_at, last_active_at").eq("counselor_id", counselorId).eq("role", "student").is("archived_at", null);
    if (ids) q = q.in("id", ids);
    return q.order("id").range(a, b);
  });
}

/** Facts for up to a few dozen students (the caller chunks). */
export async function loadFacts(svc: SupabaseClient, students: Row[]): Promise<StudentFacts[]> {
  const ids = students.map((s) => String(s.id));
  if (!ids.length) return [];
  const [tasks, colleges, handed, events, alumni] = await Promise.all([
    all("tasks", (a, b) =>
      svc.from("deliverables").select("id, student_id, title, kind, status, due_date, source, visible_to_student, created_at, student_college_id").in("student_id", ids).in("status", [...OPEN_TASK]).order("id").range(a, b)),
    all("colleges", (a, b) =>
      svc.from("student_colleges").select("id, student_id, name, deadline, custom_deadline, status").in("student_id", ids).in("status", [...OPEN_COLLEGE]).order("id").range(a, b)),
    all("hand-ins", (a, b) =>
      svc.from("deliverable_documents").select("student_id, deliverable_id").in("student_id", ids).eq("role", "submission").order("deliverable_id").order("document_id").range(a, b)),
    svc.rpc("student_last_progress", { p_students: ids }),
    // A past student isn't chased, whether or not they were archived.
    all("past students", (a, b) => svc.from("alumni_records").select("student_id").in("student_id", ids).order("student_id").range(a, b)),
  ]);
  if (events.error) throw fail("activity", events.error);
  const last = new Map(((events.data ?? []) as Row[]).map((r) => [String(r.student_id), (r.last_event_at as string | null) ?? null]));
  const past = new Set(alumni.map((r) => String(r.student_id)));
  return students
    .filter((s) => !past.has(String(s.id)))
    .map((s) => {
      const id = String(s.id);
      const mine = (rows: Row[]) => rows.filter((r) => String(r.student_id) === id);
      return {
        id,
        fullName: (s.full_name as string | null) ?? null,
        email: normEmail(s.email as string | null),
        createdAt: String(s.created_at),
        lastActiveAt: (s.last_active_at as string | null) ?? null,
        lastEventAt: last.get(id) ?? null,
        tasks: mine(tasks) as unknown as TaskRow[],
        colleges: mine(colleges) as unknown as CollegeRow[],
        handedIn: new Set(mine(handed).map((r) => String(r.deliverable_id))),
      };
    });
}

/**
 * What the student and the family already heard in the last REPEAT_DAYS days: the due-tomorrow reminders and task
 * emails, parent alerts, messages from Communication, and this agent's own drafts (sent or dismissed). A Consultant
 * who was just told the student has gone quiet isn't handed a message about it the same week.
 */
export async function loadHeard(svc: SupabaseClient, studentIds: string[], now: Date): Promise<Map<string, { student: Heard; parents: Heard }>> {
  const since = new Date(now.getTime() - REPEAT_DAYS * 86_400_000).toISOString();
  const [deliveries, messages, drafts, quiet, alerts] = await Promise.all([
    all("deliveries", (a, b) =>
      svc.from("message_deliveries").select("student_id, recipient_kind, deliverable_id").in("student_id", studentIds).not("deliverable_id", "is", null)
        .in("recipient_kind", ["student", "guardian"]).in("status", ["queued", "sent", "delivered"]).gte("created_at", since).order("id").range(a, b)),
    all("messages", (a, b) =>
      svc.from("student_messages").select("student_id, audience, subject, body").in("student_id", studentIds).in("status", ["scheduled", "queued", "sent"]).gte("created_at", since).order("id").range(a, b)),
    all("drafts", (a, b) =>
      svc.from("agent_drafts").select("student_id, audience, issues").in("student_id", studentIds).in("status", ["approved", "dismissed"]).gte("decided_at", since).order("id").range(a, b)),
    all("inactivity alerts", (a, b) => svc.from("student_inactivity_alerts").select("student_id, last_activity_at").in("student_id", studentIds).gte("created_at", since).order("student_id").order("last_activity_at").range(a, b)),
    all("parent alerts", (a, b) =>
      svc.from("parent_alerts").select("student_id, subject, body, copy_student, guardian_id").in("student_id", studentIds).in("status", ["sent", "queued", "scheduled"]).gte("created_at", since).order("id").range(a, b)),
  ]);
  const out = new Map<string, { student: Heard; parents: Heard }>();
  for (const id of studentIds) {
    const mine = (rows: Row[]) => rows.filter((r) => String(r.student_id) === id);
    const keysOf = (rows: Row[]) => rows.flatMap((r) => ((r.issues as Issue[] | null) ?? []).map((i) => i.key));
    const textOf = (r: Row) => `${String(r.subject ?? "")}\n${String(r.body ?? "")}`;
    const d = mine(deliveries), m = mine(messages), a = mine(alerts), dr = mine(drafts);
    out.set(id, {
      student: {
        keys: new Set([
          ...d.filter((r) => r.recipient_kind === "student").map((r) => `task:${String(r.deliverable_id)}`),
          ...keysOf(dr.filter((r) => r.audience === "student")),
          ...(mine(quiet).length ? ["quiet"] : []),
        ]),
        texts: [...m.filter((r) => r.audience === "student").map(textOf), ...a.filter((r) => r.copy_student === true).map(textOf)],
      },
      parents: {
        keys: new Set([...d.filter((r) => r.recipient_kind === "guardian").map((r) => `task:${String(r.deliverable_id)}`), ...keysOf(dr.filter((r) => r.audience === "parents"))]),
        texts: [...m.filter((r) => r.audience === "parent").map(textOf), ...a.map(textOf)],
      },
    });
  }
  return out;
}

/**
 * Who a parents' draft would reach and what it may say, or why there is none: the same gates as a parent alert (the
 * student's switch, each guardian's own, the days between alerts) and the family's "what the parents receive".
 */
export async function parentsPlan(
  svc: SupabaseClient,
  counselorId: string,
  studentId: string,
  issues: Issue[]
): Promise<{ recipients: DraftRecipient[]; issues: Issue[]; blocked: string | null }> {
  const none = (blocked: string) => ({ recipients: [], issues: [], blocked });
  const prefs = await loadAlertPrefs({ db: svc }, studentId);
  if (!prefs.copy_parents) return none("Messages to the parents are switched off for this student");
  const { visibility } = await loadFamilyVisibility(svc, studentId);
  const may = parentIssues(issues, visibility);
  if (issues.some((i) => i.kind === "overdue") && !may.length) return none("This student's settings keep that from the parents");
  const settings = await loadSettings({ db: svc }, counselorId, studentId);
  const throttled = await alertBlockedReason({ db: svc }, studentId, settings, { ignoreQuietHours: true });
  if (throttled) return none(throttled);
  const { data, error } = await svc
    .from("guardians")
    .select("id, full_name, email, is_primary, created_at")
    .eq("student_id", studentId)
    .eq("alerts_enabled", true)
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: true });
  if (error) throw fail("family", error);
  const recipients = ((data ?? []) as Row[])
    .filter((g) => normEmail(g.email as string | null))
    .map((g) => ({ kind: "guardian" as const, id: String(g.id), name: String(g.full_name), email: String(g.email).trim() }));
  if (!recipients.length) return none("No parent on file with an email address who receives messages");
  return { recipients, issues: may, blocked: null };
}

export function studentRecipient(f: StudentFacts): DraftRecipient | null {
  return f.email ? { kind: "student", id: f.id, name: f.fullName?.trim() || "Student", email: f.email } : null;
}
