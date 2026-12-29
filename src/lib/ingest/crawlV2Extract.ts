/**
 * Crawl v2, stage 3: extract with Haiku (spec "Data pipeline" -> "Crawl: three stages", and "Majors" layer 2).
 *
 * The pages that passed both filters go to the model PAGES_PER_CALL at a time (spec: about 10 pages per call). One
 * call reads them and returns what the v1 extraction returns (core features and opportunities, grounded by
 * lib/ingest/collegeFeatures.ts `groundExtraction`, every rule unchanged) plus `major_aliases`: each undergraduate
 * major as the college names it, mapped to the nearest 4-digit CIP 2020 group (lib/cipCodes.ts, the codes
 * `college_fields_of_study` uses). Grounded the same way: no verbatim quote from its own page, no item.
 *
 * Calls for one college are merged (`mergeGrounded`): duplicates across pages are one item (features by key, the
 * page with the higher relevance first; opportunities by `opportunityKey`; aliases by `aliasKey`).
 */

import { normalizeForQuote, quoteIsOn } from "../collegeSiteInfo.js";
import { CIP_GROUPS } from "../cipCodes.js";
import {
  buildExtractionRequest,
  EXTRACTION_SCHEMA,
  EXTRACTION_SYSTEM,
  groundExtraction,
  nameIsOnPage,
  opportunityKey,
  type Dropped,
  type ExtractionRequest,
  type Grounded,
  type ShownPage,
} from "./collegeFeatures.js";

/** Pages per Haiku call (spec, "Crawl budget": 60 pages = about 6 calls a college). */
export const PAGES_PER_CALL = 10;
const MAX_ALIASES_PER_CALL = 80;
const MAX_LOCAL_NAME_CHARS = 120;
const MAX_ALIAS_QUOTE_CHARS = 300;
/** v1's one call answers in 8,000 tokens over ten pages; the alias list needs room too. */
const MAX_OUTPUT_TOKENS_V2 = 12_000;

const CIP_SET: ReadonlySet<string> = new Set(CIP_GROUPS.map((g) => g[0]));
/** A 4-digit CIP 2020 group this repo knows ("1107"); "11.07" is read as "1107". */
export function cipGroupOf(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const digits = code.trim().replace(/^(\d{2})\.(\d{2})(?:\d{2})?$/, "$1$2");
  return /^\d{4}$/.test(digits) && CIP_SET.has(digits) ? digits : null;
}

/** The title of a CIP group, for display; null for an unknown code. */
export function cipTitle(code: string): string | null {
  return CIP_GROUPS.find((g) => g[0] === code)?.[1] ?? null;
}

// ---- The request -----------------------------------------------------------------------------

export const EXTRACTION_SCHEMA_V2 = {
  ...EXTRACTION_SCHEMA,
  properties: {
    ...EXTRACTION_SCHEMA.properties,
    major_aliases: {
      type: "array",
      maxItems: MAX_ALIASES_PER_CALL,
      items: {
        type: "object",
        properties: {
          local_name: { type: "string", maxLength: MAX_LOCAL_NAME_CHARS },
          cip_code: { type: "string", maxLength: 7 },
          quote: { type: "string", maxLength: MAX_ALIAS_QUOTE_CHARS },
          source_url: { type: "string" },
        },
        required: ["local_name", "cip_code", "quote", "source_url"],
      },
    },
  },
  required: ["core_features", "opportunities", "major_aliases"],
} as const;

export const EXTRACTION_SYSTEM_V2 = [
  EXTRACTION_SYSTEM,
  "",
  "3. major_aliases: every undergraduate major (bachelor's degree program) the pages name, as this college writes it, mapped to the nearest 4-digit CIP 2020 group of the US Classification of Instructional Programs.",
  '- `local_name`: the major exactly as the page writes it ("Computational Media", "Human Biology").',
  '- `cip_code`: the 4-digit CIP 2020 group, written "NN.NN" ("11.07" Computer Science, "26.01" Biology, General, "45.10" Political Science and Government). Pick the closest group; leave the major out when none fits well (an interdisciplinary or one-of-a-kind program belongs in opportunities instead).',
  "- Leave out minors, certificates, concentrations inside a major, graduate degrees and course names.",
  "- `quote`: an exact passage from that page naming the major (at most 200 characters), and `source_url` as above. A major whose quote is not on its page is thrown away.",
].join("\n");

