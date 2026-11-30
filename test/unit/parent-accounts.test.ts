// Parent accounts (20261123000002): the pure rules. Tokens and their hash, the emails' words, the chip's states,
// the Parent view's shape (a section the database left out stays out; never an essay's title), and the request gate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedAsParent } from "../../src/lib/access.js";
import {
  EMAIL_TAKEN,
  claimDecision,
  hashInviteToken,
  isFreshAccount,
  maskEmail,
  hintOf,
  isInviteToken,
  newInviteToken,
  parentInviteEmail,
  parentJoinUrl,
  parentSchemaMissing,
  toParentAccount,
  toParentChild,
  toParentView,
  todayIn,
} from "../../src/lib/parentAccounts.js";
import { parentAddedEmail, sendParentNotice } from "../../src/lib/parentNotice.js";
import type { SupabaseClient } from "@supabase/supabase-js";

test("tokens: 32 random bytes, URL-safe, only the sha256 is stored, and the shape is checked", () => {
  const a = newInviteToken();
  const b = newInviteToken();
  assert.notEqual(a, b);
  assert.ok(isInviteToken(a) && isInviteToken(b), a);
  assert.match(hashInviteToken(a), /^[0-9a-f]{64}$/);
  assert.equal(hashInviteToken(a), hashInviteToken(a));
  assert.notEqual(hashInviteToken(a), hashInviteToken(b));
  for (const bad of ["", "short", a + "x", `${a.slice(0, 42)}/`, `${a.slice(0, 42)}%`, 42, null, undefined]) {
    assert.equal(isInviteToken(bad), false, String(bad));
  }
  assert.match(parentJoinUrl(a), new RegExp(`/join-parent/${a}$`));
});

test("the counselor's invitation: a Create button, what the view shows, read-only, 30 days, reply to reach them", () => {
  const e = parentInviteEmail({ studentName: "Maya Lee", parentName: "Ana Ruiz", counselorName: "Jordan Park", kind: "join", url: "https://app.test/join-parent/x" });
  const all = [e.subject, e.heading, ...e.paragraphs, e.footnote].join("\n");
  assert.equal(e.subject, "Jordan Park invited you to follow Maya's college applications on Meridies");
  assert.deepEqual(e.cta, { label: "Create your parent account", url: "https://app.test/join-parent/x" });
  assert.match(all, /Dear Ana,/);
  assert.match(all, /tasks, college list and deadlines, essay progress and upcoming meetings/);
  assert.match(all, /read-only/);
  assert.match(all, /30 days and only once/);
  assert.match(e.footnote, /Reply to this email to reach Jordan Park/);
  assert.doesNotMatch(all, /nothing to sign up for/i);

  const signin = parentInviteEmail({ studentName: "Maya Lee", parentName: "", counselorName: "Jordan Park", kind: "signin", url: "https://app.test/login?as=parent" });
  assert.equal(signin.cta.label, "Open your parent view");
  assert.match(signin.paragraphs[0] as string, /^Hello,/);
  assert.doesNotMatch(signin.paragraphs.join("\n"), /30 days/);

  const nasty = parentInviteEmail({ studentName: "M".repeat(300) + "\nBcc: x", parentName: "A", counselorName: "C\r\nX", kind: "join", url: "u" });
  assert.ok(!nasty.subject.includes("\n") && !nasty.subject.includes("\r"));
});

test("the counselor's invitation names the student and parent by a safe first name only (sweep 2026-11-28, R1-1)", () => {
  const e = parentInviteEmail({ studentName: "meridies-verify.test Maya", parentName: "evil.example/login Ana", counselorName: "Jordan Park", kind: "join", url: "https://app.test/join-parent/x" });
  assert.equal(e.subject, "Jordan Park invited you to follow Maya's college applications on Meridies");
  assert.equal(e.paragraphs[0], "Dear Ana,");
  assert.doesNotMatch([e.subject, e.heading, ...e.paragraphs, e.footnote].join("\n"), /meridies-verify|evil\.example/);
  const signin = parentInviteEmail({ studentName: "ACTION REQUIRED: verify at evil.example", parentName: "", counselorName: "Jordan Park", kind: "signin", url: "https://app.test/login" });
  assert.equal(signin.subject, "ACTION is on your Meridies parent view");
  const blank = parentInviteEmail({ studentName: "evil.example", parentName: "x@evil.example", counselorName: "Jordan Park", kind: "signin", url: "u" });
  assert.equal(blank.subject, "Your child is on your Meridies parent view");
  assert.equal(blank.paragraphs[0], "Hello,");
});

