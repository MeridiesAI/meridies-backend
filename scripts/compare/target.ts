/**
 * Which database the comparison may read. Local by default; any other host only when the person running it names
 * that exact host (--i-know-target=<host>), because src/env.ts auto-loads .env and in the main checkout that file
 * points at PRODUCTION. Production runs are a person's step, never Claude's.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type TargetVerdict = { ok: true; host: string; local: boolean } | { ok: false; host: string | null; reason: string };

export function checkTarget(supabaseUrl: string | undefined, named: string | null): TargetVerdict {
  let host: string;
  try {
    const url = new URL(String(supabaseUrl ?? ""));
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
    host = url.hostname.toLowerCase();
  } catch {
    return { ok: false, host: null, reason: "SUPABASE_URL is not an http(s) URL." };
  }
  const local = LOCAL_HOSTS.has(host);
  if (local) return { ok: true, host, local };
  if (named?.trim().toLowerCase() === host) return { ok: true, host, local };
  return {
    ok: false,
    host,
    reason:
      `Refusing to read ${host}: it is not a local Supabase. A run against a deployed database is a person's step; ` +
      `it needs --i-know-target=${host} (or COMPARE_TARGET_HOST=${host}).` +
      (named ? ` You named ${named}, which is not the target.` : ""),
  };
}
