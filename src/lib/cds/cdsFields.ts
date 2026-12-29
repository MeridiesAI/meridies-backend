/**
 * The fixed Common Data Set template (list builder v2, phase 4; spec docs/superpowers/specs/2026-12-15-list-builder-v2.md,
 * "Data pipeline" -> "Common Data Set"). Every number the pipeline reads from a college's CDS is one of these fields;
 * `college_cds.field_key` stores the key. Keys are stored, so add, never rename or reuse. Pure: no I/O.
 *
 *   section  the CDS section it comes from (C1, C9, C11, C12, C21, C22, F1, H2, H2A, I3)
 *   kind     what the number is, which sets the range the import accepts
 *   label    what a reviewer reads in the review file and what the PDF template asks for
 *   xlsx     how the spreadsheet reader finds it: a row whose label text matches every `match` (and no `not`), then the
 *            `index`-th number in that row (negative counts from the end); `minNumbers` guards two-column rows where
 *            a lone number can't tell first-years from all undergraduates (left blank for the reviewer instead).
 */

export const CDS_SECTIONS = ["C1", "C9", "C11", "C12", "C21", "C22", "F1", "H2", "H2A", "I3"] as const;
export type CdsSection = (typeof CDS_SECTIONS)[number];

export type CdsKind = "count" | "pct" | "sat_total" | "sat_section" | "act" | "gpa" | "dollars" | "flag";

export type XlsxRule = { match: RegExp[]; not?: RegExp[]; index: number; minNumbers?: number };

export type CdsField = { section: CdsSection; kind: CdsKind; label: string; xlsx?: XlsxRule };

const r = (match: RegExp[], index = 0, extra: Partial<XlsxRule> = {}): XlsxRule => ({ match, index, ...extra });
const GENDER = [/\bmen\b/i, /women/i, /gender/i];