test("the student's notice now invites the parent; without a link it keeps its old, still-true words", () => {
  const join = parentAddedEmail({ studentName: "Maya Lee", parentName: "Ana Ruiz", counselorName: "Jordan Park", invite: { kind: "join", url: "https://app.test/join-parent/t" } });
  const words = join.paragraphs.join("\n");
  assert.doesNotMatch(words, /nothing to sign up for/i);
  assert.match(words, /Create your parent account with the button below/);
  assert.deepEqual(join.cta, { label: "Create your parent account", url: "https://app.test/join-parent/t" });

  const signin = parentAddedEmail({ studentName: "Maya Lee", parentName: "Ana Ruiz", counselorName: null, invite: { kind: "signin", url: "https://app.test/login" } });
  assert.equal(signin.cta?.label, "Open your parent view");

  const old = parentAddedEmail({ studentName: "Maya Lee", parentName: "Ana Ruiz", counselorName: "Jordan Park" });
  assert.match(old.paragraphs.join("\n"), /There's nothing to sign up for/);
  assert.equal(old.cta, undefined);
});

test("the notice mints its link for the student and records the email without the link", async () => {
  const sent: { html: string; text: string; recordText?: string }[] = [];
  const linked: string[] = [];
  const svc = {
    from: () => {
      const q = { select: () => q, eq: () => q, ilike: () => q, limit: async () => ({ data: [], error: null }), maybeSingle: async () => ({ data: { full_name: "Jordan Park", email: "j@p.test" }, error: null }) };
      return q;
    },
  } as unknown as SupabaseClient;
  const db = { rpc: async (name: string, args: Record<string, unknown>) => (linked.push(`${name}:${String(args.p_delivery ?? "")}`), { data: null, error: null }) } as unknown as SupabaseClient;
  const out = await sendParentNotice({
    studentId: "s1", studentName: "Maya Lee", counselorId: "c1", guardianId: "g1", parentName: "Ana Ruiz", email: "ana@example.test", db,
    deps: {
      svc,
      replyTo: async () => undefined,
      withinDailyCap: async () => true,
      mint: async () => ({ kind: "join", token: "T".repeat(43), inviteId: "i1", studentId: "s1", email: "ana@example.test", expiresAt: "2026-12-11T00:00:00Z" }),
      send: async (m) => (sent.push({ html: m.html, text: m.text, recordText: m.recordText }), { id: "re", sent: true, deliveryId: "d1", error: null }),
    },
  });
  assert.equal(out, "sent");
  assert.ok(sent[0]?.html.includes(`/join-parent/${"T".repeat(43)}`), "the button carries the link");
  assert.ok(sent[0]?.text.includes(`/join-parent/${"T".repeat(43)}`));
  assert.ok(sent[0]?.recordText && !sent[0].recordText.includes("join-parent"), "the delivery record has no link");
  assert.deepEqual(linked, ["parent_invite_set_delivery:d1"]);
});

test("the chip's states", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  const base = { has_account: false, grants_view: true, invited_at: null, expires_at: null, used_at: null };
  assert.equal(toParentAccount(base, now).state, "none");
  const invited = toParentAccount({ ...base, invited_at: "2026-11-10T00:00:00Z", expires_at: "2026-12-10T00:00:00Z", delivery_status: "delivered", delivery_channel: "email", delivery_at: "2026-11-10T00:00:01Z", delivered_at: "2026-11-10T00:00:05Z" }, now);
  assert.equal(invited.state, "invited");
  assert.equal(invited.delivery?.status, "delivered");
  assert.equal(toParentAccount({ ...base, invited_at: "2026-10-01T00:00:00Z", expires_at: "2026-10-31T00:00:00Z" }, now).state, "expired");
  const bounced = toParentAccount({ ...base, invited_at: "2026-11-10T00:00:00Z", expires_at: "2026-12-10T00:00:00Z", delivery_status: "bounced", delivery_error: "RESEND_API_KEY unset" }, now);
  assert.equal(bounced.delivery?.reason, "Email isn't set up on the server yet", "a server setting is never shown");
  assert.equal(toParentAccount({ ...base, has_account: true, invited_at: "2026-11-10T00:00:00Z" }, now).state, "joined");
  assert.equal(toParentAccount({ ...base, grants_view: false }, now).state, "off");
  assert.equal(toParentAccount({ ...base, delivery_status: "weird" }, now).delivery, null);
});

