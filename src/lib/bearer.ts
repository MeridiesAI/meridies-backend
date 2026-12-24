/**
 * Who a bearer token belongs to. One place verifies a Supabase access token
 * against the project's JWKS, for the two that ask on every request: the rate
 * limiter's key (plugins/rateLimit.ts, before any route) and
 * `app.authenticate` (plugins/supabaseAuth.ts).
 *
 * A signature check costs about 0.2 ms of CPU, and an access token is sent
 * with every call for an hour, so a token that verified is remembered: the
 * second ask of the same request, and the requests after it, reuse the answer.
 *
 *   - Keyed by the whole token, so the answer is only ever the one this exact
 *     string would get again; it holds the token's own claims and nothing
 *     about the person (role, approval and two-step login are asked elsewhere,
 *     every time they were before).
 *   - Never past the token's `exp`, and for at most TOKEN_REUSE_MS, so a
 *     signing key taken out of the JWKS outlives jose's own copy of the key
 *     set (ten minutes) by no more than that.
 *   - A token that fails is never remembered.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { env } from "../env.js";

const ISSUER = `${env.SUPABASE_URL}/auth/v1`;
const JWKS = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

/** How long a verified token's claims are reused. */
export const TOKEN_REUSE_MS = 60_000;
const MAX_TOKENS = 5000;

export type VerifiedClaims = Readonly<JWTPayload>;
type Verify = (token: string) => Promise<JWTPayload>;

/** The remembering itself, apart from the key set and the clock so it can be tested. */
export class TokenVerifier {
  private readonly seen = new Map<string, { claims: VerifiedClaims; until: number }>();
  constructor(
    private readonly verify: Verify,
    private readonly now: () => number = Date.now
  ) {}

  get size(): number {
    return this.seen.size;
  }

  /** The token's claims. Throws what `jwtVerify` throws (lib/authFaults.ts tells a bad token from an outage). */
  async claims(token: string): Promise<VerifiedClaims> {
    const known = this.seen.get(token);
    if (known) {
      if (this.now() < known.until) return known.claims;
      this.seen.delete(token);
    }
    const claims = Object.freeze(await this.verify(token));
    // Supabase stamps `exp` on every token; one without it is verified each time.
    const until = Math.min((claims.exp ?? 0) * 1000, this.now() + TOKEN_REUSE_MS);
    if (until > this.now()) {
      if (this.seen.size >= MAX_TOKENS) this.makeRoom();
      this.seen.set(token, { claims, until });
    }
    return claims;
  }

  /** Ended ones first, then the oldest (the map keeps the order they came in). */
  private makeRoom(): void {
    const now = this.now();
    for (const [token, entry] of this.seen) if (entry.until <= now) this.seen.delete(token);
    for (const token of this.seen.keys()) {
      if (this.seen.size < MAX_TOKENS) return;
      this.seen.delete(token);
    }
  }
}

const verifier = new TokenVerifier(async (token) => {
  // Supabase stamps "authenticated" as the audience for signed-in users.
  const { payload } = await jwtVerify(token, JWKS, { issuer: ISSUER, audience: "authenticated" });
  return payload;
});

/** The claims of a token that verifies; throws otherwise. */
export const verifiedClaims = (token: string): Promise<VerifiedClaims> => verifier.claims(token);

/** Fetch the key set now, so the first signed-in request after a deploy doesn't wait for it. */
export const warmKeySet = (): Promise<void> => JWKS.reload();

/** The token in an Authorization header, or null when there isn't one. */
export function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, value] = header.split(" ");
  if (!value || scheme.toLowerCase() !== "bearer") return null;
  return value.trim() || null;
}

/**
 * The token's user id when it verifies; null for no token or a bad one. It
 * decides nothing about access. The signature is checked because an unverified
 * subject would let a caller pick their own rate-limit bucket.
 */
export async function verifiedSubject(header: string | undefined): Promise<string | null> {
  const token = bearer(header);
  if (!token) return null;
  try {
    return (await verifiedClaims(token)).sub ?? null;
  } catch {
    return null;
  }
}
