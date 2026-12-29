import assert from "node:assert/strict";
import { test } from "node:test";
import { cip6Title } from "../../src/lib/cip6.js";
import { CIP_GROUPS } from "../../src/lib/cipCodes.js";
import { CIP6_TITLES } from "../../src/lib/cip6Titles.js";
import { majorToCip6s, majorToCips } from "../../src/lib/cipMatch.js";
import { completionCodesFor, completionsOf } from "../../src/lib/listV2Load.js";
import { majorMatchOf, v2Values, type V2School, type V2Student } from "../../src/lib/listV2Score.js";
import { searchMajors } from "../../src/lib/majorSearch.js";

// List builder v2, 6-digit majors (spec "Majors": same 6-digit code 1.0, same 4-digit group 0.7, same family 0.4).

const student = (majors: string[], over: Partial<V2Student> = {}): V2Student => ({
  majors: majors.map(majorToCips),
  majors6: majors.map(majorToCip6s),
  incomeBand: null,
  homeState: null,
  ...over,
});
const school = (groups: string[], completions?: string[] | null): V2School => ({
  collegeId: groups.join("-") || "none",
  control: "private",
  state: "MA",
  netPriceByIncome: {},
  avgNetPrice: null,
  gradRate: null,
  retention: null,
  programs: new Map(groups.map((g) => [g, { awards: 10, earnings: null }])),
  totalAwards: 100,
  families: new Set(groups.map((g) => g.slice(0, 2))),
  core: {},
  ...(completions !== undefined ? { completions: completions === null ? null : new Set(completions) } : {}),
});

test("majorToCip6s: a named program, a code or a nickname gives 6 digits; a group-level, broad or track name gives none", () => {
  assert.deepEqual(majorToCip6s("Marine Biology"), ["261302"]);
  assert.deepEqual(majorToCip6s("Marine Biology and Biological Oceanography"), ["261302"]);
  assert.deepEqual(majorToCip6s("26.1302"), ["261302"]);
  assert.deepEqual(majorToCip6s("261302"), ["261302"]);
  assert.deepEqual(majorToCip6s("Computer Science"), ["110701"]);
  assert.deepEqual(majorToCip6s("CS"), ["110701"]);
  assert.deepEqual(majorToCip6s("Ecology"), ["261301"]);
  assert.deepEqual(majorToCip6s("Neuroscience"), ["261501", "422706"], "both groups the nickname covers");
  for (const m of ["Biology", "Economics", "Psychology", "Engineering", "Business", "pre-med", "Pre-law", "zzzz", "", "99.1234"]) assert.deepEqual(majorToCip6s(m), [], m);
  // "A/B" with a group-level part stays at 4 digits, or Psychology would drop to 0.7.
  assert.deepEqual(majorToCip6s("Psychology/Neuroscience"), []);
});

test("majorToCip6s: a group's own title stays at 4 digits when the group holds several programs (review fix)", () => {
  // Each of these is word-for-word a 4-digit group's title AND one of its programs' titles; picked as the group from
  // search, the student means the whole group, so a school offering only the group's other programs must keep 1.0.
  const groupTitles = ["Journalism", "Philosophy", "Religion/Religious Studies", "Public Relations, Advertising, and Applied Communication",
    "Social Work", "Architecture", "Chemical Engineering", "Botany/Plant Biology", "Zoology/Animal Biology", "Public Administration",
    "Homeland Security", "Pharmacology and Toxicology", "Medicine", "Computer and Information Sciences, General", "Computer and Information Sciences",
    "Engineering, General", "Social Sciences", "Journalism/Philosophy"];
  for (const m of groupTitles) assert.deepEqual(majorToCip6s(m), [], m);
  // Every multi-program group title, measured: none may give a 6-digit code.
  const programs = new Map<string, number>();
  for (const [c] of CIP6_TITLES) programs.set(c.slice(0, 4), (programs.get(c.slice(0, 4)) ?? 0) + 1);
  for (const [g, t] of CIP_GROUPS) {
    if ((programs.get(g) ?? 0) < 2) continue;
    for (const lab of [t, t.replace(/,\s*General$/i, "")]) assert.deepEqual(majorToCip6s(lab), [], `${g} ${lab}`);
  }
  // A one-program group may still carry its code (same credit either way): "Computer Science" is 11.07's only program.
  assert.deepEqual(majorToCip6s("Computer Science"), ["110701"]);
  // A PR school offering only Advertising keeps full credit for the group pick, with or without completions.
  const st = student(["Public Relations, Advertising, and Applied Communication"]);
  assert.equal(majorMatchOf(st, school(["0909"], ["090903"])), 1);
  assert.equal(majorMatchOf(st, school(["0909"])), 1);
});

