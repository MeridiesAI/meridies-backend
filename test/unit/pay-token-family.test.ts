// Pay tokens and the family flag (bug sweep 2026-11-28, A7 follow-up; migration 20261217000001), on fake clients:
// mintPayLink records through mint_pay_token_as on the service client with the flag it is given, falls back to the
// old insert on the caller's client only while the function is missing, and never on any other error; payTokenFor
// reads the flag, and reads a token as not the family's while the column is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

process.env.PUBLIC_API_URL ??= "https://api.example.test";
const { mintPayLink, payTokenFor, hashToken } = await import("../../src/lib/stripePractice.js");

type Err = { code: string } | null;
type Calls = { rpc: Array<[string, Record<string, unknown>]>; inserts: Array<Record<string, unknown>> };

function fakeSvc(rpcError: Err, calls: Calls): SupabaseClient {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push([name, args]);
      return { error: rpcError };
    },
    from: () => {
      throw new Error("the service client must not write the table directly");
    },
  } as unknown as SupabaseClient;
}

function fakeCaller(calls: Calls, insertError: Err = null): SupabaseClient {
  return {
    from: (table: string) => {
      assert.equal(table, "pipeline_pay_tokens");
      return {
        insert: async (row: Record<string, unknown>) => {
          calls.inserts.push(row);
          return { error: insertError };
        },
      };
    },
  } as unknown as SupabaseClient;
}

const INVOICE = "22222222-2222-4222-8222-222222222222";
const ACTOR = "33333333-3333-4333-8333-333333333333";
const tokenOf = (url: string) => /\/pay\/([A-Za-z0-9_-]{43})$/.exec(url)?.[1] ?? "";

test("a family token goes through mint_pay_token_as with the flag, for the actor, with the link's hash", async () => {
  const calls: Calls = { rpc: [], inserts: [] };
  const url = await mintPayLink(fakeSvc(null, calls), INVOICE, ACTOR, { sentToFamily: true, fallback: fakeCaller(calls) });
  assert.equal(calls.inserts.length, 0);
  assert.equal(calls.rpc.length, 1);
  const [name, args] = calls.rpc[0];
  assert.equal(name, "mint_pay_token_as");
  assert.deepEqual(args, { p_actor: ACTOR, p_invoice: INVOICE, p_token_hash: hashToken(tokenOf(url)), p_sent_to_family: true });
});

test("Copy pay link's token says false", async () => {
  const calls: Calls = { rpc: [], inserts: [] };
  await mintPayLink(fakeSvc(null, calls), INVOICE, ACTOR, { sentToFamily: false, fallback: fakeCaller(calls) });
  assert.equal(calls.rpc[0][1].p_sent_to_family, false);
});

test("before the migration (no function) it records the old way on the caller's client, without the flag", async () => {
  const calls: Calls = { rpc: [], inserts: [] };
  const url = await mintPayLink(fakeSvc({ code: "PGRST202" }, calls), INVOICE, ACTOR, { sentToFamily: true, fallback: fakeCaller(calls) });
  assert.deepEqual(calls.inserts, [{ token_hash: hashToken(tokenOf(url)), invoice_id: INVOICE, created_by: ACTOR }]);
});

test("a refusal from the function is an error, never a fallback insert", async () => {
  for (const code of ["P0002", "42501", "22023"]) {
    const calls: Calls = { rpc: [], inserts: [] };
    await assert.rejects(mintPayLink(fakeSvc({ code }, calls), INVOICE, ACTOR, { sentToFamily: true, fallback: fakeCaller(calls) }), /mint pay link/);
    assert.equal(calls.inserts.length, 0, code);
  }
});

function fakeReader(withColumn: boolean, sentToFamily: unknown): SupabaseClient {
  return {
    from: (table: string) => ({
      select: (cols: string) => ({
        eq: () => ({
          maybeSingle: async () => {
            if (table === "pipeline_invoices") return { data: { id: INVOICE, contact_id: "c" }, error: null };
            if (cols.includes("sent_to_family") && !withColumn) return { data: null, error: { code: "42703" } };
            return { data: cols.includes("sent_to_family") ? { invoice_id: INVOICE, sent_to_family: sentToFamily } : { invoice_id: INVOICE }, error: null };
          },
        }),
      }),
    }),
  } as unknown as SupabaseClient;
}

test("payTokenFor reads the flag, and reads a token as not the family's without the column", async () => {
  assert.equal((await payTokenFor(fakeReader(true, true), "t"))?.sentToFamily, true);
  assert.equal((await payTokenFor(fakeReader(true, false), "t"))?.sentToFamily, false);
  assert.equal((await payTokenFor(fakeReader(true, null), "t"))?.sentToFamily, false);
  const old = await payTokenFor(fakeReader(false, true), "t");
  assert.equal(old?.invoice.id, INVOICE);
  assert.equal(old?.sentToFamily, false);
});
