// heldInvitationIds (bug sweep 2026-11-28, A2; 20261216000007): which accepted invitations' staged files and
// details are held because another account joined. Degrades to "none held" without the column.
import assert from "node:assert/strict";
import test from "node:test";
import { heldInvitationIds } from "../../src/lib/invites.js";

const req = (result: { data?: unknown; error?: unknown }, warned: unknown[] = [], calls: string[] = []) =>
  ({
    auth: { userId: "counselor-1" },
    log: { warn: (o: unknown) => warned.push(o) },
    db: {
      from: () => ({
        select: () => ({
          eq: (col: string, v: string) => {
            calls.push(`${col}=${v}`);
            return {
              in: () => ({
                not: async (col2: string, op: string, v2: unknown) => {
                  calls.push(`${col2} ${op} ${v2}`);
                  return { data: null, error: null, ...result };
                },
              }),
            };
          },
        }),
      }),
    },
  }) as never;

test("heldInvitationIds: the ids the database says are held, scoped to the caller", async () => {
  const calls: string[] = [];
  const out = await heldInvitationIds(req({ data: [{ id: "a" }] }, [], calls), ["a", "b"]);
  assert.deepEqual([...out], ["a"]);
  assert.deepEqual(calls, ["counselor_id=counselor-1", "staged_held_at is null"]);
});

test("heldInvitationIds: a missing column reads as none held, quietly; another failure warns", async () => {
  const warned: unknown[] = [];
  assert.equal((await heldInvitationIds(req({ error: { code: "42703" } }, warned), ["a"])).size, 0);
  assert.equal((await heldInvitationIds(req({ error: { code: "PGRST204" } }, warned), ["a"])).size, 0);
  assert.deepEqual(warned, []);
  assert.equal((await heldInvitationIds(req({ error: { code: "57014" } }, warned), ["a"])).size, 0);
  assert.deepEqual(warned, [{ code: "57014" }]);
});

test("heldInvitationIds: no ids asks nothing", async () => {
  const calls: string[] = [];
  assert.equal((await heldInvitationIds(req({}, [], calls), [])).size, 0);
  assert.deepEqual(calls, []);
});
