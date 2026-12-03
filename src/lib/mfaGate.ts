/**
 * Two-step login, enforced (bug sweep 2026-11-28, P1).
 *
 * Supabase stamps every access token with an assurance level: `aal1` after a
 * password or Google sign-in, `aal2` once a second factor (the 6-digit code)
 * was checked in that session. Turning two-step login on only enrolls a
 * factor; nothing refuses an `aal1` token by itself. So the app's code box
 * could be skipped: the password alone (or Google) opened the account.
 *
 * The rule: a token below `aal2` from a user with a VERIFIED factor is
 * refused with 401 `mfa_required`; the app sends that person to the code page.
 * Users without a verified factor are unaffected.
 *
 * The database enforces the same rule (20261205000002: `private.account_open` in every table's and file's
 * approval_gate policy, and a PostgREST pre-request check for functions), so a token the API refuses opens
 * nothing through PostgREST or Storage either.
 *
 * Whether a user has a verified factor is asked of Supabase Auth with the
 * caller's own token (`GET /auth/v1/user` lists their factors), and kept for
 * `ttlMs`. Only `aal1` tokens ever ask. A stale "no factor" only lasts that
 * long, and the person who just enrolled already holds an `aal2` session.
 *
 * Pure apart from the injected loader and clock, so it is unit-tested alone.
 */

import { ProfileCache } from "./profileCache.js";

export const MFA_REQUIRED = "mfa_required";

/** How long "this user has / has no verified factor" is reused. */
export const MFA_FACTOR_CACHE_MS = 60_000;

/** The token's assurance level; anything but a clear `aal2` counts as `aal1`. */
export function tokenAal(payload: { aal?: unknown }): "aal1" | "aal2" {
  return payload.aal === "aal2" ? "aal2" : "aal1";
}

/** Supabase Auth's answer about a user's factors. `bad_token` means the token itself was refused. */
export type FactorLookup = { kind: "ok"; verified: boolean } | { kind: "bad_token" };

export type MfaGateOptions = {
  /** Reads the caller's factors with their token. Throws on an outage. */
  load: (userId: string, token: string) => Promise<FactorLookup>;
  ttlMs?: number;
  now?: () => number;
};

/** What to do with a verified token. */
export type MfaVerdict = "ok" | "mfa_required" | "bad_token";

class BadToken extends Error {}

export class MfaGate {
  private readonly cache: ProfileCache<{ verified: boolean }>;
  private readonly load: MfaGateOptions["load"];

  constructor(options: MfaGateOptions) {
    this.load = options.load;
    this.cache = new ProfileCache({ ttlMs: options.ttlMs ?? MFA_FACTOR_CACHE_MS, now: options.now });
  }

  /** Throws only when the lookup failed for a reason other than the token (an outage). */
  async check(userId: string, token: string, payload: { aal?: unknown }): Promise<MfaVerdict> {
    if (tokenAal(payload) === "aal2") return "ok";
    try {
      const state = await this.cache.get(userId, async () => {
        const r = await this.load(userId, token);
        if (r.kind === "bad_token") throw new BadToken();
        return { verified: r.verified };
      });
      return state?.verified ? "mfa_required" : "ok";
    } catch (err) {
      if (err instanceof BadToken) return "bad_token";
      throw err;
    }
  }

  /** Forget what was learned about a user (tests; a factor change made through the API). */
  evict(userId: string): void {
    this.cache.evict(userId);
  }
}

/**
 * The database's own refusal of such a token (20261205000002: `request_guard.check`, PostgREST's pre-request
 * check, raises SQLSTATE PT401 with the message `mfa_required`).
 */
export function isMfaRejectedByDatabase(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  return error?.code === "PT401" && error.message === MFA_REQUIRED;
}

/** A user object from Supabase Auth: does it list a verified factor? */
export function hasVerifiedFactor(user: { factors?: Array<{ status?: string }> | null } | null | undefined): boolean {
  return Boolean(user?.factors?.some((f) => f.status === "verified"));
}
