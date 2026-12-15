import { test } from "node:test";
import assert from "node:assert/strict";
import { holdLabel, stagedHoldWords } from "../../src/lib/stagedHoldNotice.js";

const base = {
  invitedEmail: "Maya@Example.com",
  joinedEmail: "sibling@example.com",
  joinedName: "Sam",
  joinedConfirmed: true,
  fileNames: ["transcript.pdf", "iep.pdf"],
  fileCount: 2,
  hasDetails: true,
};

test("the notice says who joined vs. who was invited, and what is on hold", () => {
  const w = stagedHoldWords(base);
  assert.equal(w.heading, "Someone other than maya@example.com joined with your invitation");
  assert.equal(w.paragraphs[0], "sibling@example.com (Sam) joined using the invitation you sent to maya@example.com.");
  assert.match(w.paragraphs[1], /^The 2 files and the details you added for this student are on hold/);
  assert.match(w.paragraphs[1], /Confirm only if it is your student/);
});

test("one file, no details; details only", () => {
  assert.match(stagedHoldWords({ ...base, fileCount: 1, hasDetails: false }).paragraphs[1], /^The 1 file you added for this student is on hold/);
  assert.match(stagedHoldWords({ ...base, fileCount: 0, hasDetails: true }).paragraphs[1], /^The details you added for this student are on hold/);
});

test("the invited address itself, unconfirmed, says so", () => {
  const w = stagedHoldWords({ ...base, joinedEmail: "maya@example.com", joinedConfirmed: false });
  assert.match(w.paragraphs[0], /They haven't confirmed that email address yet\.$/);
});

test("text the joining account controls is one short line", () => {
  assert.equal(holdLabel("  a\n\nb\tc  "), "a b c");
  assert.equal(holdLabel("x".repeat(200))?.length, 80);
  assert.equal(holdLabel("   "), null);
  assert.equal(holdLabel(undefined), null);
  const w = stagedHoldWords({ ...base, joinedName: "Line1\nACTION REQUIRED " + "y".repeat(200) });
  assert.ok(!w.paragraphs[0].includes("\n"));
});
