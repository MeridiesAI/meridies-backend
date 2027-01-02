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

// --- legal/1.2 (the text on meridiesai.com from 2027-01-04, effective 2027-02-03) ---------------------------------------------------

import { readFile } from "node:fs/promises";

const sha = async (version: string, part: string) =>
  createHash("sha256").update(await readFile(new URL(`../../legal/${version}/${part}.md`, import.meta.url))).digest("hex");

test("new signatures are for version 1.2 unless TERMS_VERSION says otherwise", () => {
  assert.equal(env.TERMS_VERSION, process.env.TERMS_VERSION?.trim() || "1.2");
});

test("legal/1.0 is exactly what earlier signers signed: never edited", async () => {
  const pinned: Record<string, string> = {
    "privacy": "c2732b97d1cb5d791da3692c39c929f16b0107a4961f1a6031db8258423984cb",
    "student-data-addendum": "192081b2b73b8c43225a8b5558843479cb1e62822cd188d05ea264f5f25a23bd",
    "terms": "33f4e9dd0bf5cd9caf68c22dddd50f24bfeb3ea752cb3ecef7afb412c1298dfd",
  };
  for (const [part, hash] of Object.entries(pinned)) assert.equal(await sha("1.0", part), hash, `legal/1.0/${part}.md changed`);
});

test("legal/1.1 is exactly what earlier signers signed: never edited", async () => {
  const pinned: Record<string, string> = {
    "privacy": "39153adc4c2353b541d1919aa3edcfd22fa3f1cbbba451c2fcc30aadff13310f",
    "student-data-addendum": "ab03f913d5ccfb743332fdce7d1153e693a52a7f30c8ae0509d81f7fa2bb0104",
    "terms": "f4c3282be02a573026505f52b9b46d62731dd2e04e34637da0715ac928961657",
  };
  for (const [part, hash] of Object.entries(pinned)) assert.equal(await sha("1.1", part), hash, `legal/1.1/${part}.md changed`);
});

test("1.2 has all three documents and differs from 1.1", async () => {
  const [old, now] = await Promise.all([termsText("1.1"), termsText("1.2")]);
  assert.ok(old && now);
  for (const heading of ["# Terms of Service", "# Student Data Addendum", "# Privacy Policy"]) assert.ok(now.includes(heading), heading);
  assert.notEqual(now, old);
  assert.ok(now.includes("Effective February 3, 2027"));
});

test("a signature made now records 1.2 and its own text; an old 1.1 copy is untouched by it", async () => {
  const input = { signerName: "Jordan Lee", signerEmail: "j@example.com", userId: "u1", signedAt: "2027-01-05T00:00:00.000Z" };
  const old = signedDocument({ ...input, text: (await termsText("1.1"))!, version: "1.1" });
  const now = signedDocument({ ...input, text: (await termsText("1.2"))!, version: "1.2" });
  assert.ok(now.document.includes("Terms version: 1.2"));
  assert.ok(old.document.includes("Terms version: 1.1"));
  assert.notEqual(now.sha256, old.sha256);
  // Building the new one doesn't change the old one: signing the same inputs for 1.1 again gives the same hash.
  assert.equal(signedDocument({ ...input, text: (await termsText("1.1"))!, version: "1.1" }).sha256, old.sha256);
});
