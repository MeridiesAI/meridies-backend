import assert from "node:assert/strict";
import test from "node:test";
import {
  invitationDocumentBody,
  moveStagedDocuments,
  stagedDocumentSources,
  stagedPathOk,
  toInvitationDocument,
} from "../../src/lib/invitationDocuments.js";

const C = "6b898b7d-0abf-447d-bc9d-2b47bd9c5731";
const I = "9acde249-47c8-4553-b194-37cbab069252";

test("a staged path is the counselor's own id, the invitation's id, then one file name", () => {
  assert.equal(stagedPathOk(`${C}/${I}/1-transcript.pdf`, C, I), true);
  assert.equal(stagedPathOk(`${C}/${I}/`, C, I), false, "no file name");
  assert.equal(stagedPathOk(`${C}/${I}/sub/1-a.pdf`, C, I), false, "no deeper folders");
  assert.equal(stagedPathOk(`${I}/${I}/1-a.pdf`, C, I), false, "someone else's id");
  assert.equal(stagedPathOk(`${C}/${C}/1-a.pdf`, C, I), false, "another invitation");
  assert.equal(stagedPathOk(`unfiled/1-a.pdf`, C, I), false);
});

test("the body takes a known kind, defaults to other, and refuses anything else", () => {
  const ok = invitationDocumentBody.parse({ storagePath: "x/y/z.pdf", filename: "z.pdf" });
  assert.equal(ok.kind, "other");
  assert.equal(invitationDocumentBody.safeParse({ storagePath: "x", filename: "z.pdf", kind: "diary" }).success, false);
  assert.equal(invitationDocumentBody.safeParse({ storagePath: "x", filename: "z.pdf", studentId: C }).success, false, "strict");
});

test("the DTO never carries the counselor id or the bucket", () => {
  const dto = toInvitationDocument({
    id: "d", invitation_id: I, counselor_id: C, bucket: "student-documents", storage_path: "p", filename: "f.pdf",
    title: null, mime_type: null, size_bytes: "12", kind: "resume", created_at: "2026-11-14T00:00:00Z",
  });
  assert.deepEqual(Object.keys(dto).sort(), ["createdAt", "filename", "id", "invitationId", "kind", "mimeType", "sizeBytes", "storagePath", "title"]);
  assert.equal(dto.sizeBytes, 12);
});

// ---- which replaced invitations' staged files follow a new one (bug sweep 2026-11-28, A1) ----------------------------
// Parents often share one address: Mia is invited, her files are staged, then her brother Leo is invited at the same
// address. The new invitation revokes Mia's, and her transcript must not go with it.
const inv = (id: string, full_name: string | null) => ({ id, full_name });

test("stagedDocumentSources: the Resend's own invitation moves, whatever the names say", () => {
  assert.deepEqual(stagedDocumentSources([inv("old", "Mia Chen")], { newFullName: "Mia Chen", resendOf: "old" }), ["old"]);
  assert.deepEqual(stagedDocumentSources([inv("old", null)], { newFullName: null, resendOf: "old" }), ["old"], "a nameless invitation's Resend");
});

test("stagedDocumentSources: a second send with the same name moves, ignoring case and spacing", () => {
  assert.deepEqual(stagedDocumentSources([inv("old", "Mia Chen")], { newFullName: "  mia   CHEN " }), ["old"]);
});

test("stagedDocumentSources: a sibling at the same address (a different name) gets none of them", () => {
  assert.deepEqual(stagedDocumentSources([inv("mia", "Mia Chen")], { newFullName: "Leo Chen" }), []);
  assert.deepEqual(stagedDocumentSources([inv("mia", "Mia Chen")], { newFullName: "Leo Chen", resendOf: "another" }), [], "a Resend of a different invitation");
});

