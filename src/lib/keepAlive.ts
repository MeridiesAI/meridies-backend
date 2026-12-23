/**
 * Keeping the connections to Supabase open between requests.
 *
 * Node's fetch (undici) closes a connection 4 seconds after its last answer
 * unless the server says otherwise, and Supabase's edge doesn't say. So the
 * first call after any short pause paid for a new TCP and TLS handshake, two
 * or three round trips before the request itself, and a page that asks for ten
 * things at once paid it on ten connections.
 *
 * Supabase sits behind Cloudflare, which closes a client's idle connection
 * after 400 seconds and can't be told otherwise
 * (developers.cloudflare.com/fundamentals/reference/connection-limits). We let
 * go well before that, so a request is never written to a connection the other
 * end is closing. A server that sends `Keep-Alive: timeout=N` is still obeyed.
 *
 * Node bundles undici but doesn't export it, and adding the package for one
 * constructor would put a second copy beside the one fetch uses. The agent
 * fetch uses is published under a registered symbol (it is how the undici
 * package and Node's fetch find each other), so its class is taken from there.
 * If a Node release moves it, or something replaced it with another kind of
 * agent (a proxy), this answers undefined and fetch keeps its default.
 */

/** How long an idle connection to Supabase stays open. */
export const KEEP_ALIVE_MS = 60_000;

type AgentOptions = { keepAliveTimeout: number };
type AgentClass = new (options: AgentOptions) => object;

const GLOBAL_AGENT = Symbol.for("undici.globalDispatcher.1");

/** An agent of fetch's own kind that keeps idle connections for `ms`; undefined when there is none to copy. */
export function keepAliveAgent(ms: number = KEEP_ALIVE_MS): object | undefined {
  // Touching a fetch class loads Node's undici, which publishes its agent.
  void globalThis.Headers;
  const agent = (globalThis as Record<symbol, unknown>)[GLOBAL_AGENT] as { constructor?: unknown; dispatch?: unknown } | undefined;
  const Agent = agent?.constructor;
  if (typeof Agent !== "function" || Agent.name !== "Agent" || typeof agent?.dispatch !== "function") return undefined;
  try {
    return new (Agent as AgentClass)({ keepAliveTimeout: ms });
  } catch {
    return undefined;
  }
}
