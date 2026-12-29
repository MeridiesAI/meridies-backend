/**
 * Importing a reviewed CDS file (scripts/ingest/cds-import.ts). Idempotent: running the same file twice changes
 * nothing the second time.
 *
 *   college_cds             the file's `ok` rows, upserted on (college, year, field). A field the database has for that
 *                           college and year but the file doesn't (dropped or no longer `ok`) is deleted, so a
 *                           correction takes effect.
 *   college_feature_values  the attributes derived from each college's NEWEST year in the file (lib/cds/cdsDerive.ts),
 *                           source_type 'cds' only. Skipped for a college whose stored CDS attributes are from a newer
 *                           year than the file's. A derived attribute the newer CDS no longer supports is deleted
 *                           (its 'cds' row only). Never college_core_features, never another source's row.
 *
 * Colleges are found by IPEDS unitid (college_stats.unitid), never by name; an unknown unitid stops the import.
 * `planCdsImport` is pure; `loadImportState` and `applyCdsPlan` do the I/O on a service-role client.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { cdsYearToFall, type CdsFieldKey } from "./cdsFields.js";
import { CDS_DERIVED_KEYS, cdsWarnings, deriveCds, type CdsDerivedKey } from "./cdsDerive.js";
import type { Method, ReviewRow } from "./cdsReview.js";

export type CdsDbRow = {
  collegeId: string;
  unitid: number;
  sourceYear: number;
  section: string;
  fieldKey: string;
  value: number;
  method: Method;
  quote: string | null;
  sourceUrl: string;
};

export type FeatureDbRow = {
  collegeId: string;
  featureKey: string;
  sourceYear: number | null;
  value: number | null;
  raw: number | null;
  quote: string | null;
  sourceUrl: string | null;
};

export type ImportState = {
  collegeByUnitid: ReadonlyMap<number, string>;
  cds: readonly CdsDbRow[];
  features: readonly FeatureDbRow[];
};

export type CdsPlan = {
  cdsInserts: CdsDbRow[];
  cdsUpdates: { before: CdsDbRow; after: CdsDbRow }[];
  cdsDeletes: CdsDbRow[];
  featureUpserts: { before: FeatureDbRow | null; after: FeatureDbRow }[];
  featureDeletes: FeatureDbRow[];
  notes: string[];
  warnings: string[];
  errors: string[];
};

const same = (a: number | null, b: number | null) => (a == null || b == null ? a === b : Math.abs(a - b) < 1e-9);

export function planCdsImport(rows: readonly ReviewRow[], state: ImportState): CdsPlan {
  const plan: CdsPlan = { cdsInserts: [], cdsUpdates: [], cdsDeletes: [], featureUpserts: [], featureDeletes: [], notes: [], warnings: [], errors: [] };
  const ok = rows.filter((r) => r.status === "ok" && r.value != null);

  // Groups: one per (college, year).
  type Group = { collegeId: string; unitid: number; cdsYear: string; fall: number; rows: ReviewRow[] };
  const groups = new Map<string, Group>();
  for (const r of ok) {
    const collegeId = state.collegeByUnitid.get(r.unitid);
    const fall = cdsYearToFall(r.cdsYear);
    if (!collegeId) {
      if (!plan.errors.some((e) => e.includes(`unitid ${r.unitid} `))) plan.errors.push(`unitid ${r.unitid} is not in the catalog (college_stats)`);
      continue;
    }
    if (fall == null) continue;
    const k = `${collegeId}|${fall}`;
    const g = groups.get(k) ?? { collegeId, unitid: r.unitid, cdsYear: r.cdsYear, fall, rows: [] };
    g.rows.push(r);
    groups.set(k, g);
  }
  if (plan.errors.length) return plan;

  // ---- college_cds ----
  const existingCds = new Map<string, CdsDbRow[]>();
  for (const e of state.cds) {
    const k = `${e.collegeId}|${e.sourceYear}`;
    existingCds.set(k, [...(existingCds.get(k) ?? []), e]);
  }
  for (const [k, g] of groups) {
    const have = new Map((existingCds.get(k) ?? []).map((e) => [e.fieldKey, e]));
    const want = new Set<string>();
    for (const r of g.rows) {
      want.add(r.field);
      const after: CdsDbRow = {
        collegeId: g.collegeId,
        unitid: g.unitid,
        sourceYear: g.fall,
        section: r.section,
        fieldKey: r.field,
        value: r.value as number,
        method: r.method,
        quote: r.quote || null,
        sourceUrl: r.sourceUrl,
      };
      const before = have.get(r.field);
      if (!before) plan.cdsInserts.push(after);
      else if (!same(before.value, after.value) || before.quote !== after.quote || before.sourceUrl !== after.sourceUrl || before.method !== after.method || before.section !== after.section)
        plan.cdsUpdates.push({ before, after });
    }
    for (const [field, e] of have) if (!want.has(field)) plan.cdsDeletes.push(e);
  }

  // ---- college_feature_values (source_type 'cds') from each college's newest year in the file ----
  const newest = new Map<string, Group>();
  for (const g of groups.values()) {
    const cur = newest.get(g.collegeId);
    if (!cur || g.fall > cur.fall) newest.set(g.collegeId, g);
  }
  const existingFeatures = new Map<string, FeatureDbRow[]>();
  for (const f of state.features) existingFeatures.set(f.collegeId, [...(existingFeatures.get(f.collegeId) ?? []), f]);
  const derivedKeys = new Set<string>(CDS_DERIVED_KEYS);
  for (const g of newest.values()) {
    const nums: Partial<Record<CdsFieldKey, number>> = {};
    for (const r of g.rows) nums[r.field] = r.value as number;
    for (const w of cdsWarnings(nums)) plan.warnings.push(`unitid ${g.unitid} ${g.cdsYear}: ${w}`);
    const have = (existingFeatures.get(g.collegeId) ?? []).filter((f) => derivedKeys.has(f.featureKey));
    const newerYear = have.reduce((m, f) => Math.max(m, f.sourceYear ?? -Infinity), -Infinity);
    if (newerYear > g.fall) {
      plan.notes.push(`unitid ${g.unitid}: attributes kept from CDS ${newerYear}, newer than ${g.cdsYear}`);
      continue;
    }
    const url = g.rows[0]!.sourceUrl;
    const byKey = new Map(have.map((f) => [f.featureKey, f]));
    const derived = deriveCds(nums, g.cdsYear);
    const wrote = new Set<CdsDerivedKey>();
    for (const d of derived) {
      wrote.add(d.featureKey);
      const after: FeatureDbRow = { collegeId: g.collegeId, featureKey: d.featureKey, sourceYear: g.fall, value: d.value, raw: d.raw, quote: d.quote, sourceUrl: url };
      const before = byKey.get(d.featureKey) ?? null;
      if (!before || !same(before.value, after.value) || !same(before.raw, after.raw) || before.sourceYear !== after.sourceYear || before.quote !== after.quote || before.sourceUrl !== after.sourceUrl)
        plan.featureUpserts.push({ before, after });
    }
    for (const f of have) if (!wrote.has(f.featureKey as CdsDerivedKey)) plan.featureDeletes.push(f);
  }
  return plan;
}

export const planIsEmpty = (p: CdsPlan) => !p.cdsInserts.length && !p.cdsUpdates.length && !p.cdsDeletes.length && !p.featureUpserts.length && !p.featureDeletes.length;

/** Human-readable lines of what the plan changes (the dry run prints these). */
export function describePlan(p: CdsPlan, unitidOf: (collegeId: string) => number | string): string[] {
  const lines: string[] = [];
  for (const r of p.cdsInserts) lines.push(`+ college_cds ${r.unitid} ${r.sourceYear} ${r.fieldKey} = ${r.value}`);
  for (const { before, after } of p.cdsUpdates) lines.push(`~ college_cds ${after.unitid} ${after.sourceYear} ${after.fieldKey}: ${before.value} -> ${after.value}`);
  for (const r of p.cdsDeletes) lines.push(`- college_cds ${r.unitid} ${r.sourceYear} ${r.fieldKey} (was ${r.value})`);
  for (const { before, after } of p.featureUpserts)
    lines.push(`${before ? "~" : "+"} college_feature_values[cds] ${unitidOf(after.collegeId)} ${after.featureKey} = ${after.value} (raw ${after.raw}, ${after.sourceYear})${before ? ` was ${before.value} (raw ${before.raw}, ${before.sourceYear})` : ""}`);
  for (const f of p.featureDeletes) lines.push(`- college_feature_values[cds] ${unitidOf(f.collegeId)} ${f.featureKey} (was ${f.value})`);
  return lines;
}