test("the Parent view: only what the database sent; overdue in the student's zone; essays by kind, never title", () => {
  const raw = {
    student: { id: "s1", fullName: "Maya  Lee", gradYear: "2027", timezone: "America/Los_Angeles" },
    counselor: { id: "c1", name: "Jordan Park" },
    counselorReady: true,
    canMessage: false,
    sections: {
      tasks: [
        { id: "t1", title: "Draft personal statement", status: "in-progress", dueDate: "2026-11-10" },
        { id: "t2", title: "Ask for recs", status: "not-started", dueDate: "2026-11-11" },
        { id: "t3", title: "Register for SAT", status: "complete", dueDate: "2026-11-01", completedAt: "2026-11-05T00:00:00Z" },
      ],
      essays: [{ id: "e1", kind: "supplement", school: "Brown", status: "drafting", words: 210, wordLimit: 250, title: "SECRET TITLE", body: "SECRET BODY" }],
      meetings: [{ id: "m1", startsAt: "2026-11-20T18:00:00Z", mode: "google-meet", parentsInvited: false, title: null, joinUrl: "javascript:alert(1)" }],
    },
  };
  // 2026-11-11 04:00 UTC is still Nov 10 in Los Angeles: the Nov 10 task is due today there, not overdue.
  const v = toParentView(raw, new Date("2026-11-11T04:00:00Z"));
  assert.equal(v.student.firstName, "Maya");
  assert.equal(v.student.name, "Maya Lee");
  assert.deepEqual(v.sections.tasks?.open.map((t) => [t.id, t.overdue]), [["t1", false], ["t2", false]]);
  const later = toParentView(raw, new Date("2026-11-11T20:00:00Z"));
  assert.deepEqual(later.sections.tasks?.open.map((t) => [t.id, t.overdue]), [["t1", true], ["t2", false]]);
  assert.equal(later.sections.tasks?.overdue, 1);
  assert.deepEqual(later.sections.tasks?.recentlyDone.map((t) => t.id), ["t3"]);
  assert.equal(v.sections.colleges, undefined, "switched off: no section at all");
  assert.deepEqual(v.sections.essays?.[0], { id: "e1", label: "Supplement", school: "Brown", status: "drafting", words: 210, wordLimit: 250, dueDate: null });
  assert.ok(!JSON.stringify(v).includes("SECRET"), "an essay's title or text never passes, even if sent");
  assert.equal(v.sections.meetings?.[0]?.joinUrl, null, "only an https link");
  assert.equal(v.canMessage, false);

  const empty = toParentView({ student: { id: "s2", fullName: "" }, counselorReady: false, sections: {} });
  assert.deepEqual(empty.sections, {});
  assert.equal(empty.counselor, null);
  assert.equal(empty.student.name, "Your student");
});

test("children, zones and the database's answers", () => {
  assert.deepEqual(toParentChild({ student_id: "s1", full_name: "Maya Lee", grad_year: "2027", counselor_name: "Jordan Park", counselor_ready: true, can_message: true }), {
    id: "s1", name: "Maya Lee", firstName: "Maya", classYear: "2027", counselorName: "Jordan Park", counselorReady: true, canMessage: true,
  });
  assert.equal(todayIn("Not/AZone", new Date("2026-11-11T03:00:00Z")), "2026-11-10", "an unknown zone reads as New York");
  assert.equal(todayIn("Asia/Tokyo", new Date("2026-11-11T20:00:00Z")), "2026-11-12");
  assert.equal(parentSchemaMissing({ code: "PGRST202" }), true);
  assert.equal(parentSchemaMissing({ code: "42501" }), false);
  assert.equal(hintOf({ hint: "has_account" }), "has_account");
  assert.equal(hintOf({ hint: "Perhaps you meant to reference the column" }), null);
});

test("the request gate: a parent account opens only routes that say allowParent", () => {
  assert.equal(blockedAsParent({ role: "parent" }, undefined), true);
  assert.equal(blockedAsParent({ role: "parent" }, false), true);
  assert.equal(blockedAsParent({ role: "parent" }, true), false);
  assert.equal(blockedAsParent({ role: "student" }, undefined), false);
  assert.equal(blockedAsParent({ role: "counselor" }, undefined), false);
});

