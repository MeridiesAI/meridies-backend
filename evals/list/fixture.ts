/**
 * The eval's synthetic college catalog: 60 generated schools plus 14 hand-written edge cases (74 in all). Nothing here
 * is a real college or a real student; the names are made up. Fully deterministic: a fixed-seed generator, so every run
 * (and CI) sees the same numbers.
 *
 * Each school carries what the v2 pipeline reads in production, in the shapes the loaders produce:
 *   list   the ListSchool the candidates query builds (admit %, SAT/GPA middles, size, setting, test policy, location,
 *          need rating, diversity, v1 field areas)
 *   stats  college_stats (control, average and per-income net price, graduation, retention)
 *   programs  bachelor's programs by 4-digit CIP group (degrees awarded, median earnings; earnings hidden = null), and
 *          the total degrees; `programs: null` = the school has no program data at all (unknown, never "offers none")
 *   core   the ten core feature values (0-1, missing = unknown)
 *
 * To add a school: append to EDGE_SCHOOLS (or change GENERATED_COUNT). Keep ids stable: personas and checks name some.
 */

import type { ListSchool } from "../../src/lib/collegesV10.js";
import { CORE_FEATURE_KEYS, type CoreFeatureKey } from "../../src/lib/listContract.js";
import type { FeatureValues } from "../../src/lib/listMatch.js";

export type Program = { awards: number; earnings: number | null };

export type FixtureSchool = {
  list: ListSchool;
  control: "public" | "private";
  avgNetPrice: number | null;
  /** By Scorecard band key (NET_PRICE_BANDS), dollars. */
  netPriceByIncome: Record<string, number>;
  /** 0-1. */
  gradRate: number | null;
  retention: number | null;
  /** null = no program data (unknown). Otherwise every bachelor's program the school has. */
  programs: Record<string, Program> | null;
  /**
   * IPEDS completions (college_completions): first-major bachelor's degrees by 6-digit CIP code (no dot), newest year.
   * Absent or null = no completions rows (unknown: the 4-digit match decides, as before the data was loaded).
   */
  completions?: Record<string, number> | null;
  core: FeatureValues;
  /** college_feature_values beyond the core features (CDS aid, official athletics / safety / airport), missing = unknown. */
  features: Record<string, number>;
  studentFacultyRatio: number | null;
  /**
   * Optional reviewed Common Data Set odds inputs (college_feature_values source 'cds', lib/cds/cdsDerive.ts), as the
   * loader reads them (lib/listV2Load.ts loadCdsOddsOverrides): the CDS's fall and its admit rate (percent) / SAT middle
   * / GPA middle, and the fall of the official row each is compared with (absent = lib/cds/cdsOdds.ts OFFICIAL_ODDS_FALL).
   * v2 only: v1 never reads them.
   */
  cds?: { year: number; admit?: number; satMid?: number; gpaMid?: number; officialYear?: number };
  /** What makes a hand-written edge school interesting (shown in the report). */
  note?: string;
};

// ---- deterministic randomness ----

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(20261228);
const between = (lo: number, hi: number) => lo + (hi - lo) * rand();
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const chance = (p: number) => rand() < p;
const round = (v: number, step: number) => Math.round(v / step) * step;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---- geography (synthetic: a school's state is from its region, its point is near the region's hub) ----

export const REGIONS = {
  northeast: { hub: { lat: 42.36, lng: -71.06, label: "Boston, MA" }, states: ["MA", "NY", "CT", "PA", "NH", "VT", "RI"] },
  southeast: { hub: { lat: 33.75, lng: -84.39, label: "Atlanta, GA" }, states: ["GA", "NC", "FL", "VA", "TN", "SC"] },
  midwest: { hub: { lat: 41.88, lng: -87.63, label: "Chicago, IL" }, states: ["IL", "OH", "MI", "WI", "MN", "IN"] },
  southcentral: { hub: { lat: 30.27, lng: -97.74, label: "Austin, TX" }, states: ["TX", "OK", "LA"] },
  mountain: { hub: { lat: 39.74, lng: -104.99, label: "Denver, CO" }, states: ["CO", "UT", "AZ", "NM"] },
  west: { hub: { lat: 37.77, lng: -122.42, label: "San Francisco, CA" }, states: ["CA", "OR", "WA"] },
} as const;
export type RegionKey = keyof typeof REGIONS;
const REGION_KEYS = Object.keys(REGIONS) as RegionKey[];

