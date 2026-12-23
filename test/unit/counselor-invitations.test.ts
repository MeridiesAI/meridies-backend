// lib/counselorInvitations.ts: a "Building profile" card from one building_invitations() row (GET /invites/building).
import assert from "node:assert/strict";
import test from "node:test";
import { buildingSourceFromRow, toBuildingCard } from "../../src/lib/counselorInvitations.js";

const invitation = {
  id: "i1",
  email: "ana@x.test",
  status: "accepted",
  created_at: "2026-12-01T00:00:00+00:00",
  expires_at: "2099-01-01T00:00:00+00:00",
  accepted_at: "2026-12-02T00:00:00+00:00",
  accepted_by: "s1",
  full_name: "Typed Ana",
  audience: "student",
  source: "intake",
  intake_requests: [
    { id: "transcript", label: "Transcript", provided: false },
    { id: "gpa", label: "GPA", provided: false },
  ],
  held: false,
  info_count: 2,
};
const card = (over: Record<string, unknown> = {}) => toBuildingCard(buildingSourceFromRow({ ...invitation, ...over }));

test("the name they signed up with wins over the typed one, and the profile step reads off their answers", () => {
  const joined = card({ accepted_profile: { id: "s1", full_name: " Ana One ", email: "ana@x.test", skipped: null, answers: { a: 1 } } });
  assert.equal(joined.acceptedByName, "Ana One");
  assert.equal(joined.profileStatus, "completed");
  assert.equal(card({ accepted_profile: { id: "s1", full_name: "", skipped: true, answers: {} } }).profileStatus, "skipped");
  assert.equal(card({ accepted_profile: { id: "s1", full_name: "A", skipped: null, answers: null } }).profileStatus, "not-started");
  // Someone who left the roster can't be read: no name, no step.
  assert.equal(card({ accepted_profile: null }).profileStatus, null);
  assert.equal(card({ accepted_profile: null }).acceptedByName, null);
});

test("each request carries its task: the files, the answer, and AxIS's read as advice", () => {
  const { intakeItems } = card({
    tasks: [
      {
        id: "t1",
        status: "review",
        intake_request_id: "transcript",
        documents: [
          { document_id: "d1", document: { title: "My transcript", filename: "t.pdf", bucket: "b", storage_path: "p", external_web_url: null } },
          { document_id: "d2", document: null },
        ],
        check: { source: "ai", verdict: "on-track", note: "Reads well", findings: ["x"], extracted_values: null },
      },
      { id: "t2", status: "in-progress", intake_request_id: "gpa", intake_answer: "3.9", sent_back_note: "Say the scale", check: { source: "system", verdict: "on-track" } },
    ],
  });
  assert.equal(intakeItems[0].status, "submitted");
  assert.deepEqual(intakeItems[0].files.map((f) => f.filename), ["My transcript", "File"]);
  assert.deepEqual(intakeItems[0].axis, { verdict: "accepted", note: "Reads well", findings: ["x"], values: null });
  assert.equal(intakeItems[1].status, "sent-back");
  assert.equal(intakeItems[1].answer, "3.9");
  assert.equal(intakeItems[1].axis, null);
});

test("held files are named, with who joined, only while held", () => {
  const profile = { id: "s2", full_name: "Someone", email: "other@x.test", skipped: null, answers: null };
  const held = card({ held: true, document_count: 2, held_files: [{ title: "IEP", filename: "a.pdf" }, { title: " ", filename: "b.pdf" }], accepted_profile: profile });
  assert.deepEqual([held.stagedHeld, held.documentCount, held.joinedEmail, held.heldFiles], [true, 2, "other@x.test", ["IEP", "b.pdf"]]);
  const free = card({ accepted_profile: profile, held_files: null, document_count: 0 });
  assert.deepEqual([free.stagedHeld, free.joinedEmail, free.heldFiles], [false, null, []]);
});

test("the CSV columns are text only, and the draft's count is passed on", () => {
  assert.deepEqual(card({ import_data: { Phone: "555", Bad: 3 } }).importData, { Phone: "555" });
  assert.equal(card({ import_data: { Bad: 3 } }).importData, null);
  assert.equal(card().infoCount, 2);
});
