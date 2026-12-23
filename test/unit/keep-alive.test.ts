// lib/keepAlive.ts: connections to Supabase outlive undici's 4 seconds. A server on this machine counts them.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { keepAliveAgent } from "../../src/lib/keepAlive.js";

async function counted() {
  let connections = 0;
  // Node's own server announces `Keep-Alive: timeout=5`, which undici obeys; Supabase's edge announces nothing.
  const server = createServer((_req, res) => {
    res.setHeader("Connection", "keep-alive");
    res.end("ok");
  });
  server.keepAliveTimeout = 0;
  server.on("connection", () => { connections++; });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, connections: () => connections };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("this Node publishes the agent class it is built from", () => {
  // If this fails after a Node upgrade, the API still works, on 4-second connections: find where the agent went.
  assert.ok(keepAliveAgent(), "no undici agent to copy");
});

test("an idle connection is kept for the time asked and used again", async () => {
  const { server, url, connections } = await counted();
  const get = async (agent: object | undefined) => (await fetch(url, { dispatcher: agent } as RequestInit)).text();
  const short = keepAliveAgent(50);
  await get(short);
  await pause(1_500); // undici's timers tick about once a second
  await get(short);
  assert.equal(connections(), 2, "let go after its time");

  const long = keepAliveAgent(30_000);
  await get(long);
  await pause(1_500);
  await get(long);
  assert.equal(connections(), 3, "the second request used the first one's connection");
  server.closeAllConnections();
  server.close();
});

test("no agent of the known kind: fetch is left as it is", () => {
  const key = Symbol.for("undici.globalDispatcher.1");
  const holder = globalThis as Record<symbol, unknown>;
  void globalThis.Headers;
  const real = Object.getOwnPropertyDescriptor(globalThis, key)!;
  class EnvHttpProxyAgent { dispatch() {} }
  try {
    Object.defineProperty(globalThis, key, { ...real, value: new EnvHttpProxyAgent() });
    assert.equal(keepAliveAgent(), undefined, "a proxy agent must not be bypassed");
    Object.defineProperty(globalThis, key, { ...real, value: undefined });
    assert.equal(keepAliveAgent(), undefined);
  } finally {
    Object.defineProperty(globalThis, key, real);
  }
  assert.ok(holder[key]);
});
