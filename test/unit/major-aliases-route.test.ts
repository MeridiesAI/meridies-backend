// /colleges/:id/major-aliases: the list (read as the caller, no corrector id) and the counselor's one-click correction
// through correct_major_alias (run as the caller). Fastify with a fake request database; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

const { HttpError } = await import("../../src/lib/errors.js");
const { default: majorAliasRoutes, ALIAS_COLUMNS } = await import("../../src/routes/majorAliases.js");

type Row = Record<string, unknown>;
const ME = "00000000-0000-4000-8000-000000000001";
const COLLEGE = "00000000-0000-4000-8000-0000000000c1";
const ALIAS = "00000000-0000-4000-8000-0000000000a1";

type State = { rows?: Row[]; selectError?: { code: string; message: string }; rpcError?: { code: string; message: string }; rpcCalls: Array<[string, Row]>; selects: string[] };

function fakeDb(state: State) {
  const from = (table: string) => {
    assert.equal(table, "college_major_aliases");
    const chain: Record<string, unknown> = {};
    const self = new Proxy(chain, {
      get(_t, prop) {
        if (prop === "then") {
          return (ok: (v: unknown) => unknown) =>
            Promise.resolve(state.selectError ? { data: null, error: state.selectError } : { data: state.rows ?? [], error: null }).then(ok);
        }
        return (...args: unknown[]) => {
          if (prop === "select") state.selects.push(String(args[0]));
          return self;
        };
      },
    });
    return self;
  };
  const rpc = async (name: string, args: Row) => {
    state.rpcCalls.push([name, args]);
    if (state.rpcError) return { data: null, error: state.rpcError };
    if (name === "revert_major_alias") return { data: { id: ALIAS, cip_code: "0901", previous: "1107", corrected: false }, error: null };
    return { data: { id: ALIAS, cip_code: args.p_cip_code, previous: "0901", changed: true }, error: null };
  };
  return { from, rpc } as unknown as FastifyRequest["db"];
}

async function build(state: State, role = "counselor") {
  const app = Fastify();
  app.decorate("authenticate", async (request: FastifyRequest, _reply: FastifyReply) => {
    request.auth = { userId: ME, token: "t" } as FastifyRequest["auth"];
    request.profile = { id: ME, role } as unknown as FastifyRequest["profile"];
    request.db = fakeDb(state);
  });
  app.setErrorHandler((err: Error, _request, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    if ((err as { name?: string }).name === "ZodError") return reply.code(400).send({ error: "bad request" });
    return reply.code(500).send({ error: String(err) });
  });
  app.register(majorAliasRoutes, { prefix: "/colleges" });
  await app.ready();
  return app;
}
const fresh = (over: Partial<State> = {}): State => ({ rpcCalls: [], selects: [], ...over });

test("the list reads the granted columns only and says corrected, never who", async () => {
  const state = fresh({
    rows: [{ id: ALIAS, college_id: COLLEGE, local_name: "Computational Media", cip_code: "1107", quote: "q", source_url: "https://x.edu/m", corrected_at: "2026-12-20T00:00:00Z", last_seen_at: null }],
  });
  const app = await build(state, "student");
  const res = await app.inject({ method: "GET", url: `/colleges/${COLLEGE}/major-aliases` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(state.selects, [ALIAS_COLUMNS]);
  assert.ok(!ALIAS_COLUMNS.includes("corrected_by"));
  const body = res.json() as { aliases: Row[] };
  assert.equal(body.aliases[0]!.corrected, true);
  assert.equal(body.aliases[0]!.cipCode, "1107");
  assert.equal(typeof body.aliases[0]!.cipTitle, "string");
  assert.ok(!("correctedBy" in body.aliases[0]!));
});

test("without the migration the list answers 503 major_aliases_unavailable", async () => {
  const app = await build(fresh({ selectError: { code: "42P01", message: "missing" } }));
  const res = await app.inject({ method: "GET", url: `/colleges/${COLLEGE}/major-aliases` });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "major_aliases_unavailable");
});

test("a counselor's correction normalizes the code and runs as the caller", async () => {
  const state = fresh();
  const app = await build(state);
  const res = await app.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/correct`, payload: { cipCode: "11.07", note: "It's computing" } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(state.rpcCalls, [["correct_major_alias", { p_alias_id: ALIAS, p_college_id: COLLEGE, p_cip_code: "1107", p_note: "It's computing" }]]);
  assert.deepEqual(res.json(), { id: ALIAS, cipCode: "1107", cipTitle: res.json().cipTitle, previousCipCode: "0901", changed: true, corrected: true });
});

test("a code that isn't a CIP group is refused before the database; unknown keys too", async () => {
  const state = fresh();
  const app = await build(state);
  const bad = await app.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/correct`, payload: { cipCode: "9999" } });
  assert.equal(bad.statusCode, 400);
  const extra = await app.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/correct`, payload: { cipCode: "1107", cip_code: "1107" } });
  assert.equal(extra.statusCode, 400);
  assert.equal(state.rpcCalls.length, 0);
});

test("a student can't correct; the database's refusals map to 403, 404 and 503", async () => {
  const student = await build(fresh(), "student");
  assert.equal((await student.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/correct`, payload: { cipCode: "1107" } })).statusCode, 403);
  for (const [code, status] of [["42501", 403], ["P0002", 404], ["PGRST202", 503], ["22023", 400]] as const) {
    const app = await build(fresh({ rpcError: { code, message: "x" } }));
    const res = await app.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/correct`, payload: { cipCode: "1107" } });
    assert.equal(res.statusCode, status, code);
  }
});

test("a catalog editor's undo runs revert_major_alias as the caller; the database decides who is an editor", async () => {
  const state = fresh();
  const app = await build(state, "counselor");
  const res = await app.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/revert`, payload: { note: "Wrong group" } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(state.rpcCalls, [["revert_major_alias", { p_alias_id: ALIAS, p_college_id: COLLEGE, p_note: "Wrong group" }]]);
  assert.deepEqual(res.json(), { id: ALIAS, cipCode: "0901", cipTitle: res.json().cipTitle, previousCipCode: "1107", corrected: false });
  for (const [code, status] of [["42501", 403], ["P0002", 404], ["PGRST202", 503], ["22023", 400]] as const) {
    const refused = await build(fresh({ rpcError: { code, message: "x" } }));
    const r = await refused.inject({ method: "POST", url: `/colleges/${COLLEGE}/major-aliases/${ALIAS}/revert`, payload: {} });
    assert.equal(r.statusCode, status, code);
  }
});