// ---- programs (4-digit CIP groups) ----

/** Base median earnings by group (dollars, four years out); a school's selectivity moves it. */
const EARNINGS: Record<string, number> = {
  "1107": 88000, "1101": 70000, "1409": 92000, "1419": 76000, "1410": 80000, "1405": 68000, "1407": 78000,
  "2601": 44000, "2602": 50000, "2613": 40000, "4005": 48000, "4008": 56000, "2701": 60000, "2705": 66000,
  "4506": 64000, "4510": 46000, "4201": 38000, "5202": 56000, "5208": 66000, "5203": 58000,
  "2301": 38000, "5401": 40000, "3801": 42000, "0901": 42000, "0904": 38000,
  "5007": 32000, "5009": 30000, "5005": 29000, "5006": 34000, "5004": 40000,
  "5138": 72000, "5122": 46000, "3105": 40000, "0301": 44000, "3070": 82000,
};

const CORE_ACADEMIC = ["2601", "4005", "2701", "4201", "2301", "5401", "4506", "4510"];
const PROFILES: Record<string, { groups: readonly string[]; extra: readonly string[] }> = {
  liberalArts: { groups: [...CORE_ACADEMIC, "3801", "5007", "5009", "4008"], extra: ["5005", "0901", "0301", "2602", "1107", "2613", "5006"] },
  engineering: { groups: ["1107", "1419", "1410", "2701", "4008", "4005"], extra: ["1405", "1407", "1409", "3070", "2705", "5202"] },
  comprehensive: { groups: [...CORE_ACADEMIC, "1107", "5202", "5208", "0901"], extra: ["1419", "1410", "5138", "3105", "5203", "0904", "5007", "5005", "2602", "0301", "5122", "1101", "2613", "3070"] },
  arts: { groups: ["5007", "5009", "5005", "5006", "5004"], extra: ["2301", "0901"] },
  health: { groups: ["5138", "5122", "2601", "3105", "4201"], extra: ["4005", "5202", "2602"] },
};

/** v1's field areas (list.field_areas) from a school's programs. */
const FIELD_OF: Record<string, string> = {
  "11": "Computer Science", "14": "Engineering", "26": "Sciences", "40": "Sciences", "27": "Mathematics", "45": "Economics",
  "42": "Sciences", "52": "Business", "23": "Humanities", "54": "Humanities", "38": "Humanities", "09": "Humanities",
  "50": "Arts", "51": "Nursing", "31": "Sciences", "03": "Sciences", "30": "Computer Science",
};
function fieldsFor(groups: string[]): string[] {
  const out = new Set<string>();
  for (const g of groups) {
    if (g === "5122") out.add("Public Health");
    else if (g === "4506") out.add("Economics");
    else if (FIELD_OF[g.slice(0, 2)]) out.add(FIELD_OF[g.slice(0, 2)]!);
  }
  return [...out].sort();
}

// ---- names ----

const NAME_A = ["Alder", "Birch", "Cedar", "Dunmore", "Elmwood", "Fairhaven", "Glenrock", "Harlow", "Ironvale", "Juniper", "Kestrel", "Larkspur", "Maplecrest", "Northgate", "Oakridge", "Pinehurst", "Quarry", "Ravenwood", "Stonebridge", "Thornfield", "Upland", "Valemont", "Westbury", "Yarrow", "Ashford", "Brightwater", "Copperfield", "Driftwood", "Eastmere", "Foxhollow"];
const NAME_B = ["College", "University", "Institute", "State University", "Polytechnic"];

const SETTINGS = ["Rural", "Small city", "Major city", "Suburban", "College town"] as const;

// ---- the generator ----

export const GENERATED_COUNT = 60;

/**
 * The 17-parameter path's extra values. Their own fixed-seed generator per school, so adding them changed none of the
 * numbers above (the original fixture's random sequence is untouched).
 */
