/**
 * Files auto-sort: which category an uploaded file goes in, from its name and its printed text
 * (`lib/documentGuess.ts`, no model). Two callers:
 *
 * - `POST /files/documents/guess` reads the bytes of a file the counselor is about to file, so the filing
 *   popup can open with its category, and when it is clear its student, already chosen (the counselor can still
 *   change both).
 * - `POST /files/documents` without a `kind` (a student's My documents, a hand-in, a Profile Update paperclip)
 *   reads the object it just registered, on the caller's own client, and files it under the guess.
 *
 * The bytes and the text are read in memory and dropped; only the label is kept. A file past the byte cap, or
 * one that can't be read, is sorted by its filename alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { extractorFor, guessText, textOf } from "./documentExtraction.js";
import { guessKind, type KindGuess } from "./documentGuess.js";
import { guessStudent, type StudentGuess, type StudentOnRoster } from "./documentStudent.js";
import { readPages } from "./oneCallRead.js";
import { downloadCapped } from "./storageDownload.js";
import { isSafeStoragePath } from "./storagePath.js";

/** The most the guess reads of one file. A resume, list, transcript or essay is far smaller. */
export const SORT_MAX_BYTES = 10 * 1024 * 1024;

/** Every documents.kind; a guess is always one of them. */
export type DocumentKind =
  | "transcript" | "resume" | "essay" | "test-report" | "award-letter" | "financial" | "common-app" | "other"
  | "recommendation-letter" | "activity-list" | "iep-504" | "counselor-only";

const readable = (bytes: Uint8Array) => bytes.byteLength > 0 && bytes.byteLength <= SORT_MAX_BYTES;

async function kindAndText(bytes: Uint8Array, filename: string, mimeType: string | null): Promise<{ guess: KindGuess; text: string | null }> {
  const text = readable(bytes) ? await guessText(bytes, mimeType ?? "", filename).catch(() => null) : null;
  return { guess: guessKind({ filename, mimeType, text }), text };
}

/** The guess for these bytes (empty: the filename alone). Never throws: an unreadable file is a filename guess. */
export async function sortBytes(bytes: Uint8Array, filename: string, mimeType: string | null): Promise<KindGuess> {
  return (await kindAndText(bytes, filename, mimeType)).guess;
}

/**
 * The caller's own students to match a file against, read on their own client. Archived ones come too, marked: they
 * are never suggested, but an archived Maya Chen means "Maya Chen" isn't clearly the active one. Null when the read fails.
 */
export async function studentsToMatch(db: SupabaseClient, counselorId: string): Promise<StudentOnRoster[] | null> {
  const { data, error } = await readPages((from, to) =>
    db.from("profiles").select("id, full_name, archived_at").eq("counselor_id", counselorId).eq("role", "student").order("id").range(from, to)
  );
  if (error) return null;
  return data.map((r) => ({ id: String(r.id), name: (r.full_name as string | null) ?? null, active: r.archived_at == null }));
}

/**
 * The category and, when it is clear, the student (`lib/documentStudent.ts`) for a file about to be filed. The
 * category reads the first pages; a student found there is checked against the whole file before they are suggested,
 * so a second student's transcript on page 9 means no suggestion. A file that can be read but wasn't (locked, too
 * slow) gets none either. An image or a file too big to send has only its name to go on.
 */
export async function sortForFiling(
  bytes: Uint8Array,
  filename: string,
  mimeType: string | null,
  roster: readonly StudentOnRoster[] | null
): Promise<KindGuess & { student: StudentGuess | null }> {
  const { guess, text } = await kindAndText(bytes, filename, mimeType);
  const match = (t: string | null) => (roster ? guessStudent({ filename, text: t, kind: guess.kind, roster }) : null);
  let student = match(text);
  const extractor = extractorFor(mimeType, filename);
  if (student && extractor !== "none" && readable(bytes)) {
    const whole = await textOf(extractor, bytes, filename, mimeType, { priority: "high", waitMs: 20_000 }).catch(() => ({ text: null }));
    student = whole.text === null ? null : match(whole.text);
  }
  return { ...guess, student };
}

/** The guess for an object already in the documents bucket, read on `db` (the caller's client, so Storage RLS applies). */
export async function sortStoredObject(
  db: SupabaseClient,
  bucket: string,
  storagePath: string,
  filename: string,
  mimeType: string | null
): Promise<KindGuess> {
  if (!isSafeStoragePath(storagePath)) return guessKind({ filename, mimeType, text: null });
  const dl = await downloadCapped(db, bucket, storagePath, SORT_MAX_BYTES);
  return sortBytes(dl.status === "ok" ? new Uint8Array(dl.bytes.buffer, dl.bytes.byteOffset, dl.bytes.byteLength) : new Uint8Array(), filename, mimeType);
}

/** The kind a guess files under: its own, or "other" when it had none. */
export function kindOfGuess(guess: KindGuess): DocumentKind {
  return guess.kind ?? "other";
}