// ---- I/O ----

type Db = Pick<SupabaseClient, "from">;
type Row = Record<string, unknown>;
const CHUNK = 100;
const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** What the database holds for the file's colleges (service role). Throws on any read error. */
export async function loadImportState(db: Db, rows: readonly ReviewRow[]): Promise<ImportState> {
  const unitids = [...new Set(rows.filter((r) => r.status === "ok").map((r) => r.unitid))];
  const years = [...new Set(rows.map((r) => cdsYearToFall(r.cdsYear)).filter((y): y is number => y != null))];
  const collegeByUnitid = new Map<number, string>();
  for (const part of chunks(unitids, CHUNK)) {
    const { data, error } = await db.from("college_stats").select("college_id, unitid").in("unitid", part);
    if (error) throw new Error(`college_stats: ${error.message}`);
    for (const r of (data ?? []) as Row[]) collegeByUnitid.set(Number(r.unitid), String(r.college_id));
  }
  const ids = [...new Set(collegeByUnitid.values())];
  const cds: CdsDbRow[] = [];
  const features: FeatureDbRow[] = [];
  for (const part of chunks(ids, 10)) {
    if (years.length) {
      const { data, error } = await db
        .from("college_cds")
        .select("college_id, unitid, source_year, section, field_key, value, method, quote, source_url")
        .in("college_id", part)
        .in("source_year", years)
        .limit(5000);
      if (error) throw new Error(`college_cds: ${error.message}`);
      for (const r of (data ?? []) as Row[])
        cds.push({
          collegeId: String(r.college_id),
          unitid: Number(r.unitid),
          sourceYear: Number(r.source_year),
          section: String(r.section),
          fieldKey: String(r.field_key),
          value: Number(r.value),
          method: r.method as Method,
          quote: r.quote == null ? null : String(r.quote),
          sourceUrl: String(r.source_url),
        });
    }
    const { data, error } = await db
      .from("college_feature_values")
      .select("college_id, feature_key, source_year, value, raw, quote, source_url")
      .in("college_id", part)
      .eq("source_type", "cds")
      .in("feature_key", [...CDS_DERIVED_KEYS])
      .limit(5000);
    if (error) throw new Error(`college_feature_values: ${error.message}`);
    for (const r of (data ?? []) as Row[])
      features.push({
        collegeId: String(r.college_id),
        featureKey: String(r.feature_key),
        sourceYear: num(r.source_year),
        value: num(r.value),
        raw: num(r.raw),
        quote: r.quote == null ? null : String(r.quote),
        sourceUrl: r.source_url == null ? null : String(r.source_url),
      });
  }
  return { collegeByUnitid, cds, features };
}