function extras(i: number, admit: number, undergrads: number, control: string): Pick<FixtureSchool, "features" | "studentFacultyRatio"> {
  const r = mulberry32(9_000 + i);
  const f: Record<string, number> = {};
  const r2 = (v: number) => Math.round(v * 100) / 100;
  // CDS for about half the schools (the 50-100 college first pass), more of the selective ones.
  if (r() < (admit < 40 ? 0.8 : 0.4)) {
    f.pct_need_met = r2(clamp(control === "private" && admit < 25 ? 0.95 + r() * 0.05 : 0.45 + r() * 0.4, 0, 1));
    if (r() < 0.8) f.merit_share = r2(admit < 15 ? r() * 0.05 : 0.1 + r() * 0.4);
    if (r() < 0.7) f.merit_avg_award = r2(admit < 15 ? r() * 0.1 : 0.15 + r() * 0.5);
  }
  if (r() < 0.9) f.athletics_division = undergrads > 15000 ? (r() < 0.7 ? 1 : 0.85) : undergrads > 5000 ? (r() < 0.5 ? 0.5 : 0.75) : 0.3;
  if (r() < 0.85) f.campus_safety = r2(r());
  if (r() < 0.95) f.airport_access = r2(r());
  const ratio = undergrads < 3000 ? 8 + Math.round(r() * 6) : 12 + Math.round(r() * 10);
  return { features: f, studentFacultyRatio: r() < 0.93 ? ratio : null };
}

function core(undergrads: number, admit: number, profile: string): FeatureValues {
  const out: FeatureValues = {};
  const small = undergrads < 3000;
  const base: Record<CoreFeatureKey, number> = {
    small_classes: small ? between(0.7, 0.98) : undergrads > 20000 ? between(0.1, 0.4) : between(0.35, 0.75),
    undergrad_research: clamp(1 - admit / 110 + between(-0.15, 0.15), 0.05, 0.98),
    coop_internships: profile === "engineering" || profile === "health" ? between(0.6, 0.95) : between(0.2, 0.8),
    honors_program: small ? between(0, 0.4) : between(0.4, 0.95),
    study_abroad: profile === "liberalArts" ? between(0.6, 0.95) : between(0.2, 0.8),
    curriculum_flexibility: between(0.1, 0.9),
    greek_life: undergrads > 10000 ? between(0.3, 0.9) : between(0, 0.5),
    athletics_culture: undergrads > 15000 ? between(0.5, 0.98) : between(0.05, 0.5),
    preprofessional: profile === "engineering" || profile === "health" ? between(0.6, 0.95) : between(0.2, 0.7),
    residential: small ? between(0.7, 0.98) : between(0.2, 0.7),
  };
  for (const k of CORE_FEATURE_KEYS) if (chance(0.75)) out[k] = Math.round(base[k] * 100) / 100;
  return out;
}

