import type { FastifyCompressOptions } from "@fastify/compress";

/**
 * How the API compresses its answers (registered in app.ts).
 *
 * JSON over 1 KB goes out compressed, brotli at quality 4 (the plugin's
 * default, cheap enough per request) or gzip, whichever the caller accepts.
 * The API used to send every answer uncompressed: a counselor's card
 * summaries for 60 students were ~140 KB of JSON, ~12 KB as brotli.
 *
 * JSON only, plus what mime-db already marks compressible (HTML, CSV, plain
 * text). Never an event stream: AxIS and chat answer with
 * `text/event-stream`, which must reach the browser as it is written, and
 * mime-db doesn't list it, so this pattern is the only way it could match.
 */
export const COMPRESS_OPTIONS: FastifyCompressOptions = {
  customTypes: /(?:\+|\/)json(?:;|$)/u,
  threshold: 1024,
};
