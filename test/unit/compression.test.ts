import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { brotliDecompressSync } from "node:zlib";
import Fastify from "fastify";
import compress from "@fastify/compress";
import { COMPRESS_OPTIONS } from "../../src/lib/compression.js";

async function app() {
  const app = Fastify();
  await app.register(compress, COMPRESS_OPTIONS);
  const big = { rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `Student ${i}`, stage: "Discovery" })) };
  app.get("/big", async () => big);
  app.get("/small", async () => ({ ok: true }));
  app.get("/sse", (_request, reply) => {
    const sse = new PassThrough();
    reply.header("Content-Type", "text/event-stream");
    reply.send(sse);
    sse.write(`data: ${"x".repeat(4000)}\n\n`);
    sse.end();
  });
  app.get("/pdf", (_request, reply) => {
    reply.header("Content-Type", "application/pdf").send(Buffer.alloc(4000, 1));
  });
  return { app, big };
}

test("JSON over 1 KB goes out as brotli when the caller accepts it, and reads back the same", async () => {
  const { app: server, big } = await app();
  const res = await server.inject({ url: "/big", headers: { "accept-encoding": "br, gzip" } });
  assert.equal(res.headers["content-encoding"], "br");
  assert.ok(res.rawPayload.length < JSON.stringify(big).length / 4);
  assert.deepEqual(JSON.parse(brotliDecompressSync(res.rawPayload).toString("utf8")), big);
});

test("gzip for a caller without brotli; nothing for a caller that accepts neither", async () => {
  const { app: server } = await app();
  assert.equal((await server.inject({ url: "/big", headers: { "accept-encoding": "gzip" } })).headers["content-encoding"], "gzip");
  assert.equal((await server.inject({ url: "/big", headers: { "accept-encoding": "identity" } })).headers["content-encoding"], undefined);
});

test("a small answer, an event stream and a PDF are sent as they are", async () => {
  const { app: server } = await app();
  for (const url of ["/small", "/sse", "/pdf"]) {
    const res = await server.inject({ url, headers: { "accept-encoding": "br, gzip" } });
    assert.equal(res.headers["content-encoding"], undefined, url);
  }
  const sse = await server.inject({ url: "/sse", headers: { "accept-encoding": "br, gzip" } });
  assert.ok(sse.payload.startsWith("data: xxx"));
});