function generated(i: number): FixtureSchool {
  // Admit rates spread 4%-95% across the catalog, more of them in the middle, as in reality.
  const admit = Math.round((4 + 91 * Math.pow(i / (GENERATED_COUNT - 1), 1.15)) * 10) / 10;
  const region = REGION_KEYS[i % REGION_KEYS.length]!;
  const r = REGIONS[region];
  const profile = i % 11 === 3 ? "arts" : i % 13 === 5 ? "health" : i % 7 === 2 ? "engineering" : i % 3 === 0 ? "liberalArts" : "comprehensive";
  const control: "public" | "private" = profile === "liberalArts" || profile === "arts" ? "private" : chance(admit > 40 ? 0.6 : 0.25) ? "public" : "private";
  const undergrads =
    profile === "liberalArts" || profile === "arts"
      ? round(between(900, 3200), 10)
      : control === "public"
        ? round(Math.exp(between(Math.log(6000), Math.log(46000))), 10)
        : round(Math.exp(between(Math.log(1800), Math.log(16000))), 10);
  const satMid = round(clamp(1555 - (admit - 4) * 5.2 + between(-35, 35), 1000, 1560), 10);
  const gpaMid = Math.round(clamp(3.95 - (admit - 4) * 0.0085 + between(-0.06, 0.06), 3.0, 3.98) * 100) / 100;
  const avg =
    control === "public" ? round(between(11000, 26000), 100) : admit < 20 ? round(between(17000, 30000), 100) : round(between(20000, 42000), 100);
  // Rich selective privates are cheap for low incomes; everyone else scales with income.
  const mult = admit < 20 && control === "private" ? [0.2, 0.3, 0.55, 0.95, 1.45] : [0.6, 0.72, 0.88, 1.05, 1.2];
  const bands = ["0-30000", "30001-48000", "48001-75000", "75001-110000", "110001-plus"];
  const netPriceByIncome = Object.fromEntries(bands.map((b, k) => [b, round(avg * mult[k]!, 100)]));
  const gradRate = Math.round(clamp(0.42 + (96 - admit) / 100 * 0.52 + between(-0.06, 0.06), 0.3, 0.97) * 100) / 100;
  const retention = Math.round(clamp(gradRate + between(0.04, 0.1), 0.5, 0.99) * 100) / 100;

  const p = PROFILES[profile]!;
  const groups = [...p.groups, ...p.extra.filter(() => chance(0.45))];
  const total = Math.round(undergrads / 4.3);
  const weightsRaw = groups.map((g) => (p.groups.includes(g) ? between(1, 3) : between(0.2, 1.2)));
  const wsum = weightsRaw.reduce((a, b) => a + b, 0);
  const lift = 1 + (50 - admit) / 200;
  const programs: Record<string, Program> = {};
  groups.forEach((g, k) => {
    const awards = Math.max(4, Math.round((total * weightsRaw[k]!) / wsum));
    // Scorecard hides earnings for small cohorts: unknown, never 0.
    const earnings = awards < 25 ? null : round((EARNINGS[g] ?? 45000) * lift * between(0.9, 1.1), 100);
    programs[g] = { awards, earnings };
  });

  const name = `${NAME_A[i % NAME_A.length]} ${i >= NAME_A.length ? (control === "public" ? "State University" : "University") : pick(NAME_B.filter((n) => (control === "public" ? n !== "College" : n !== "State University")))}`;
  const lat = Math.round((r.hub.lat + between(-2.6, 2.6)) * 1000) / 1000;
  const lng = Math.round((r.hub.lng + between(-3.2, 3.2)) * 1000) / 1000;
  const testPolicy = admit < 12 ? pick(["required", "optional", "optional"]) : pick(["optional", "optional", "optional", "required", "blind", "recommended"]);
  const list: ListSchool = {
    collegeId: `gen-${String(i).padStart(2, "0")}`,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name,
    initials: name.split(" ").map((w) => w[0]).join("").slice(0, 3),
    brandColor: null,
    city: null,
    state: r.states[i % r.states.length]!,
    website: null,
    lat,
    lng,
    undergrads,
    setting: profile === "liberalArts" ? pick(["Rural", "College town", "Small city", "Suburban"]) : pick(SETTINGS),
    testPolicy,
    admit,
    satMid: chance(0.06) ? null : satMid,
    gpaMid: chance(0.06) ? null : gpaMid,
    needRating: control === "private" && admit < 25 ? Math.round(between(8, 10)) : Math.round(between(3, 8)),
    largestGroupPct: chance(0.08) ? null : Math.round(between(32, 78)),
    fields: fieldsFor(groups),
    regularDeadline: null,
  };
  return {
    list,
    control,
    avgNetPrice: avg,
    netPriceByIncome,
    gradRate: chance(0.05) ? null : gradRate,
    retention: chance(0.05) ? null : retention,
    programs,
    core: core(undergrads, admit, profile),
    ...extras(i, admit, undergrads, control),
  };
}

// ---- hand-written edge cases ----

