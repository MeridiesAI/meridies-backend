import assert from "node:assert/strict";
import { test } from "node:test";
import { familyAddressNoticeWords } from "../../src/lib/familyAddressNotice.js";

test("the notice names who changed it and the student, never the new address", () => {
  const w = familyAddressNoticeWords({ changedBy: "Jane Doe", studentName: "Rae Seven" });
  const all = [w.subject, w.heading, ...w.paragraphs].join("\n");
  assert.match(all, /Jane Doe changed the email address Meridies uses to reach Rae Seven's family/);
  assert.match(all, /Agreement links sent to this address no longer work/);
  assert.match(all, /contact Jane Doe directly, using contact details you already have/);
  assert.doesNotMatch(all, /@/);
});

test("without names it falls back to plain words", () => {
  const w = familyAddressNoticeWords({ changedBy: null, studentName: "   " });
  assert.match(w.paragraphs[0], /^Your consultant changed the email address Meridies uses to reach your family/);
});

test("a long or multi-line name is one short line", () => {
  const w = familyAddressNoticeWords({ changedBy: `A\n${"b".repeat(200)}`, studentName: null });
  assert.ok(!w.paragraphs[0].includes("\n"));
  assert.ok(w.paragraphs[0].length < 200);
});
