import assert from "node:assert/strict";
import { test } from "node:test";
import { awaiting, confirmLink, dataMayFlow, endLink, proposeLink } from "../../src/lib/matchLink.js";

const T0 = "2026-12-29T10:00:00.000Z";
const T1 = "2026-12-29T11:00:00.000Z";
const T2 = "2026-12-29T12:00:00.000Z";

test("a proposal is the proposer's consent only, and waits for the other side", () => {
  const l = proposeLink("student", T0);
  assert.equal(l.status, "pending");
  assert.equal(l.studentConfirmedAt, T0);
  assert.equal(l.counselorConfirmedAt, null);
  assert.equal(awaiting(l, "student"), "them");
  assert.equal(awaiting(l, "counselor"), "me");
});

test("the second side's confirm makes it active, from either direction", () => {
  for (const [first, second] of [["student", "counselor"], ["counselor", "student"]] as const) {
    const r = confirmLink(proposeLink(first, T0), second, T1);
    assert.equal(r.ok && r.link.status, "active");
    assert.equal(r.ok && r.changed, true);
  }
});

test("confirming twice by the same side changes nothing, and never activates a link alone", () => {
  const l = proposeLink("student", T0);
  const r = confirmLink(l, "student", T1);
  assert.ok(r.ok);
  assert.equal(r.changed, false);
  assert.equal(r.link.status, "pending");
  assert.equal(r.link.studentConfirmedAt, T0);
});

test("either side ends a pending or active link, and an ended link is final", () => {
  const pending = endLink(proposeLink("counselor", T0), "student", T1);
  assert.ok(pending.ok);
  assert.equal(pending.link.status, "ended");
  assert.equal(pending.link.endedBy, "student");
  const active = confirmLink(proposeLink("student", T0), "counselor", T1);
  assert.ok(active.ok);
  const ended = endLink(active.link, "counselor", T2);
  assert.ok(ended.ok);
  assert.equal(ended.link.endedAt, T2);
  // Ending again is a no-op that keeps who ended it; confirming an ended link is refused.
  const again = endLink(ended.link, "student", T2);
  assert.ok(again.ok);
  assert.equal(again.changed, false);
  assert.equal(again.link.endedBy, "counselor");
  const late = confirmLink(ended.link, "student", T2);
  assert.equal(late.ok, false);
  assert.equal(!late.ok && late.code, "link_ended");
});

test("data may flow only on an active, both-confirmed link with Match's reference, Match's consent and the switch on", () => {
  const active = confirmLink(proposeLink("student", T0), "counselor", T1);
  assert.ok(active.ok);
  const yes = { studentRef: "match-123", consentedAt: T1 };
  assert.equal(dataMayFlow(active.link, yes, true), true);
  assert.equal(dataMayFlow(active.link, yes, false), false, "switch off");
  assert.equal(dataMayFlow(active.link, { ...yes, consentedAt: null }, true), false, "Match side hasn't consented");
  assert.equal(dataMayFlow(active.link, { ...yes, studentRef: null }, true), false, "no Match student");
  assert.equal(dataMayFlow(proposeLink("student", T0), yes, true), false, "pending");
  const ended = endLink(active.link, "student", T2);
  assert.ok(ended.ok);
  assert.equal(dataMayFlow(ended.link, yes, true), false, "ended");
});