function edge(id: string, name: string, over: Partial<ListSchool>, rest: Partial<Omit<FixtureSchool, "list">> & { note: string }): FixtureSchool {
  const list: ListSchool = {
    collegeId: id,
    slug: id,
    name,
    initials: null,
    brandColor: null,
    city: null,
    state: "IL",
    website: null,
    lat: REGIONS.midwest.hub.lat + 0.4,
    lng: REGIONS.midwest.hub.lng - 0.3,
    undergrads: 5200,
    setting: "Suburban",
    testPolicy: "optional",
    admit: 55,
    satMid: 1250,
    gpaMid: 3.6,
    needRating: 6,
    largestGroupPct: 48,
    fields: ["Business", "Computer Science", "Economics", "Humanities", "Sciences"],
    regularDeadline: null,
    ...over,
  };
  const comp: Record<string, Program> = {
    "2601": { awards: 120, earnings: 44000 }, "4201": { awards: 140, earnings: 38000 }, "5202": { awards: 200, earnings: 56000 },
    "4506": { awards: 60, earnings: 62000 }, "1107": { awards: 90, earnings: 84000 }, "2301": { awards: 50, earnings: 37000 },
  };
  return {
    list,
    control: "private",
    avgNetPrice: 24000,
    netPriceByIncome: { "0-30000": 14000, "30001-48000": 17000, "48001-75000": 21000, "75001-110000": 25000, "110001-plus": 29000 },
    gradRate: 0.68,
    retention: 0.8,
    programs: comp,
    core: { small_classes: 0.5, undergrad_research: 0.5 },
    features: {},
    studentFacultyRatio: 14,
    ...rest,
  };
}