test("majorToCip6s only refines: every code is a real program inside one of the major's own groups, and covers each group", () => {
  const names = ["CS", "comp sci", "compsci", "marine biology", "swe", "software engineering", "mech", "mech e", "ee", "electrical engineering", "bme",
    "biomedical engineering", "neuroscience", "Computer Science", "Ecology", "Mechanical Engineering", "Artificial Intelligence", "Biochemistry"];
  for (const n of names) {
    const six = majorToCip6s(n);
    const groups = majorToCips(n);
    assert.ok(six.length > 0, `${n} names a program`);
    for (const c of six) {
      assert.ok(cip6Title(c), `${n}: ${c} is a CIP 2020 program`);
      assert.ok(groups.includes(c.slice(0, 4)), `${n}: ${c} is inside ${groups.join(",")}`);
    }
    for (const g of groups) assert.ok(six.some((c) => c.startsWith(g)), `${n}: group ${g} has a named program`);
  }
});

test("majorMatchOf: with completions data, same program 1.0, same group only 0.7, same family 0.4, unrelated 0", () => {
  const st = student(["Marine Biology"]);
  assert.equal(majorMatchOf(st, school(["2613", "2601"], ["261302", "261301"])), 1);
  assert.equal(majorMatchOf(st, school(["2613", "2601"], ["261301"])), 0.7, "the group from completions and fields of study");
  assert.equal(majorMatchOf(st, school(["2601"], ["261301"])), 0.7, "the group from completions only");
  assert.equal(majorMatchOf(st, school(["2601"], ["260101"])), 0.4);
  assert.equal(majorMatchOf(st, school(["5202"], [])), 0);
  // An exact code in completions counts even where fields of study lacks the group.
  assert.equal(majorMatchOf(st, school(["2601"], ["261302"])), 1);
});

test("majorMatchOf: without completions data (absent, null) or without a 6-digit major, exactly the 4-digit credit", () => {
  const st = student(["Marine Biology"]);
  const four = { ...st, majors6: undefined };
  for (const groups of [["2613"], ["2601"], ["5202"], ["2613", "2601"]]) {
    const before = majorMatchOf(four, school(groups));
    assert.equal(majorMatchOf(st, school(groups)), before, `absent ${groups}`);
    assert.equal(majorMatchOf(st, school(groups, null)), before, `null ${groups}`);
    // A group-level major ignores completions even when the school has them.
    assert.equal(majorMatchOf(student(["Biology"]), school(groups, ["261301", "260101"])), majorMatchOf({ ...student(["Biology"]), majors6: undefined }, school(groups)));
  }
  assert.equal(majorMatchOf(four, school(["2613"])), 1);
  assert.equal(majorMatchOf(four, school(["2601"])), 0.4);
});