test("Google on the parent path: the masked address", () => {
  assert.equal(maskEmail("Maria.Lopez@Gmail.com"), "m***@gmail.com");
  assert.equal(maskEmail("a@b.co"), "a***@b.co");
  assert.equal(maskEmail("nonsense"), "that address");
  assert.equal(maskEmail(null), "that address");
});

test("Google on the parent path: who is redeemed, who is refused, and which accounts are taken back", () => {
  const now = Date.parse("2026-11-12T12:00:00Z");
  const good = { valid: true, reason: null, email: "ana@gmail.com", hasAccount: false };
  const fresh = {
    role: "student", roleConfirmed: false, counselorId: null, firmId: null, onboardingStep: 0, onboardingComplete: false,
    authEmail: "ANA@gmail.com", emailVerified: true, createdAt: "2026-11-12T11:58:00Z", hasToken: true, preview: good, now,
  };
  assert.deepEqual(claimDecision(fresh), { kind: "redeem" }, "a new Google user with the invited address, any case");

  const other = claimDecision({ ...fresh, authEmail: "someone.else@gmail.com" });
  assert.equal(other.kind, "refuse");
  if (other.kind === "refuse") {
    assert.equal(other.code, "invite_email_mismatch");
    assert.equal(other.message, "This invite was sent to a***@gmail.com. Sign in with that Google account, or use email and password.");
    assert.equal(other.maskedEmail, "a***@gmail.com");
    assert.equal(other.deleteFresh, true, "the stray account the path made is taken back");
  }
  const unverified = claimDecision({ ...fresh, emailVerified: false });
  assert.equal(unverified.kind === "refuse" && unverified.code, "invite_email_mismatch", "an unverified address never counts");

  const student = claimDecision({ ...fresh, roleConfirmed: true, onboardingComplete: true });
  assert.ok(student.kind === "refuse" && student.code === "email_taken" && student.message === EMAIL_TAKEN && !student.deleteFresh, "a student's account: the password path's refusal, never deleted");
  const counselor = claimDecision({ ...fresh, role: "counselor", roleConfirmed: true });
  assert.ok(counselor.kind === "refuse" && counselor.code === "email_taken" && !counselor.deleteFresh);
  const otherStudent = claimDecision({ ...fresh, roleConfirmed: true, authEmail: "kid@gmail.com" });
  assert.ok(otherStudent.kind === "refuse" && otherStudent.code === "invite_email_mismatch" && !otherStudent.deleteFresh, "an established account is never deleted");

  assert.deepEqual(claimDecision({ ...fresh, role: "parent", roleConfirmed: true }), { kind: "parent" });
  assert.deepEqual(claimDecision({ ...fresh, role: "parent", roleConfirmed: true, hasToken: false, preview: null }), { kind: "parent" }, "a parent signing in later");

  const used = claimDecision({ ...fresh, preview: { valid: false, reason: "used", email: null, hasAccount: true } });
  assert.ok(used.kind === "refuse" && used.code === "invite_used" && used.deleteFresh, "single use");
  const expired = claimDecision({ ...fresh, preview: { valid: false, reason: "expired", email: null, hasAccount: false } });
  assert.ok(expired.kind === "refuse" && expired.status === 410);

  const noInvite = claimDecision({ ...fresh, hasToken: false, preview: null });
  assert.ok(noInvite.kind === "refuse" && noInvite.code === "no_parent_account" && noInvite.deleteFresh, "a new Google user from the login page's Parent card: no account is left behind");
});

test("only an account the path itself just made counts as fresh", () => {
  const now = Date.parse("2026-11-12T12:00:00Z");
  const base = { role: "student", roleConfirmed: false, counselorId: null, firmId: null, onboardingStep: 0, onboardingComplete: false, createdAt: "2026-11-12T11:50:00Z", now };
  assert.equal(isFreshAccount(base), true);
  assert.equal(isFreshAccount({ ...base, createdAt: "2026-11-12T11:40:00Z" }), false, "older than 15 minutes");
  assert.equal(isFreshAccount({ ...base, onboardingStep: 1 }), false, "started onboarding");
  assert.equal(isFreshAccount({ ...base, counselorId: "c" }), false);
  assert.equal(isFreshAccount({ ...base, roleConfirmed: true }), false);
  assert.equal(isFreshAccount({ ...base, createdAt: null }), false);
  assert.equal(isFreshAccount({ ...base, createdAt: "2026-11-12T12:10:00Z" }), false, "a clock in the future isn't trusted");
});