export const EDGE_SCHOOLS: readonly FixtureSchool[] = [
  edge("edge-no-admit", "Northgate Institute of Design", { admit: null, satMid: null, gpaMid: null, fields: ["Arts"] }, {
    note: "publishes no admit rate: no odds, a reach labelled no admit data",
    programs: { "5007": { awards: 80, earnings: 31000 }, "5004": { awards: 70, earnings: 39000 } },
  }),
  edge("edge-admit-2", "Summit Minerva University", { admit: 2, satMid: 1560, gpaMid: 3.98, state: "MA", lat: 42.1, lng: -71.4, needRating: 10, undergrads: 6100 }, {
    note: "admit 2%: the clamp and the under-25% rule",
    programs: { "1107": { awards: 220, earnings: 140000 }, "2701": { awards: 60, earnings: 98000 }, "4506": { awards: 180, earnings: 105000 }, "2301": { awards: 40, earnings: 52000 }, "1419": { awards: 90, earnings: 101000 } },
    gradRate: 0.96, retention: 0.99, avgNetPrice: 19000,
    netPriceByIncome: { "0-30000": 3000, "30001-48000": 6000, "48001-75000": 11000, "75001-110000": 19000, "110001-plus": 42000 },
  }),
  edge("edge-open-admit", "Prairie Open College", { admit: 100, satMid: null, gpaMid: null, testPolicy: "blind", undergrads: 9000, setting: "Small city", needRating: 3 }, {
    note: "admits everyone (100%): clamp to 99%",
    control: "public", avgNetPrice: 9000,
    netPriceByIncome: { "0-30000": 4000, "30001-48000": 5500, "48001-75000": 8000, "75001-110000": 10500, "110001-plus": 12500 },
    gradRate: 0.31, retention: 0.55,
  }),
  edge("edge-no-mids", "Ravenwood Hill College", { satMid: null, gpaMid: null, admit: 62 }, { note: "no SAT or GPA middle: odds = the admit rate" }),
  edge("edge-no-programs", "Copperfield Christian College", { admit: 71, undergrads: 1400, setting: "Rural", fields: [] }, {
    note: "no program data: Majors is not verified, never failed",
    programs: null,
  }),
  edge("edge-no-money", "Eastmere University", { admit: 48 }, {
    note: "no net price, graduation or retention: those parameters skipped, never 0",
    avgNetPrice: null, netPriceByIncome: {}, gradRate: null, retention: null,
  }),
  edge("edge-no-size", "Foxhollow College", { undergrads: null, setting: null, testPolicy: null, largestGroupPct: null, admit: 66 }, {
    note: "no size, setting, test policy or diversity: those dealbreakers not verified",
  }),
  edge("edge-weighted-gpa", "Driftwood Academy University", { gpaMid: 4.31, satMid: 1380, admit: 38 }, {
    note: "a weighted GPA middle (4.31): the GPA term is left out",
  }),
  edge("edge-hidden-earnings", "Brightwater College", { admit: 58, undergrads: 1700, setting: "College town" }, {
    note: "every program's earnings hidden: career outcomes skipped",
    programs: { "2601": { awards: 18, earnings: null }, "4201": { awards: 20, earnings: null }, "2301": { awards: 12, earnings: null }, "5007": { awards: 10, earnings: null }, "1107": { awards: 9, earnings: null } },
  }),
  edge("edge-public-in-tx", "Lone Star Polytechnic State", { state: "TX", lat: 30.6, lng: -96.3, admit: 64, undergrads: 41000, setting: "College town", satMid: 1290, gpaMid: 3.7 }, {
    note: "a public school in TX: net cost known only for TX residents",
    control: "public", avgNetPrice: 14500,
    netPriceByIncome: { "0-30000": 6500, "30001-48000": 8500, "48001-75000": 12500, "75001-110000": 17000, "110001-plus": 21000 },
    programs: { "1419": { awards: 600, earnings: 79000 }, "1410": { awards: 400, earnings: 83000 }, "1107": { awards: 700, earnings: 90000 }, "5202": { awards: 900, earnings: 60000 }, "5138": { awards: 300, earnings: 74000 }, "3105": { awards: 350, earnings: 41000 }, "2601": { awards: 500, earnings: 45000 } },
  }),
  edge("edge-family-only", "Harlow School of Engineering", { admit: 45, satMid: 1340, gpaMid: 3.75, fields: ["Engineering"] }, {
    note: "engineering (CIP 14.xx) but no software engineering (14.09): family credit only, fails a 14.09 dealbreaker",
    programs: { "1419": { awards: 300, earnings: 77000 }, "1410": { awards: 250, earnings: 81000 }, "1408": { awards: 120, earnings: 70000 } },
  }),
  edge("edge-rocky-marine", "Timberline Marine & Mountain College", { state: "CO", lat: 39.6, lng: -105.3, admit: 74, undergrads: 1200, setting: "Rural", testPolicy: "optional", largestGroupPct: 70, satMid: 1150, gpaMid: 3.3 }, {
    note: "small, rural, near Denver, marine biology, test optional, but not diverse",
    programs: { "2613": { awards: 40, earnings: 39000 }, "0301": { awards: 60, earnings: 43000 }, "2601": { awards: 50, earnings: 42000 } },
    // Marine biology itself (26.1302): the 6-digit credit 1.0.
    completions: { "261302": 25, "261301": 15, "030104": 60, "260101": 50 },
  }),
  edge("edge-ecology-only", "Saltmarsh College of Ecology", { state: "ME", lat: 43.7, lng: -70.3, admit: 61, undergrads: 3200, setting: "Small city", satMid: 1230, gpaMid: 3.55, fields: ["Sciences"] }, {
    note: "ecology (26.1301) but no marine biology (26.1302): same 4-digit group only, 6-digit credit 0.7",
    programs: { "2613": { awards: 55, earnings: 41000 }, "2601": { awards: 90, earnings: 43000 }, "4201": { awards: 70, earnings: 38000 } },
    completions: { "261301": 55, "260101": 90, "420101": 70 },
  }),
  edge("edge-bio-family-6", "Kelpshore University", { state: "NC", lat: 34.2, lng: -77.9, admit: 66, undergrads: 8800, setting: "Suburban", satMid: 1210, gpaMid: 3.5, fields: ["Sciences"] }, {
    note: "biology (26.01) and biochemistry (26.02), no 26.13 at all: same 2-digit family only, credit 0.4",
    programs: { "2601": { awards: 160, earnings: 44000 }, "2602": { awards: 60, earnings: 50000 }, "4005": { awards: 40, earnings: 48000 } },
    completions: { "260101": 160, "260202": 60, "400501": 40 },
  }),
  edge("edge-cds-newer", "Kestrel Bay College", { admit: 78, satMid: 1180, gpaMid: 3.4, undergrads: 3800, state: "WI", lat: 43.1, lng: -88.0 }, {
    note: "official numbers say 78% admitted, but a newer reviewed CDS says 18% (SAT middle 1390): v2 odds use the CDS, v1 doesn't",
    cds: { year: 2024, admit: 18, satMid: 1390, gpaMid: 3.85 },
  }),
];

export const SCHOOLS: readonly FixtureSchool[] = [...Array.from({ length: GENERATED_COUNT }, (_, i) => generated(i)), ...EDGE_SCHOOLS];

export const schoolById = new Map(SCHOOLS.map((s) => [s.list.collegeId, s]));
