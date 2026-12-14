// The signed copy of the platform terms (lib/termsDocument.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { env } from "../../src/env.js";
import { TERMS_CONSENT_SENTENCE, signedDocument, termsText } from "../../src/lib/termsDocument.js";

test("the version in force has all three documents", async () => {
  const text = await termsText(env.TERMS_VERSION);
  assert.ok(text);
  for (const heading of ["# Terms of Service", "# Student Data Addendum", "# Privacy Policy"]) assert.ok(text.includes(heading), heading);
});

test("a version we hold no text for can't be signed", async () => {
  assert.equal(await termsText("9.9"), null);
  assert.equal(await termsText(".."), null);
});

test("the signed copy carries the name, the consent sentence and its own hash", () => {
  const { document, sha256 } = signedDocument({
    text: "THE TERMS",
    version: "1.0",
    signerName: "Jordan Lee",
    signerEmail: "jordan@example.com",
    userId: "u1",
    signedAt: "2026-12-07T00:00:00.000Z",
  });
  assert.ok(document.startsWith("THE TERMS"));
  assert.ok(document.includes("Signed (typed name): Jordan Lee"));
  assert.ok(document.includes(TERMS_CONSENT_SENTENCE));
  assert.equal(sha256, createHash("sha256").update(document, "utf8").digest("hex"));
});
