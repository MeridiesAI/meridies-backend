/**
 * Acceptance of the Meridies platform terms (migration 20261129000001, table platform_terms_acceptances).
 * Not agreement_acceptances: that table belongs to a Consultant's client agreements.
 *
 *   GET  /terms/status   { version, accepted, acceptedAt, required, signed? }   (`required` only for a Consultant, and
 *                        only with TERMS_UPDATE_PROMPT_ENABLED=true; the app shows its prompt then. `signed` is left
 *                        out where signatures can't be stored, so onboarding doesn't ask for one.)
 *   POST /terms/accept   { version, signerName? }  records that this user accepted that version. Idempotent. With a
 *                        typed name it also stores the signed document (migration 20261207000001); a signature
 *                        already stored is never replaced.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../env.js";
import { cleanSignerName } from "../lib/agreements.js";
import { badRequest, fromPostgrest, HttpError, unavailable } from "../lib/errors.js";
import { limit } from "../lib/limits.js";
import { isResultsNotApplied } from "../lib/resultsAvailability.js";
import { serviceClient } from "../lib/supabase.js";
import { signedDocument, termsText } from "../lib/termsDocument.js";

const acceptBody = z
  .object({ version: z.string().trim().min(1).max(40), signerName: z.string().max(200).optional() })
  .strict();
const notSwitchedOn = () => new HttpError(503, "Terms acceptance isn't switched on yet", "terms_unavailable");

/** The signature columns aren't there yet (migration 20261207000001). */
const noSignatureColumns = (e: { code?: string }) => e.code === "42703" || e.code === "PGRST204";

export const promptEnabled = (flag: string | undefined) => flag === "true";

export default async function platformTermsRoutes(app: FastifyInstance) {
  // A parent account too: the app records what they agreed to when they made it. Own row only, like everyone.
  const config = { allowPending: true, allowParent: true };

  app.get("/status", { preHandler: [app.authenticate], config }, async (request) => {
    const version = env.TERMS_VERSION;
    // Read with the service role: the approval gate hides this table from a Consultant still awaiting approval,
    // who signs during onboarding. Filtered to the caller's own verified id.
    const svc = serviceClient();
    const read = (columns: string) =>
      (svc ?? request.db)
        .from("platform_terms_acceptances")
        .select(columns)
        .eq("user_id", request.auth.userId)
        .eq("terms_version", version)
        .maybeSingle();
    let canSign = Boolean(svc);
    let { data, error } = await read(canSign ? "accepted_at, signer_name" : "accepted_at");
    if (error && noSignatureColumns(error)) {
      canSign = false;
      ({ data, error } = await read("accepted_at"));
    }
    if (error) throw isResultsNotApplied(error) || error.code === "42P01" ? notSwitchedOn() : fromPostgrest(error);
    const row = data as { accepted_at?: string; signer_name?: string | null } | null;
    const accepted = Boolean(data);
    return {
      version,
      accepted,
      acceptedAt: row?.accepted_at ?? null,
      ...(canSign ? { signed: Boolean(row?.signer_name) } : {}),
      required: !accepted && request.profile.role === "counselor" && promptEnabled(env.TERMS_UPDATE_PROMPT_ENABLED),
    };
  });

  app.post("/accept", { preHandler: [app.authenticate, limit("terms:accept", 30, 3600)], config }, async (request) => {
    const { version, signerName } = acceptBody.parse(request.body);
    // Only the version in force can be accepted: a stale page can't record an old text as current.
    if (version !== env.TERMS_VERSION) throw badRequest("Those terms have been updated. Reload and read the new version.");
    const svc = serviceClient();
    if (!svc) throw unavailable("Terms acceptance needs the service role key.");
    const failed = (e: { code?: string; message?: string }) =>
      isResultsNotApplied(e) || noSignatureColumns(e) || e.code === "42P01" ? notSwitchedOn() : fromPostgrest(e);
    const key = { user_id: request.auth.userId, terms_version: version };

    let signature: Record<string, string | null> = {};
    if (signerName !== undefined) {
      const name = cleanSignerName(signerName);
      if (!name) throw badRequest("Type your full name to sign.");
      const text = await termsText(version);
      if (!text) throw notSwitchedOn();
      const signedAt = new Date().toISOString();
      const signerEmail = request.auth.email ?? null;
      const signed = signedDocument({ text, version, signerName: name, signerEmail, userId: request.auth.userId, signedAt });
      signature = {
        accepted_at: signedAt,
        signer_name: name,
        signer_email: signerEmail,
        document: signed.document,
        document_sha256: signed.sha256,
      };
    }

    const { error } = await svc
      .from("platform_terms_acceptances")
      .upsert({ ...key, ...signature }, { onConflict: "user_id,terms_version", ignoreDuplicates: true });
    if (error) throw failed(error);
    // Accepted earlier without a name (the dashboard prompt): add the signature to that row, once.
    if (signature.signer_name) {
      const { error: signError } = await svc.from("platform_terms_acceptances").update(signature).match(key).is("signer_name", null);
      if (signError) throw failed(signError);
    }
    return { version, accepted: true };
  });
}
