import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sharedRosterUnavailable, toSharedStudent } from "../../src/lib/sharedRoster.js";

const base = { id: "s1", full_name: "Ana Ruiz", consultant: { id: "c1", full_name: "Cam", email: "cam@test.local" } };

test("a shared student carries the named fields and nothing else the database might send", () => {
  const s = toSharedStudent(
    {
      ...base,
      phone: "555",
      private_note: "ZZ",
      academics: { gpa_unweighted: "3.9", strength_areas: ["ZZ"] },
      colleges: [{ id: "k", name: "Cornell", fit: "reach", notes: "ZZ" }],
      essays: [{ id: "e", title: "Essay", body: "ZZ", word_count: 12 }],
      tasks: [{ id: "t", title: "Draft", instructions: "ZZ" }],
    },
    "viewer"
  );
  const text = JSON.stringify(s);
  for (const word of ["ZZ", "555", "reach"]) assert.ok(!text.includes(word), word);
  assert.equal(s.academics.gpaUnweighted, 3.9);
  assert.deepEqual(s.colleges[0], { id: "k", name: "Cornell", round: null, status: "not-started", deadline: null });
  assert.equal(s.essays[0].wordCount, 12);
  assert.equal(s.isMine, false);
});

test("a student with nothing filled in still answers, and their own Consultant is told so", () => {
  const s = toSharedStudent({ ...base, full_name: null }, "c1");
  assert.equal(s.isMine, true);
  assert.equal(s.name, "Unnamed student");
  assert.deepEqual([s.testScores, s.courses, s.activities, s.awards, s.colleges, s.essays, s.tasks, s.intendedMajors], [[], [], [], [], [], [], [], []]);
  assert.equal(s.academics.gpaUnweighted, null);
});

test("a database without the column is 'not switched on', any other error is not", () => {
  assert.equal(sharedRosterUnavailable({ code: "42703" })?.code, "shared_roster_unavailable");
  assert.equal(sharedRosterUnavailable({ code: "PGRST204" })?.statusCode, 503);
  assert.equal(sharedRosterUnavailable({ code: "42501" }), null);
});

// The view must not come from wider row rules: they would fill every Consultant's own pages and open private tables.
test("the migration changes no policy and no roster helper", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20270102020000_shared_roster.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(sql, /create policy|alter policy|drop policy/i);
  assert.doesNotMatch(sql, /function private\.(can_view_student|can_edit_student|is_counselor_of|is_counselor|viewable_student_ids|editable_student_ids)\b/i);
  assert.doesNotMatch(sql, /student_collaborators/i);
  assert.match(sql, /shared_roster boolean not null default false/);
});