test("majorMatchOf: rank weights still apply per major; a broad major and a group-level #2 keep their credit", () => {
  const st = student(["Marine Biology", "Biology"]);
  // #1 only at group level (0.7), #2 Biology offered (1.0 x 0.7 = 0.7): best 0.7.
  assert.equal(majorMatchOf(st, school(["2613", "2601"], ["261301", "260101"])), 0.7);
  const broad = student(["Engineering", "Marine Biology"]);
  assert.equal(majorMatchOf(broad, school(["1419"], ["141901"])), 1, "a broad major is never 6-digit");
  assert.ok(Math.abs(majorMatchOf(broad, school(["2613"], ["261301"]))! - 0.7 * 0.7) < 1e-9, "#2 at the group tier");
});

test("v2Values: program availability carries the tiers; other values don't move with completions", () => {
  const st = student(["Marine Biology"]);
  const a = school(["2613"], ["261302"]);
  const b = { ...school(["2613"], ["261301"]), collegeId: "b" };
  const v = v2Values(st, [a, b]);
  assert.equal(v.get(a.collegeId)!.program_availability, 1);
  assert.equal(v.get(b.collegeId)!.program_availability, 0.7);
  const plain = v2Values(st, [school(["2613"]), { ...school(["2613"]), collegeId: "b" }]);
  const strip = (x: Record<string, number | undefined>) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== "program_availability"));
  assert.deepEqual(strip(v.get(a.collegeId)!), strip(plain.get(a.collegeId)!));
});

test("completionCodesFor: own codes first, then their groups' other programs, at most 50; none without a 6-digit major", () => {
  assert.deepEqual(completionCodesFor([[], []]), []);
  const codes = completionCodesFor([["261302"], [], ["110701"]]);
  assert.deepEqual(codes.slice(0, 2), ["261302", "110701"]);
  assert.ok(codes.includes("261301") && codes.every((c) => c.startsWith("2613") || c.startsWith("1107")));
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.length <= 50);
  assert.equal(completionsOf(undefined), null);
  assert.deepEqual([...completionsOf({ dataYear: 2024, totalAwards: 1, programs: new Map([["261302", { awards: 0, secondMajorAwards: null }]]) })!], ["261302"], "0 awards = reported, still offered");
});

test("major search: specific 6-digit programs come after the groups, carry cip6, and map back to their codes", () => {
  const r = searchMajors("marine");
  const prog = r.find((x) => x.cip6 === "261302");
  assert.ok(prog, "Marine Biology and Biological Oceanography is offered");
  assert.equal(prog!.label, "Marine Biology and Biological Oceanography");
  assert.deepEqual(prog!.cips, ["2613"]);
  const firstProgram = r.findIndex((x) => x.cip6 && !majorToCips(x.label).length);
  assert.equal(firstProgram, -1);
  for (const q of ["marine", "neuro", "comp", "ecology", "econ", "forensic", "viticulture", "rural soc", "talmud", "work and family", "journalism"]) {
    for (const x of searchMajors(q)) {
      assert.ok(x.cips.length > 0, `${q}: ${x.label} must map to a code (review fix)`);
      assert.deepEqual(majorToCips(x.label), x.cips, `${q}: ${x.label}`);
      if (x.cip6) assert.deepEqual(majorToCip6s(x.label), [x.cip6], `${q}: ${x.label} reads back as ${x.cip6}`);
      else if (x.kind === "major") assert.ok(majorToCip6s(x.label).length !== 1, `${q}: ${x.label} should carry its cip6`);
    }
  }
  assert.equal(searchMajors("cs")[0]?.cip6, "110701");
  assert.equal(searchMajors("engineering")[0]?.cip6, undefined, "a family has no 6-digit code");
  assert.ok(!searchMajors("ecology").some((x) => /, other$/i.test(x.label)), "no catch-all 'Other' programs");
  // A 6-digit title the list builder can't read back is not offered (it would be stored as no major at all).
  assert.deepEqual(searchMajors("forensic science"), []);
  const j = searchMajors("journalism").find((x) => x.label === "Journalism");
  assert.ok(j && j.cip6 === undefined, "the Journalism group is offered whole, without a 6-digit code");
});