const TOOL_NAME_V2 = "college_features_v2";

/** One call: the request as data (Batch-ready like v1's) and the pages it shows, which its answer is grounded against. */
export type V2Call = { request: ExtractionRequest; pages: ShownPage[] };

/** The pages in calls of PAGES_PER_CALL, in order. */
export function buildV2Requests(college: { id: string; name: string }, shown: ShownPage[], model: string): V2Call[] {
  const out: V2Call[] = [];
  for (let i = 0; i < shown.length; i += PAGES_PER_CALL) {
    const pages = shown.slice(i, i + PAGES_PER_CALL);
    const base = buildExtractionRequest(college, pages, model);
    out.push({
      request: {
        ...base,
        customId: `${college.id}:${i / PAGES_PER_CALL}`,
        system: EXTRACTION_SYSTEM_V2,
        toolName: TOOL_NAME_V2,
        schema: EXTRACTION_SCHEMA_V2 as unknown as Record<string, unknown>,
        maxTokens: MAX_OUTPUT_TOKENS_V2,
      },
      pages,
    });
  }
  return out;
}

// ---- Grounding the aliases ---------------------------------------------------------------------

export type GroundedAlias = { localName: string; cipCode: string; quote: string; sourceUrl: string };
export type AliasDropped = { unknownPage: number; noQuote: number; nameNotOnPage: number; quoteNotAbout: number; unknownCip: number; invalid: number; duplicate: number };

const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** How alias rows are matched: the local name folded like an opportunity's. */
export const aliasKey = (localName: string) => opportunityKey(localName);

/**
 * The model's `major_aliases`, kept only when: the CIP group exists (`cipGroupOf`), the cited page is one shown this
 * call, the quote is on that page (`quoteIsOn`), the local name is on that page (`nameIsOnPage`) and inside the quote.
 * First per `aliasKey`. Never throws.
 */
export function groundAliases(raw: unknown, pages: ShownPage[]): { aliases: GroundedAlias[]; dropped: AliasDropped } {
  const dropped: AliasDropped = { unknownPage: 0, noQuote: 0, nameNotOnPage: 0, quoteNotAbout: 0, unknownCip: 0, invalid: 0, duplicate: 0 };
  const aliases: GroundedAlias[] = [];
  if (!isRecord(raw) || !Array.isArray(raw.major_aliases)) return { aliases, dropped };
  const hays = new Map(pages.map((p) => [p.url, normalizeForQuote(p.text)]));
  const seen = new Set<string>();
  for (const item of raw.major_aliases.slice(0, MAX_ALIASES_PER_CALL)) {
    if (!isRecord(item) || typeof item.local_name !== "string" || typeof item.quote !== "string" || typeof item.source_url !== "string") {
      dropped.invalid++;
      continue;
    }
    const localName = clean(item.local_name).slice(0, MAX_LOCAL_NAME_CHARS);
    if (localName.length < 2) {
      dropped.invalid++;
      continue;
    }
    const cip = cipGroupOf(item.cip_code);
    if (!cip) {
      dropped.unknownCip++;
      continue;
    }
    const hay = hays.get(item.source_url);
    if (hay === undefined) {
      dropped.unknownPage++;
      continue;
    }
    const quote = clean(item.quote).slice(0, MAX_ALIAS_QUOTE_CHARS);
    if (!quoteIsOn(quote, hay)) {
      dropped.noQuote++;
      continue;
    }
    if (!nameIsOnPage(localName, hay)) {
      dropped.nameNotOnPage++;
      continue;
    }
    if (!normalizeForQuote(quote).includes(normalizeForQuote(localName))) {
      dropped.quoteNotAbout++;
      continue;
    }
    const key = aliasKey(localName);
    if (!key || seen.has(key)) {
      dropped.duplicate++;
      continue;
    }
    seen.add(key);
    aliases.push({ localName, cipCode: cip, quote, sourceUrl: item.source_url });
  }
  return { aliases, dropped };
}

// ---- Merging a college's calls -----------------------------------------------------------------

export type CallResult = { grounded: Grounded; aliases: ReturnType<typeof groundAliases> };
export type Merged = {
  features: Grounded["features"];
  opportunities: Grounded["opportunities"];
  aliases: GroundedAlias[];
  notForUndergraduates: string[];
  dropped: Dropped;
  aliasDropped: AliasDropped;
  quotesRepaired: number;
  pagesReattached: number;
  samples: Grounded["samples"];
};