/** Writes the plan (service role). Upserts first, then deletes; each step throws on error so a rerun finishes it. */
export async function applyCdsPlan(db: Db, p: CdsPlan, now = new Date().toISOString()): Promise<void> {
  const cdsRows = [...p.cdsInserts, ...p.cdsUpdates.map((u) => u.after)].map((r) => ({
    college_id: r.collegeId,
    unitid: r.unitid,
    source_year: r.sourceYear,
    section: r.section,
    field_key: r.fieldKey,
    value: r.value,
    method: r.method,
    quote: r.quote,
    source_url: r.sourceUrl,
    imported_at: now,
  }));
  for (const part of chunks(cdsRows, 500)) {
    const { error } = await db.from("college_cds").upsert(part, { onConflict: "college_id,source_year,field_key" });
    if (error) throw new Error(`college_cds upsert: ${error.message}`);
  }
  const featureRows = p.featureUpserts.map(({ after: f }) => ({
    college_id: f.collegeId,
    feature_key: f.featureKey,
    source_type: "cds",
    source_year: f.sourceYear,
    value: f.value,
    raw: f.raw,
    quote: f.quote,
    source_url: f.sourceUrl,
    extracted_at: now,
  }));
  for (const part of chunks(featureRows, 500)) {
    const { error } = await db.from("college_feature_values").upsert(part, { onConflict: "college_id,feature_key,source_type" });
    if (error) throw new Error(`college_feature_values upsert: ${error.message}`);
  }
  const cdsGone = new Map<string, { collegeId: string; year: number; fields: string[] }>();
  for (const r of p.cdsDeletes) {
    const k = `${r.collegeId}|${r.sourceYear}`;
    const g = cdsGone.get(k) ?? { collegeId: r.collegeId, year: r.sourceYear, fields: [] };
    g.fields.push(r.fieldKey);
    cdsGone.set(k, g);
  }
  for (const g of cdsGone.values()) {
    const { error } = await db.from("college_cds").delete().eq("college_id", g.collegeId).eq("source_year", g.year).in("field_key", g.fields);
    if (error) throw new Error(`college_cds delete: ${error.message}`);
  }
  const featGone = new Map<string, string[]>();
  for (const f of p.featureDeletes) featGone.set(f.collegeId, [...(featGone.get(f.collegeId) ?? []), f.featureKey]);
  for (const [collegeId, keys] of featGone) {
    const { error } = await db.from("college_feature_values").delete().eq("college_id", collegeId).eq("source_type", "cds").in("feature_key", keys);
    if (error) throw new Error(`college_feature_values delete: ${error.message}`);
  }
}
