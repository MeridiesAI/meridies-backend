import assert from "node:assert/strict";
import { test } from "node:test";
import { hashLinkCode, newLinkCode } from "../../src/routes/matchSync.js";

test("a link code is 8 characters from the unambiguous alphabet", () => {
  for (let i = 0; i < 200; i++) assert.match(newLinkCode(), /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
});

test("typing a code with spaces, dashes or lower case hashes the same", () => {
  assert.equal(hashLinkCode("abcd-2345"), hashLinkCode("ABCD 2345"));
  assert.notEqual(hashLinkCode("ABCD2345"), hashLinkCode("ABCD2346"));
});
