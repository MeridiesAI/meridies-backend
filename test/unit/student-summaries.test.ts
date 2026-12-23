// lib/studentSummaries.ts: the Overview card made from one student's raw rows (GET /overview/student-summaries).
import assert from "node:assert/strict";
import test from "node:test";
import { joinParts, toStudentSummary, type SummarySource } from "../../src/lib/studentSummaries.js";

const TODAY = "2026-12-23";
const blank: SummarySource = {
  id: "s1",
  grad_year: null,
  academics: null,
  axes: null,
  activities: 0,
  awards: 0,
  essays: null,
  colleges: null,
  recommendations: null,
  meeting: null,
  scholarships: null,
  colleges_planned: null,
  letters: null,
};
const card = (over: Partial<SummarySource>) => toStudentSummary({ ...blank, ...over }, TODAY);

test("a student with nothing on file is a card of blanks and zeros", () => {
  assert.deepEqual(card({}), {
    studentId: "s1",
    gpaWeighted: null,
    gpaUnweighted: null,
    gpaScale: null,
    sat: null,
    act: null,
    rigor: null,
    apCount: null,
    classRank: null,
    activityCount: 0,
    awardCount: 0,
    essayStatuses: [],
    recommendations: { planned: 0, done: 0 },
    applications: 0,
    gradYear: null,
    collegesPlanned: null,
    applying: 0,
    results: { accepted: 0, waitlisted: 0, denied: 0, deferred: 0, withdrawn: 0, waiting: 0, enrolledName: null },
    scholarships: { wonCents: 0, openCount: 0, nextDeadline: null, awards: { won: [], bySchool: [] } },
    polygon: [],
    nextMeeting: null,
  });
});

test("the final choice is also an acceptance, and a school not started isn't in play", () => {
  const colleges = ["enrolled", "accepted", "denied", "waitlisted", "deferred", "withdrawn", "submitted", "in-progress", "not-started"].map(
    (status) => ({ name: `${status} U`, status })
  );
  const c = card({ colleges });
  assert.deepEqual(c.results, {
    accepted: 2,
    waitlisted: 1,
    denied: 1,
    deferred: 1,
    withdrawn: 1,
    waiting: 1,
    enrolledName: "enrolled U",
  });
  assert.equal(c.applications, 9);
  assert.equal(c.applying, 8);
});

test("the number the student typed wins, zero included", () => {
  const colleges = [{ name: "A", status: "submitted" }];
  assert.equal(card({ colleges, colleges_planned: 11 }).applying, 11);
  assert.equal(card({ colleges, colleges_planned: 0 }).applying, 0);
  assert.equal(card({ colleges }).applying, 1);
});

test("a class rank reads the value first, then the band", () => {
  assert.equal(card({ academics: { class_rank: "12", class_rank_value: "top 5%" } }).classRank, "top 5%");
  assert.equal(card({ academics: { class_rank: "12", class_rank_value: null } }).classRank, "12");
});

test("recommendations count the tasks and the complete ones", () => {
  assert.deepEqual(card({ recommendations: ["complete", "in-progress", "complete"] }).recommendations, { planned: 3, done: 2 });
});

test("scholarships: money won, awards still open, and the next deadline from today on", () => {
  const s = card({
    scholarships: [
      { name: "Small", status: "awarded", amount_cents: 100, awarded_cents: null },
      { name: "Big", status: "awarded", amount_cents: 900, awarded_cents: 700 },
      { name: "Nothing", status: "awarded", amount_cents: 50, awarded_cents: 0 },
      { name: "Past", status: "saved", deadline: "2026-12-22" },
      { name: "Today", status: "applying", deadline: TODAY },
      { name: "Later", status: "saved", deadline: "2027-02-01" },
      { name: "Sent", status: "applied", deadline: "2026-12-24" },
    ],
  }).scholarships;
  assert.equal(s.wonCents, 800);
  assert.equal(s.openCount, 3);
  assert.equal(s.nextDeadline, TODAY);
  assert.deepEqual(s.awards.won, [{ name: "Big", cents: 700 }, { name: "Small", cents: 100 }]);
});

test("award letters: the letter's own total, else its scholarship lines; grants and blanks are left out", () => {
  const line = (label: string, category: string, amount_cents: number) => ({ label, category, amount_cents });
  const { bySchool } = card({
    letters: [
      { school_name: "Zed", scholarships_cents: 0, award_letter_items: [line("Dean's", "scholarship", 5), line("Pell", "grant", 9)] },
      { school_name: "Amber", scholarships_cents: 300, award_letter_items: null },
      { school_name: "Amber", scholarships_cents: null, award_letter_items: [line("A", "scholarship", 1), line("B", "scholarship", 2)] },
      { school_name: "Only grants", scholarships_cents: 0, award_letter_items: [line("Pell", "grant", 9)] },
      { school_name: " ", scholarships_cents: 100, award_letter_items: [] },
    ],
  }).scholarships.awards;
  assert.deepEqual(bySchool, [
    { school: "Amber", name: "Scholarships", perYearCents: 300 },
    { school: "Amber", name: "Scholarships", perYearCents: 3 },
    { school: "Zed", name: "Dean's", perYearCents: 5 },
  ]);
});

test("at most 25 awards of each kind", () => {
  const { awards, wonCents } = card({
    scholarships: Array.from({ length: 30 }, (_, i) => ({ name: `S${i}`, status: "awarded", awarded_cents: i + 1 })),
    letters: Array.from({ length: 30 }, (_, i) => ({ school_name: `U${i}`, scholarships_cents: 1, award_letter_items: [] })),
  }).scholarships;
  assert.equal(awards.won.length, 25);
  assert.equal(awards.won[0].cents, 30);
  assert.equal(awards.bySchool.length, 25);
  assert.equal(wonCents, 465);
});

test("a student's parts are put together by id, whatever order each part came in", () => {
  const [a, b, late] = joinParts([
    [{ id: "a", grad_year: "2027" }, { id: "b", grad_year: null }, { id: "late", grad_year: "2028" }],
    [{ id: "b", activities: 2, essays: ["final"] }, { id: "a", activities: 1, essays: null }],
    [{ id: "a", colleges_planned: 4 }, { id: "gone", colleges_planned: 9 }, { id: "b", colleges: [{ name: "X", status: "submitted" }] }],
  ]);
  assert.deepEqual(a, { ...blank, id: "a", grad_year: "2027", activities: 1, colleges_planned: 4 });
  assert.deepEqual(b, { ...blank, id: "b", activities: 2, essays: ["final"], colleges: [{ name: "X", status: "submitted" }] });
  // Joined the roster between two of the calls: a card of blanks, not a crash.
  assert.deepEqual(late, { ...blank, id: "late", grad_year: "2028" });
  assert.deepEqual(joinParts([[], [], []]), []);
});