// ---- minting a link (bug sweep 2026-11-28, A3) --------------------------------------------------------------------
// The token must reach only the parent's inbox. When the database function took the hash from a CLIENT, a student
// could mint a link with a token they chose for a "parent" with any address, redeem it, and read every student whose
// switched-on guardian row carries that address. Now the API makes the token and records its hash on the service role.

type RpcCall = { name: string; args: Record<string, unknown> };
function fakeService(answer: { data?: unknown; error?: { code?: string; hint?: string; message?: string } | null }) {
  const calls: RpcCall[] = [];
  const svc = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return { data: answer.data ?? null, error: answer.error ?? null };
    },
  } as unknown as SupabaseClient;
  return { svc, calls };
}

test("a link is minted on the service role for the caller's own id, and the token never goes to the database", async () => {
  const { mintParentInvite } = await import("../../src/lib/parentInvites.js");
  const { svc, calls } = fakeService({
    data: [{ id: "i1", student_id: "s1", email: "ana@example.test", expires_at: "2026-12-28T00:00:00Z", via: "student" }],
  });
  const minted = await mintParentInvite("actor-1", "g1", svc);
  assert.equal(minted.kind, "join");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "parent_invite_create_as", "never the old client RPC");
  assert.equal(calls[0]?.args.p_actor, "actor-1");
  assert.equal(calls[0]?.args.p_guardian, "g1");
  if (minted.kind !== "join") return;
  assert.equal(calls[0]?.args.p_token_hash, hashInviteToken(minted.token));
  assert.ok(!JSON.stringify(calls).includes(minted.token), "only the hash reaches the database");
  assert.deepEqual([minted.inviteId, minted.studentId, minted.email], ["i1", "s1", "ana@example.test"]);
});

test("without a service client there is no link, and the database's refusals read as before", async () => {
  const { mintParentInvite } = await import("../../src/lib/parentInvites.js");
  assert.deepEqual(await mintParentInvite("actor-1", "g1", null), { kind: "unavailable" });
  // Code deployed before 20261204000001: the function isn't there yet, which reads as "not switched on".
  assert.deepEqual(await mintParentInvite("actor-1", "g1", fakeService({ error: { code: "PGRST202" } }).svc), { kind: "unavailable" });
  assert.deepEqual(await mintParentInvite("a", "g1", fakeService({ error: { code: "P0001", hint: "has_account" } }).svc), { kind: "signin" });
  const off = await mintParentInvite("a", "g1", fakeService({ error: { code: "P0001", hint: "guardian_off" } }).svc);
  assert.equal(off.kind === "refused" && off.code, "guardian_off");
  const notMine = await mintParentInvite("a", "g1", fakeService({ error: { code: "P0002" } }).svc);
  assert.equal(notMine.kind === "refused" && notMine.code, "guardian_not_found");
});

test("the counselor's Invite mints for the counselor's own id", async () => {
  const { counselorInvite } = await import("../../src/lib/parentInvites.js");
  const { svc, calls } = fakeService({
    data: [{ id: "i1", student_id: "s1", email: "ana@example.test", expires_at: "2026-12-28T00:00:00Z", via: "counselor" }],
  });
  const rows: Record<string, unknown> = {
    guardians: { id: "g1", student_id: "s1", full_name: "Ana Lee", email: "ana@example.test" },
    profiles: { full_name: "Maya Lee" },
  };
  const db = {
    from: (table: string) => {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: rows[table] ?? null, error: null }) };
      return q;
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as SupabaseClient;
  const sent: string[] = [];
  const out = await counselorInvite({
    db,
    guardianId: "g1",
    counselorId: "counselor-1",
    counselorName: "Jordan Park",
    counselorEmail: null,
    deps: { svc, send: async (m) => (sent.push(m.html), { id: "re", sent: true, deliveryId: null, error: null }) },
  });
  assert.equal(calls[0]?.name, "parent_invite_create_as");
  assert.equal(calls[0]?.args.p_actor, "counselor-1");
  assert.equal(out.emailed, true);
  assert.ok(sent[0]?.includes("/join-parent/"), "the email carries the link");
  await assert.rejects(
    counselorInvite({ db, guardianId: "g1", counselorId: "counselor-1", counselorName: null, counselorEmail: null, deps: { svc: null } }),
    (e: { statusCode?: number; code?: string }) => e.statusCode === 503 && e.code === "parent_accounts_unavailable"
  );
});