/** Ground one call's raw answer: v1's rules for features and opportunities, `groundAliases` for the aliases. */
export function groundCall(raw: unknown, shown: ShownPage[], collegeName: string): CallResult {
  return { grounded: groundExtraction(raw, shown, { collegeName }), aliases: groundAliases(raw, shown) };
}

/**
 * One college's calls as one result, in call order (calls are built best page first): the first feature per key,
 * the first opportunity per `opportunityKey`, the first alias per `aliasKey`; a repeat counts as `duplicate`.
 */
export function mergeGrounded(calls: CallResult[]): Merged {
  const out: Merged = {
    features: [],
    opportunities: [],
    aliases: [],
    notForUndergraduates: [],
    dropped: {
      unknownKey: 0, unknownCategory: 0, unknownPage: 0, noQuote: 0, nameNotOnPage: 0, madeUpFigure: 0, nameOnlyQuote: 0,
      quoteNotAbout: 0, headingOnly: 0, notUndergraduate: 0, offTopic: 0, categoryLabel: 0, externalAward: 0, campusLife: 0,
      invalid: 0, duplicate: 0,
    },
    aliasDropped: { unknownPage: 0, noQuote: 0, nameNotOnPage: 0, quoteNotAbout: 0, unknownCip: 0, invalid: 0, duplicate: 0 },
    quotesRepaired: 0,
    pagesReattached: 0,
    samples: [],
  };
  const featureKeys = new Set<string>();
  const oppKeys = new Set<string>();
  const aliasKeys = new Set<string>();
  for (const c of calls) {
    const g = c.grounded;
    for (const k of Object.keys(out.dropped) as Array<keyof Dropped>) out.dropped[k] += g.dropped[k];
    for (const k of Object.keys(out.aliasDropped) as Array<keyof AliasDropped>) out.aliasDropped[k] += c.aliases.dropped[k];
    out.quotesRepaired += g.quotesRepaired;
    out.pagesReattached += g.pagesReattached;
    for (const s of g.samples) if (out.samples.filter((x) => x.reason === s.reason).length < 2) out.samples.push(s);
    out.notForUndergraduates.push(...g.notForUndergraduates);
    for (const f of g.features) {
      if (featureKeys.has(f.key)) {
        out.dropped.duplicate++;
        continue;
      }
      featureKeys.add(f.key);
      out.features.push(f);
    }
    for (const o of g.opportunities) {
      const k = opportunityKey(o.name);
      if (oppKeys.has(k)) {
        out.dropped.duplicate++;
        continue;
      }
      oppKeys.add(k);
      out.opportunities.push(o);
    }
    for (const a of c.aliases.aliases) {
      const k = aliasKey(a.localName);
      if (aliasKeys.has(k)) {
        out.aliasDropped.duplicate++;
        continue;
      }
      aliasKeys.add(k);
      out.aliases.push(a);
    }
  }
  return out;
}

// ---- Storing the aliases -----------------------------------------------------------------------

/** A `college_major_aliases` row as the crawl reads it. */
export type ExistingAlias = { id: string; name_key: string; cip_code: string; corrected_at: string | null; source_url: string | null; active: boolean };

export type AliasPlan = {
  inserts: GroundedAlias[];
  /** Seen again: quote, page and last_seen_at refreshed; the CIP code only when no counselor corrected it. */
  updates: Array<{ id: string; found: GroundedAlias; keepCip: boolean }>;
};

/**
 * How this run's aliases change the college's rows, matched on `name_key`. A row a counselor corrected
 * (`corrected_at`) keeps its CIP code forever: the crawl refreshes its quote and page but never the mapping. Rows the
 * run didn't see are left alone (a majors page that drops a name is rare; the counselor can correct, and the next
 * slice can age rows out like opportunities if it turns out to matter).
 */
export function planAliases(existing: ExistingAlias[], found: GroundedAlias[]): AliasPlan {
  const byKey = new Map(existing.map((e) => [e.name_key, e]));
  const plan: AliasPlan = { inserts: [], updates: [] };
  for (const f of found) {
    const e = byKey.get(aliasKey(f.localName));
    if (!e) plan.inserts.push(f);
    else plan.updates.push({ id: e.id, found: f, keepCip: e.corrected_at !== null });
  }
  return plan;
}