test("stagedDocumentSources: a blank or missing name on either side moves nothing", () => {
  // Unknown counts as someone else (sameStudentName, the rule pickInfoToCarry and accept_invitation use): the files
  // stay on the replaced invitation, where the counselor can still see them, rather than risk a sibling's record.
  assert.deepEqual(stagedDocumentSources([inv("old", "Mia Chen")], { newFullName: null }), [], "the new invitation has no name");
  assert.deepEqual(stagedDocumentSources([inv("old", "Mia Chen")], { newFullName: "   " }), [], "the new name is blank");
  assert.deepEqual(stagedDocumentSources([inv("old", null)], { newFullName: "Mia Chen" }), [], "the old invitation has no name");
  assert.deepEqual(stagedDocumentSources([inv("old", null)], { newFullName: null }), [], "two blanks are not the same student");
  assert.deepEqual(stagedDocumentSources([inv("old", "")], { newFullName: "" }), []);
});

test("stagedDocumentSources: of several replaced invitations, only the Resend's and the same-name ones", () => {
  const rows = [inv("a", "Mia Chen"), inv("b", "Leo Chen"), inv("c", null), inv("d", "mia chen")];
  assert.deepEqual(stagedDocumentSources(rows, { newFullName: "Mia Chen" }), ["a", "d"]);
  assert.deepEqual(stagedDocumentSources(rows, { newFullName: "Mia Chen", resendOf: "c" }), ["a", "c", "d"]);
  assert.deepEqual(stagedDocumentSources([], { newFullName: "Mia Chen", resendOf: "a" }), []);
});

/** A request whose readiness probe succeeds and whose staged-row update records what it was asked to move. */
const moveRequest = (calls: unknown[], update: { error?: { code: string } | null } = {}, warned: unknown[] = []) =>
  ({
    auth: { userId: C },
    log: { warn: (...a: unknown[]) => warned.push(a) },
    db: {
      from: (table: string) => ({
        select: () => ({ limit: async () => ({ error: null }) }),
        update: (values: unknown) => ({
          eq: (column: string, value: unknown) => ({
            in: async (inColumn: string, ids: unknown) => {
              calls.push({ table, values, eq: [column, value], in: [inColumn, ids] });
              return { error: null, ...update };
            },
          }),
        }),
      }),
    },
  }) as never;

test("moveStagedDocuments: moves only the same student's rows, scoped to the counselor", async () => {
  const calls: unknown[] = [];
  await moveStagedDocuments(moveRequest(calls), [inv("mia", "Mia Chen"), inv("leo", "Leo Chen")], "new", { newFullName: "Mia Chen" });
  assert.deepEqual(calls, [
    { table: "invitation_documents", values: { invitation_id: "new" }, eq: ["counselor_id", C], in: ["invitation_id", ["mia"]] },
  ]);
});

test("moveStagedDocuments: a Resend moves its own invitation's rows, even with no name", async () => {
  const calls: { in: unknown }[] = [];
  await moveStagedDocuments(moveRequest(calls), [inv("old", null)], "new", { newFullName: null, resendOf: "old" });
  assert.deepEqual(calls.map((c) => c.in), [["invitation_id", ["old"]]]);
});

test("moveStagedDocuments: a sibling, a missing name or nothing replaced moves nothing", async () => {
  const calls: unknown[] = [];
  await moveStagedDocuments(moveRequest(calls), [inv("mia", "Mia Chen")], "leo", { newFullName: "Leo Chen" });
  await moveStagedDocuments(moveRequest(calls), [inv("mia", "Mia Chen")], "new", { newFullName: null });
  await moveStagedDocuments(moveRequest(calls), [], "new", { newFullName: "Mia Chen" });
  assert.deepEqual(calls, []);
});

test("moveStagedDocuments: a failed update warns and never throws", async () => {
  const calls: unknown[] = [];
  const warned: unknown[] = [];
  await moveStagedDocuments(moveRequest(calls, { error: { code: "57014" } }, warned), [inv("mia", "Mia Chen")], "new", { newFullName: "Mia Chen" });
  assert.equal(calls.length, 1);
  assert.equal(warned.length, 1);
});
