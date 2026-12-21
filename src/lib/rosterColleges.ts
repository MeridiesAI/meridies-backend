/**
 * Which colleges a roster's lists point at, most-listed first. One place for
 * the rule, so the Colleges tab, the Events Hub's recommendations and the
 * events discovery job agree.
 *
 * A list row a counselor typed by hand has no college_id; its name is matched
 * in Postgres (`match_college_names`: exact name or alias, then close
 * spelling). A school counts once per student, however many rows they have.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;

export type ListRow = { student_id: unknown; college_id: unknown; name: unknown };

/** college id -> the students who list it. */
export async function collegesOnLists(db: SupabaseClient, rows: ListRow[]): Promise<Map<string, Set<string>>> {
  const typed = [...new Set(rows.filter((r) => !r.college_id && r.name).map((r) => String(r.name)))].slice(0, 500);
  const byName = new Map<string, string>();
  if (typed.length) {
    const { data, error } = await db.rpc("match_college_names", { p_names: typed });
    if (error) throw new Error(`match_college_names: ${error.message}`);
    for (const m of (data ?? []) as Row[]) if (m.college_id) byName.set(String(m.name).toLowerCase(), String(m.college_id));
  }

  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const cid = (r.college_id as string | null) ?? byName.get(String(r.name ?? "").toLowerCase()) ?? null;
    if (!cid) continue;
    const students = out.get(cid) ?? new Set<string>();
    students.add(String(r.student_id));
    out.set(cid, students);
  }
  return out;
}

/** The ids, most students first. Ties keep a stable order by id. */
export function rankColleges(byCollege: Map<string, Set<string>>, max = Infinity): string[] {
  return [...byCollege.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([id]) => id);
}

/** List rows for these students, 200 ids a query. */
export async function listRowsFor(db: SupabaseClient, studentIds: string[]): Promise<ListRow[]> {
  const rows: ListRow[] = [];
  for (let i = 0; i < studentIds.length; i += 200) {
    const { data, error } = await db
      .from("student_colleges")
      .select("student_id, college_id, name")
      .in("student_id", studentIds.slice(i, i + 200))
      .limit(5000);
    if (error) throw new Error(`student_colleges: ${error.message}`);
    rows.push(...((data ?? []) as ListRow[]));
  }
  return rows;
}

/** Below this many undergraduates a college isn't added by `wellKnownColleges` (it is still read when a student lists it). */
export const TOP_UP_MIN_UNDERGRADS = 800;
const TOP_UP_PAGE = 500;

/**
 * Colleges to read when students' lists name fewer than a job asks for: bachelor's colleges, public or nonprofit,
 * that publish an admit rate (a health sciences center doesn't), highest graduation rate first (College Scorecard's,
 * `college_stats`), ties by id. A stand-in for "well known": no ranking is licensed. `skip` are ids already picked.
 */
export async function wellKnownColleges(svc: SupabaseClient, max: number, skip: ReadonlySet<string> = new Set()): Promise<RosterCollege[]> {
  const out: RosterCollege[] = [];
  for (let from = 0; out.length < max; from += TOP_UP_PAGE) {
    const { data, error } = await svc
      .from("college_stats")
      .select("college_id, colleges!inner(id, name, website)")
      .eq("predominant_degree", 3)
      .in("control", ["public", "private"])
      .gte("undergrad_enrollment", TOP_UP_MIN_UNDERGRADS)
      .not("admit_rate", "is", null)
      .not("grad_rate", "is", null)
      .not("colleges.website", "is", null)
      .order("grad_rate", { ascending: false })
      .order("college_id")
      .range(from, from + TOP_UP_PAGE - 1);
    if (error) throw new Error(`college_stats: ${error.message}`);
    const rows = (data ?? []) as Row[];
    for (const r of rows) {
      const c = r.colleges as Row;
      const id = String(c.id);
      if (skip.has(id) || out.length >= max) continue;
      out.push({ id, name: String(c.name), website: (c.website as string | null) ?? null });
    }
    if (rows.length < TOP_UP_PAGE) break;
  }
  return out;
}

export type RosterCollege = { id: string; name: string; website: string | null };

/**
 * The colleges most listed across every roster (students who have a counselor), most students first, with the
 * website a job reads them from. Used by the events discovery job and the college features ingest. Reads up to
 * 20,000 students; `svc` is the service client of a job that acts for no one.
 */
export async function topRosterColleges(svc: SupabaseClient, max: number): Promise<RosterCollege[]> {
  const studentIds: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await svc
      .from("profiles")
      .select("id")
      .eq("role", "student")
      .not("counselor_id", "is", null)
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(`profiles: ${error.message}`);
    studentIds.push(...((data ?? []) as Row[]).map((r) => String(r.id)));
    if (!data || data.length < 1000 || studentIds.length >= 20_000) break;
  }
  const rows: ListRow[] = await listRowsFor(svc, studentIds);
  const ids = rankColleges(await collegesOnLists(svc, rows), max);
  if (!ids.length) return [];
  const { data, error } = await svc.from("colleges").select("id, name, website").in("id", ids);
  if (error) throw new Error(`colleges: ${error.message}`);
  const byId = new Map(((data ?? []) as Row[]).map((r) => [String(r.id), r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is Row => Boolean(r))
    .map((r) => ({ id: String(r.id), name: String(r.name), website: (r.website as string | null) ?? null }));
}