export const CDS_FIELDS = {
  // ---- C1: first-time, first-year applicants and admits ----
  c1_applied: {
    section: "C1",
    kind: "count",
    label: "C1 total first-time, first-year (degree-seeking) students who applied",
    xlsx: r([/total first-time, first-year/i, /applied/i], 0, { not: GENDER }),
  },
  c1_admitted: {
    section: "C1",
    kind: "count",
    label: "C1 total first-time, first-year (degree-seeking) students who were admitted",
    xlsx: r([/total first-time, first-year/i, /admitted/i], 0, { not: GENDER }),
  },

  // ---- C9: test scores of enrolled first-years (25th / 50th / 75th percentile) ----
  c9_sat_composite_25: { section: "C9", kind: "sat_total", label: "C9 SAT Composite, 25th percentile", xlsx: r([/\bsat composite\b/i], 0, { minNumbers: 3 }) },
  c9_sat_composite_50: { section: "C9", kind: "sat_total", label: "C9 SAT Composite, 50th percentile", xlsx: r([/\bsat composite\b/i], 1, { minNumbers: 3 }) },
  c9_sat_composite_75: { section: "C9", kind: "sat_total", label: "C9 SAT Composite, 75th percentile", xlsx: r([/\bsat composite\b/i], 2, { minNumbers: 3 }) },
  c9_sat_ebrw_25: { section: "C9", kind: "sat_section", label: "C9 SAT Evidence-Based Reading and Writing, 25th percentile", xlsx: r([/\bsat evidence-based reading/i], 0, { minNumbers: 3 }) },
  c9_sat_ebrw_75: { section: "C9", kind: "sat_section", label: "C9 SAT Evidence-Based Reading and Writing, 75th percentile", xlsx: r([/\bsat evidence-based reading/i], 2, { minNumbers: 3 }) },
  c9_sat_math_25: { section: "C9", kind: "sat_section", label: "C9 SAT Math, 25th percentile", xlsx: r([/\bsat math\b/i], 0, { minNumbers: 3 }) },
  c9_sat_math_75: { section: "C9", kind: "sat_section", label: "C9 SAT Math, 75th percentile", xlsx: r([/\bsat math\b/i], 2, { minNumbers: 3 }) },
  c9_act_composite_25: { section: "C9", kind: "act", label: "C9 ACT Composite, 25th percentile", xlsx: r([/\bact composite\b/i], 0, { minNumbers: 3 }) },
  c9_act_composite_50: { section: "C9", kind: "act", label: "C9 ACT Composite, 50th percentile", xlsx: r([/\bact composite\b/i], 1, { minNumbers: 3 }) },
  c9_act_composite_75: { section: "C9", kind: "act", label: "C9 ACT Composite, 75th percentile", xlsx: r([/\bact composite\b/i], 2, { minNumbers: 3 }) },
  c9_pct_submit_sat: { section: "C9", kind: "pct", label: "C9 percent of enrolled first-years submitting SAT scores", xlsx: r([/percent submitting sat/i]) },
  c9_pct_submit_act: { section: "C9", kind: "pct", label: "C9 percent of enrolled first-years submitting ACT scores", xlsx: r([/percent submitting act/i]) },

  // ---- C11: high school GPA distribution (percent of all enrolled first-years; the last column) ----
  c11_pct_gpa_400: { section: "C11", kind: "pct", label: "C11 percent with a high school GPA of 4.0", xlsx: r([/gpa of 4\.0/i], -1) },
  c11_pct_gpa_375: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 3.75 and 3.99", xlsx: r([/3\.75 and 3\.99/i], -1) },
  c11_pct_gpa_350: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 3.50 and 3.74", xlsx: r([/3\.50 and 3\.74/i], -1) },
  c11_pct_gpa_325: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 3.25 and 3.49", xlsx: r([/3\.25 and 3\.49/i], -1) },
  c11_pct_gpa_300: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 3.00 and 3.24", xlsx: r([/3\.00 and 3\.24/i], -1) },
  c11_pct_gpa_250: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 2.50 and 2.99", xlsx: r([/2\.50 and 2\.99/i], -1) },
  c11_pct_gpa_200: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 2.0 and 2.49", xlsx: r([/2\.0 and 2\.49/i], -1) },
  c11_pct_gpa_100: { section: "C11", kind: "pct", label: "C11 percent with a GPA between 1.0 and 1.99", xlsx: r([/1\.0 and 1\.99/i], -1) },
  c11_pct_gpa_below_100: { section: "C11", kind: "pct", label: "C11 percent with a GPA below 1.0", xlsx: r([/below 1\.0/i], -1) },

  // ---- C12: average high school GPA ----
  c12_avg_gpa: { section: "C12", kind: "gpa", label: "C12 average high school GPA of enrolled first-years who submitted a GPA", xlsx: r([/average high school gpa/i]) },
  c12_pct_submit_gpa: { section: "C12", kind: "pct", label: "C12 percent of first-years who submitted a high school GPA", xlsx: r([/percent of total first-time, first-year students who submitted high school gpa/i]) },

  // ---- C21 / C22: early decision and early action ----
  c21_ed_offered: { section: "C21", kind: "flag", label: "C21 does the school offer an early decision plan (1 yes, 0 no)" },
  c21_ed_applied: { section: "C21", kind: "count", label: "C21 number of early decision applications received", xlsx: r([/number of early decision applications/i]) },
  c21_ed_admitted: { section: "C21", kind: "count", label: "C21 number of applicants admitted under early decision", xlsx: r([/number of applicants admitted under early decision/i]) },
  c22_ea_offered: { section: "C22", kind: "flag", label: "C22 does the school offer a nonbinding early action plan (1 yes, 0 no)" },

  // ---- F1: student life (the undergraduates column, or first-years where named) ----
  f1_pct_fraternity_ug: { section: "F1", kind: "pct", label: "F1 percent of undergraduate men who join fraternities", xlsx: r([/men who join fraternities/i], 1, { minNumbers: 2 }) },
  f1_pct_sorority_ug: { section: "F1", kind: "pct", label: "F1 percent of undergraduate women who join sororities", xlsx: r([/women who join sororities/i], 1, { minNumbers: 2 }) },
  f1_pct_housing_fy: { section: "F1", kind: "pct", label: "F1 percent of first-time first-years who live in college-owned, -operated or -affiliated housing", xlsx: r([/live in college-owned/i], 0, { minNumbers: 2 }) },
  f1_pct_housing_ug: { section: "F1", kind: "pct", label: "F1 percent of undergraduates who live in college-owned, -operated or -affiliated housing", xlsx: r([/live in college-owned/i], 1, { minNumbers: 2 }) },

  // ---- H2: need-based aid (column B, full-time undergraduates, unless named first-year) ----
  h2_ft_undergrads: { section: "H2", kind: "count", label: "H2 line a: number of full-time degree-seeking undergraduates (column B)", xlsx: r([/number of degree-seeking undergraduate students/i], 1, { minNumbers: 2 }) },
  h2_pct_need_met_fy: { section: "H2", kind: "pct", label: "H2 line i: average percentage of need met, full-time first-years (column A)", xlsx: r([/percentage of need that was met/i], 0, { minNumbers: 2 }) },
  h2_pct_need_met_ug: { section: "H2", kind: "pct", label: "H2 line i: average percentage of need met, full-time undergraduates (column B)", xlsx: r([/percentage of need that was met/i], 1, { minNumbers: 2 }) },
  h2_avg_package_ug: { section: "H2", kind: "dollars", label: "H2 line j: average financial aid package, full-time undergraduates (column B)", xlsx: r([/average financial aid package/i], 1, { minNumbers: 2 }) },
  h2_avg_need_grant_ug: { section: "H2", kind: "dollars", label: "H2 line k: average need-based scholarship or grant award, full-time undergraduates (column B)", xlsx: r([/average need-based scholarship/i], 1, { minNumbers: 2 }) },

  // ---- H2A: non-need ("merit") aid to students with no need (column B) ----
  h2a_merit_count_ug: {
    section: "H2A",
    kind: "count",
    label: "H2A line n: full-time undergraduates with no financial need awarded institutional non-need-based scholarship or grant aid (column B)",
    xlsx: r([/no financial need/i, /non-need-based scholarship or grant/i], 1, { not: [/athletic scholarship/i, /average dollar/i], minNumbers: 2 }),
  },
  h2a_merit_avg_ug: {
    section: "H2A",
    kind: "dollars",
    label: "H2A line o: average institutional non-need-based scholarship and grant award to the students in line n (column B)",
    xlsx: r([/average dollar amount of institutional non-need-based scholarship/i], 1, { minNumbers: 2 }),
  },

  // ---- I-3: undergraduate class sections by size (CLASS SECTIONS row, not sub-sections) ----
  i3_sections_2_9: { section: "I3", kind: "count", label: "I-3 class sections with 2-9 students", xlsx: r([/class sections/i], 0, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_10_19: { section: "I3", kind: "count", label: "I-3 class sections with 10-19 students", xlsx: r([/class sections/i], 1, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_20_29: { section: "I3", kind: "count", label: "I-3 class sections with 20-29 students", xlsx: r([/class sections/i], 2, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_30_39: { section: "I3", kind: "count", label: "I-3 class sections with 30-39 students", xlsx: r([/class sections/i], 3, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_40_49: { section: "I3", kind: "count", label: "I-3 class sections with 40-49 students", xlsx: r([/class sections/i], 4, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_50_99: { section: "I3", kind: "count", label: "I-3 class sections with 50-99 students", xlsx: r([/class sections/i], 5, { not: [/sub/i], minNumbers: 7 }) },
  i3_sections_100_plus: { section: "I3", kind: "count", label: "I-3 class sections with 100 or more students", xlsx: r([/class sections/i], 6, { not: [/sub/i], minNumbers: 7 }) },
} as const satisfies Record<string, CdsField>;

export type CdsFieldKey = keyof typeof CDS_FIELDS;
export const CDS_FIELD_KEYS = Object.keys(CDS_FIELDS) as CdsFieldKey[];
export const isCdsFieldKey = (k: string): k is CdsFieldKey => Object.prototype.hasOwnProperty.call(CDS_FIELDS, k);

/** The range a value of each kind must fall in (inclusive); anything else is a row error at import. */
export const KIND_RANGE: Readonly<Record<CdsKind, readonly [number, number]>> = {
  count: [0, 2_000_000],
  pct: [0, 100],
  sat_total: [400, 1600],
  sat_section: [200, 800],
  act: [1, 36],
  gpa: [0, 5],
  dollars: [0, 200_000],
  flag: [0, 1],
};

/** Whole numbers only for these kinds. */
export const INTEGER_KINDS: ReadonlySet<CdsKind> = new Set(["count", "sat_total", "sat_section", "flag"]);

/** Null when the value is acceptable for the field, else why not. */
export function fieldProblem(key: CdsFieldKey, value: number): string | null {
  const { kind } = CDS_FIELDS[key];
  const [lo, hi] = KIND_RANGE[kind];
  if (!Number.isFinite(value)) return "not a number";
  if (value < lo || value > hi) return `${value} is outside ${lo}-${hi}`;
  if (INTEGER_KINDS.has(kind) && !Number.isInteger(value)) return `${value} is not a whole number`;
  return null;
}

/** "2024-2025" -> 2024 (the fall the CDS describes); null for anything else. */
export function cdsYearToFall(cdsYear: string): number | null {
  const m = /^(\d{4})-(\d{4})$/.exec(cdsYear.trim());
  if (!m) return null;
  const a = Number(m[1]);
  return Number(m[2]) === a + 1 && a >= 2000 && a <= 2099 ? a : null;
}
