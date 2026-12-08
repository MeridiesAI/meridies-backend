/**
 * The document a person signs: the platform terms of one version (legal/<version>/, copied from
 * meridies-landing's content/legal/) followed by their signature block. When the website's text changes,
 * add a new version folder and set TERMS_VERSION; never edit a folder people have signed.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/** Shown beside the signature box in the app (components/legal/TermsSignature.tsx). Keep the two identical. */
export const TERMS_CONSENT_SENTENCE =
  "I have read and agree to the Meridies Terms of Service, Student Data Addendum and Privacy Policy. " +
  "I have authority to accept them for my practice or school. Typing my full name is my signature.";

const PARTS = ["terms", "student-data-addendum", "privacy"] as const;

/** Null when there is no text for that version: nothing can be signed that we don't hold. */
export async function termsText(version: string): Promise<string | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) return null;
  try {
    const parts = await Promise.all(
      PARTS.map((part) => readFile(new URL(`../../legal/${version}/${part}.md`, import.meta.url), "utf8"))
    );
    return parts.map((p) => p.trim()).join("\n\n---\n\n");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function signedDocument(input: {
  text: string;
  version: string;
  signerName: string;
  signerEmail: string | null;
  userId: string;
  signedAt: string;
}): { document: string; sha256: string } {
  const document = [
    input.text,
    "---",
    "## Signature",
    TERMS_CONSENT_SENTENCE,
    [
      `Signed (typed name): ${input.signerName}`,
      `Account email: ${input.signerEmail ?? "not recorded"}`,
      `Account id: ${input.userId}`,
      `Terms version: ${input.version}`,
      `Signed at (UTC): ${input.signedAt}`,
    ].join("  \n"),
  ].join("\n\n");
  return { document, sha256: createHash("sha256").update(document, "utf8").digest("hex") };
}
