/**
 * /colleges/:id/major-aliases   a college's own names for its majors (crawl v2, spec "Majors" layer 2) and the
 * counselor's one-click correction of a name's CIP mapping (20261229830001).
 *
 *   GET  /colleges/:id/major-aliases                       any signed-in user (catalog data, read as the caller under
 *                                                          RLS and the column grant): the active names with their
 *                                                          4-digit CIP group, its title, the quote and page, and
 *                                                          whether a counselor corrected it (never who)
 *   POST /colleges/:id/major-aliases/:aliasId/correct      an approved counselor: { cipCode, note? } re-points the
 *                                                          name to another CIP group at once. The correction is kept:
 *                                                          recorded in college_major_alias_corrections and never
 *                                                          overwritten by the crawl. The catalog change proposal
 *                                                          pattern (routes/collegeIntel.ts /proposals) applied in one
 *                                                          step: the write is one SECURITY DEFINER function run AS the
 *                                                          caller (correct_major_alias), which locks the row, checks
 *                                                          the caller is an approved counselor and records old and new.
 *   POST /colleges/:id/major-aliases/:aliasId/revert       a Meridies catalog editor: { note? } undoes the latest
 *                                                          correction (revert_major_alias, as the caller), recorded
 *                                                          like one. Undoing the only correction hands the row back
 *                                                          to the crawl. A correction is immediate for everyone, so a
 *                                                          wrong one needs an undo that isn't another correction.
 *
 * Without the migration both answer 503 major_aliases_unavailable.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { badRequest, forbidden, fromPostgrest, HttpError, notFound } from "../lib/errors.js";
import { requireRole } from "../lib/guards.js";
import { cipGroupOf, cipTitle } from "../lib/ingest/crawlV2Extract.js";
import { limit } from "../lib/limits.js";

type Row = Record<string, unknown>;
const uuid = z.string().uuid();

/** The columns a client may read (the grant leaves out corrected_by). */
export const ALIAS_COLUMNS = "id, college_id, local_name, cip_code, quote, source_url, corrected_at, last_seen_at";

const MISSING = new Set(["42P01", "42703", "42883", "PGRST200", "PGRST202", "PGRST204", "PGRST205"]);
const unavailableAliases = () => new HttpError(503, "Major names aren't switched on yet", "major_aliases_unavailable");

export type MajorAliasDto = {
  id: string;
  localName: string;
  cipCode: string;
  cipTitle: string | null;
  quote: string | null;
  sourceUrl: string | null;
  corrected: boolean;
  lastSeenAt: string | null;
};

export function toAliasDto(r: Row): MajorAliasDto {
  const code = String(r.cip_code);
  return {
    id: String(r.id),
    localName: String(r.local_name),
    cipCode: code,
    cipTitle: cipTitle(code),
    quote: (r.quote as string | null) ?? null,
    sourceUrl: (r.source_url as string | null) ?? null,
    corrected: r.corrected_at !== null && r.corrected_at !== undefined,
    lastSeenAt: (r.last_seen_at as string | null) ?? null,
  };
}

export default async function majorAliasRoutes(app: FastifyInstance) {
  app.get("/:id/major-aliases", { preHandler: [app.authenticate, limit("colleges:major-aliases", 240, 60)] }, async (request) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const { data, error } = await request.db
      .from("college_major_aliases")
      .select(ALIAS_COLUMNS)
      .eq("college_id", id)
      .eq("active", true)
      .order("local_name", { ascending: true })
      .limit(500);
    if (error) {
      if (MISSING.has(error.code ?? "")) throw unavailableAliases();
      throw fromPostgrest(error);
    }
    return { aliases: ((data ?? []) as Row[]).map(toAliasDto) };
  });

  app.post(
    "/:id/major-aliases/:aliasId/correct",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("colleges:major-alias-correct", 60, 3600)] },
    async (request) => {
      const { id, aliasId } = z.object({ id: uuid, aliasId: uuid }).parse(request.params);
      const b = z
        .object({ cipCode: z.string().trim().min(4).max(7), note: z.string().trim().max(500).optional() })
        .strict()
        .parse(request.body);
      // Only a CIP 2020 group this repo knows ("11.07" or "1107"); the database checks the shape again.
      const cip = cipGroupOf(b.cipCode);
      if (!cip) throw badRequest("That isn't a 4-digit CIP 2020 group");

      const rpc = await request.db.rpc("correct_major_alias", { p_alias_id: aliasId, p_college_id: id, p_cip_code: cip, p_note: b.note || null });
      if (rpc.error) {
        const code = rpc.error.code ?? "";
        if (MISSING.has(code)) throw unavailableAliases();
        if (code === "42501") throw forbidden("Only an approved consultant can correct a major mapping");
        if (code === "P0002") throw notFound("That major name isn't on this college");
        if (code === "22023") throw badRequest("That correction isn't valid");
        throw fromPostgrest(rpc.error);
      }
      const out = (rpc.data ?? {}) as Row;
      return {
        id: aliasId,
        cipCode: String(out.cip_code ?? cip),
        cipTitle: cipTitle(String(out.cip_code ?? cip)),
        previousCipCode: out.previous ? String(out.previous) : null,
        changed: out.changed === true,
        corrected: true,
      };
    }
  );

  app.post(
    "/:id/major-aliases/:aliasId/revert",
    { preHandler: [app.authenticate, limit("colleges:major-alias-revert", 60, 3600)] },
    async (request) => {
      const { id, aliasId } = z.object({ id: uuid, aliasId: uuid }).parse(request.params);
      const b = z
        .object({ note: z.string().trim().max(500).optional() })
        .strict()
        .parse(request.body ?? {});
      // Who is a catalog editor is checked in the database (public.catalog_editors), as the caller.
      const rpc = await request.db.rpc("revert_major_alias", { p_alias_id: aliasId, p_college_id: id, p_note: b.note || null });
      if (rpc.error) {
        const code = rpc.error.code ?? "";
        if (MISSING.has(code)) throw unavailableAliases();
        if (code === "42501") throw forbidden("Only a catalog editor can undo a major mapping correction");
        if (code === "P0002") throw notFound("That major name isn't on this college");
        if (code === "22023") throw badRequest("That mapping has no correction to undo");
        throw fromPostgrest(rpc.error);
      }
      const out = (rpc.data ?? {}) as Row;
      const code = String(out.cip_code ?? "");
      return {
        id: aliasId,
        cipCode: code,
        cipTitle: cipTitle(code),
        previousCipCode: out.previous ? String(out.previous) : null,
        corrected: out.corrected === true,
      };
    }
  );
}
