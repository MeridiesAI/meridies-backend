/**
 * The college catalog held in memory, and the search over it.
 *
 * `buildCatalog` turns one `college_catalog_snapshot` answer (migration
 * 20261223400001) into arrays and small inverted indexes; `searchCatalog`
 * answers what `public.search_colleges` answers, `matchCatalogNames` what
 * `public.match_college_names` answers, from memory in about a millisecond.
 * The SQL functions stay the definition: this is a port of them, rule for
 * rule, and anything it can't reproduce exactly (a letter the database's
 * accent table doesn't map, a filter it doesn't know) returns null so the
 * caller asks SQL. A change to the ranking in SQL has to be made here too
 * (test/unit/college-catalog.test.ts holds answers recorded from the SQL).
 *
 * Pure: no database, no clock. Loading, refreshing and who may use it are
 * lib/collegeCatalogStore.ts.
 */

type Row = Record<string, unknown>;

// ---- The snapshot, as college_catalog_snapshot() writes it --------------------------------------

type StatsTuple = [
  admitRate: number | null, sat25: number | null, sat75: number | null, act25: number | null, act75: number | null,
  avgNetPrice: number | null, netPriceByIncome: Record<string, number | null> | null, enrollment: number | null,
  verifiedAt: string | null, dataYear: string | null, control: string | null, locale: number | null, hbcu: boolean,
  hsi: boolean, womenOnly: boolean, religious: number | null, latitude: number | null, longitude: number | null,
];

type SchoolTuple = [
  id: string, name: string, slug: string, aka: string[] | null, initials: string | null, brandColor: string | null,
  city: string | null, state: string | null, control: string | null, size: number | null, acceptanceRate: number | null,
  testPolicy: string | null, website: string | null, deadlines: Record<string, unknown> | null, unitid: number | null,
  searchName: string, searchAka: string, searchAkaList: string[], words: string[], nameRank: number, storedAt: number, stats: StatsTuple | null,
];

export type CatalogSnapshot = {
  version: string;
  colleges: SchoolTuple[];
  /** CIP code, title, lower-case title, the title's words, and the schools (by position) offering it. */
  programs: [cip: string, title: string, lower: string, words: string[], at: number[]][];
  lists: Row[];
  ratings: [collegeId: string, kind: string, rating: number][];
  facts: [collegeId: string, netPriceByIncome: unknown][];
  factors: [collegeId: string, testPolicy: string | null][];
  policies: [collegeId: string, superscore: string | null, cssProfile: boolean | null, stars: boolean | null][];
  photos: [string, string, string, number | null, number | null, string, string, string | null, string, string | null][];
  logos: [collegeId: string, storagePath: string | null, checkedAt: string][];
  facets: unknown;
  letters: Record<string, string> | null;
};

/** One school: its rows with their column names, as PostgREST would answer them, so the same serializers read both. */
export type CatalogSchool = {
  /** Its place by name, which is its index in `schools`. */
  readonly pos: number;
  /** Its place in the table, the order a read that names none comes back in. */
  readonly storedAt: number;
  readonly id: string;
  /** COLLEGE_CARD_COLUMNS, and `unitid`. */
  readonly card: Readonly<Row>;
  /** The college_stats columns a card or the search reads; null when the school has no row. */
  readonly stats: Readonly<Row> | null;
  /** Its college_list_profiles row. */
  readonly list: Readonly<Row> | null;
  /** college_admission_factors.test_policy; undefined when the school has no row. */
  readonly factorPolicy: string | null | undefined;
  /** college_profile_facts.net_price_by_income; undefined when the school has no facts row (it isn't "profiled"). */
  readonly factsNetPrice: unknown;
  readonly profiled: boolean;
  readonly needRating: number | null;
  readonly meritRating: number | null;
  readonly photo: Readonly<Row> | null;
  readonly logo: { readonly college_id: string; readonly storage_path: string | null; readonly checked_at: string } | null;
};

/** What the filters and the fit estimate compare, already coalesced as search_colleges coalesces it. */
type Facts = {
  nameRank: number;
  searchName: string;
  searchAka: string;
  akaList: string[];
  state: string | null;
  testPolicy: string | null;
  admitRate: number | null;
  enrollment: number | null;
  control: string | null;
  locale: number | null;
  hbcu: boolean;
  hsi: boolean;
  womenOnly: boolean;
  religious: number | null;
  lat: number | null;
  lng: number | null;
  satMid: number | null;
  gpaMid: number | null;
  avgNetPrice: number | null;
  bands: Record<string, number | null> | null;
  superscore: string | null;
  cssProfile: boolean | null;
  stars: boolean | null;
};

/** Which schools have a key, and each school's own list, both as flat arrays. */
type TrigramIndex = {
  /** trigram id -> positions of the schools whose text has it. */
  postings: Int32Array[];
  /** Every trigram id of every text, in order; school p's are ids[start[p]] to ids[start[p + 1]]. */
  ids: Int32Array;
  start: Int32Array;
  /** How many different trigrams each text has. */
  distinct: Int32Array;
};

type WordIndex = { words: string[]; postings: number[][] };

export type Catalog = {
  readonly version: string;
  readonly schools: readonly CatalogSchool[];
  readonly byId: ReadonlyMap<string, CatalogSchool>;
  readonly bySlug: ReadonlyMap<string, CatalogSchool>;
  readonly facets: unknown;
  /** Schools with a list profile, in the table's own order. */
  readonly listed: readonly CatalogSchool[];
  /** Internal to this file. */
  readonly index: {
    facts: Facts[];
    letters: ReadonlyMap<string, string>;
    trigramIds: Map<string, number>;
    name: TrigramIndex;
    aka: TrigramIndex;
    docs: WordIndex;
    programs: { cip: string; title: string; lower: string; words: string[]; at: number[] }[];
    programsOf: number[][];
    byName: Map<string, number[]>;
    byAka: Map<string, number[]>;
    byAkaTight: Map<string, number[]>;
    /** Scratch for one search; nothing here awaits, so one set is enough. */
    flag: Uint8Array;
    last: Int32Array;
  };
};

// ---- Text, as Postgres reads it ----------------------------------------------------------------

/**
 * private.search_norm: accents off, lower case, apostrophes dropped, every
 * other run of punctuation one space. Null when a letter isn't in the
 * database's own table (`letters`), because then only the database knows.
 */
export function searchNorm(text: string, letters: ReadonlyMap<string, string>): string | null {
  let plain = "";
  for (const ch of text) {
    if (ch <= "\u007f") plain += ch;
    else {
      const to = letters.get(ch);
      if (to === undefined) return null;
      plain += to;
    }
  }
  return plain
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/^ +| +$/g, "");
}

/** pg_trgm's trigrams of normalized text, in order, repeats kept: each word padded with two spaces before and one after. */
export function trigramsOf(text: string): string[] {
  const out: string[] = [];
  for (const word of text.split(" ")) {
    if (!word) continue;
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.push(padded.slice(i, i + 3));
  }
  return out;
}

/** pg_trgm's CALCSML, in the same single precision. */
const shareOf = (count: number, len1: number, len2: number): number => Math.fround(count / (len1 + len2 - count));

/**
 * pg_trgm's word_similarity: the query's trigrams against the best run of the
 * text's. `flag` marks the query's trigram ids, `ulen1` is how many different
 * ones it has. A straight port of iterate_word_similarity (trgm_op.c).
 */
function wordSimilarity(ids: Int32Array, from: number, to: number, ulen1: number, flag: Uint8Array, last: Int32Array): number {
  let lower = -1;
  let ulen2 = 0;
  let count = 0;
  let best = 0;
  for (let i = from; i < to; i++) {
    const t = ids[i]!;
    const found = flag[t] === 1;
    if (lower >= 0 || found) {
      if (last[t]! < 0) {
        ulen2++;
        if (found) count++;
      }
      last[t] = i;
    }
    if (!found) continue;

    if (lower === -1) {
      lower = i;
      ulen2 = 1;
    }
    let current = shareOf(count, ulen1, ulen2);
    // Would the run be closer if it started later?
    let tmpCount = count;
    let tmpUlen2 = ulen2;
    const previousLower = lower;
    for (let at = previousLower; at <= i; at++) {
      const similarity = shareOf(tmpCount, ulen1, tmpUlen2);
      if (similarity > current) {
        current = similarity;
        ulen2 = tmpUlen2;
        lower = at;
        count = tmpCount;
      }
      const u = ids[at]!;
      if (last[u] === at) {
        tmpUlen2--;
        if (flag[u] === 1) tmpCount--;
      }
    }
    if (current > best) best = current;
    for (let at = previousLower; at < lower; at++) {
      const u = ids[at]!;
      if (last[u] === at) last[u] = -1;
    }
  }
  for (let i = from; i < to; i++) last[ids[i]!] = -1;
  return best;
}

// ---- Building ----------------------------------------------------------------------------------

function trigramIndex(texts: string[], known: Map<string, number>): TrigramIndex {
  const lists: number[][] = [];
  const flat: number[] = [];
  const start = new Int32Array(texts.length + 1);
  const distinct = new Int32Array(texts.length);
  texts.forEach((text, pos) => {
    const seen = new Set<number>();
    for (const t of trigramsOf(text)) {
      let id = known.get(t);
      if (id === undefined) known.set(t, (id = known.size));
      flat.push(id);
      if (seen.has(id)) continue;
      seen.add(id);
      (lists[id] ??= []).push(pos);
    }
    distinct[pos] = seen.size;
    start[pos + 1] = flat.length;
  });
  return { postings: Array.from(lists, (l) => Int32Array.from(l ?? [])), ids: Int32Array.from(flat), start, distinct };
}

function wordIndex(docs: string[][]): WordIndex {
  const by = new Map<string, number[]>();
  docs.forEach((words, pos) => {
    for (const w of new Set(words)) {
      const list = by.get(w);
      if (list) list.push(pos);
      else by.set(w, [pos]);
    }
  });
  const words = [...by.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { words, postings: words.map((w) => by.get(w)!) };
}

function group(entries: Iterable<[string, number]>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const [key, pos] of entries) {
    const list = out.get(key);
    if (!list) out.set(key, [pos]);
    else if (list[list.length - 1] !== pos) list.push(pos);
  }
  return out;
}

/** `pause` is awaited between steps, so building 5,000 schools never holds other requests for long. */
export async function buildCatalog(s: CatalogSnapshot, pause: () => Promise<void> = async () => {}): Promise<Catalog> {
  const listBy = new Map(s.lists.map((l) => [String(l.college_id), l]));
  const factorBy = new Map(s.factors);
  const factsBy = new Map(s.facts);
  const policyBy = new Map(s.policies.map((p) => [p[0], p]));
  const need = new Map<string, number>();
  const merit = new Map<string, number>();
  for (const [id, kind, rating] of s.ratings) {
    if (kind === "need-based") need.set(id, Number(rating));
    if (kind === "merit-based") merit.set(id, Number(rating));
  }
  const photoBy = new Map(
    s.photos.map((p) => [
      p[0],
      {
        college_id: p[0], storage_path: p[1], thumb_path: p[2], width: p[3], height: p[4], credit: p[5], license: p[6],
        license_url: p[7], source_url: p[8], commons_title: p[9],
      },
    ])
  );
  const logoBy = new Map(s.logos.map((l) => [l[0], { college_id: l[0], storage_path: l[1], checked_at: l[2] }]));

  const schools: CatalogSchool[] = [];
  const facts: Facts[] = [];
  for (const c of s.colleges) {
    const [id, name, slug, aka, initials, brand, city, state, control, size, rate, testPolicy, website, deadlines, unitid] = c;
    const st = c[21];
    const list = listBy.get(id) ?? null;
    const policy = policyBy.get(id);
    const factorPolicy = factorBy.get(id);
    schools.push({
      pos: schools.length,
      storedAt: c[20],
      id,
      card: {
        id, name, slug, aka, initials, brand_color: brand, city, state, control, size, acceptance_rate: rate,
        test_policy: testPolicy, website, deadlines, unitid,
      },
      stats: st && {
        college_id: id, admit_rate: st[0], sat_total_25: st[1], sat_total_75: st[2], act_25: st[3], act_75: st[4],
        avg_net_price: st[5], net_price_by_income: st[6], undergrad_enrollment: st[7], source_verified_at: st[8],
        data_year: st[9], locale: st[11], latitude: st[16], longitude: st[17],
      },
      list,
      factorPolicy: factorBy.has(id) ? (factorPolicy ?? null) : undefined,
      factsNetPrice: factsBy.get(id),
      profiled: factsBy.has(id),
      needRating: need.get(id) ?? null,
      meritRating: merit.get(id) ?? null,
      photo: photoBy.get(id) ?? null,
      logo: logoBy.get(id) ?? null,
    });
    const num = (v: unknown) => (v == null ? null : Number(v));
    facts.push({
      nameRank: c[19],
      searchName: c[15],
      searchAka: c[16],
      akaList: c[17],
      state,
      testPolicy: factorPolicy ?? testPolicy,
      admitRate: st?.[0] ?? rate,
      enrollment: st?.[7] ?? size,
      control: st?.[10] ?? control,
      locale: st?.[11] ?? null,
      hbcu: st?.[12] === true,
      hsi: st?.[13] === true,
      womenOnly: st?.[14] === true,
      religious: st?.[15] ?? null,
      lat: st?.[16] ?? num(list?.latitude),
      lng: st?.[17] ?? num(list?.longitude),
      satMid: st && st[1] != null && st[2] != null ? (st[1] + st[2]) / 2 : num(list?.sat_mid),
      gpaMid: num(list?.gpa_mid),
      avgNetPrice: st?.[5] ?? null,
      bands: st?.[6] ?? null,
      superscore: policy?.[1] ?? null,
      cssProfile: policy?.[2] ?? null,
      stars: policy?.[3] ?? null,
    });
  }
  await pause();

  const trigramIds = new Map<string, number>();
  const nameIndex = trigramIndex(facts.map((f) => f.searchName), trigramIds);
  await pause();
  const akaIndex = trigramIndex(facts.map((f) => f.searchAka), trigramIds);
  await pause();
  const docs = wordIndex(s.colleges.map((c) => c[18]));
  const programsOf: number[][] = schools.map(() => []);
  const programs = s.programs.map(([cip, title, lower, words, at], i) => {
    for (const pos of at) programsOf[pos]!.push(i);
    return { cip, title, lower, words, at };
  });
  await pause();

  const byId = new Map(schools.map((c) => [c.id, c]));
  return {
    version: s.version,
    schools,
    byId,
    bySlug: new Map(schools.map((c) => [String(c.card.slug), c])),
    facets: s.facets,
    listed: s.lists.map((l) => byId.get(String(l.college_id))).filter((c): c is CatalogSchool => c !== undefined),
    index: {
      facts,
      letters: new Map(Object.entries(s.letters ?? {})),
      trigramIds,
      name: nameIndex,
      aka: akaIndex,
      docs,
      programs,
      programsOf,
      byName: group(facts.map((f, pos): [string, number] => [f.searchName, pos])),
      byAka: group(facts.flatMap((f, pos) => f.akaList.map((a): [string, number] => [a, pos]))),
      byAkaTight: group(facts.flatMap((f, pos) => f.akaList.map((a): [string, number] => [a.replace(/ /g, ""), pos]))),
      flag: new Uint8Array(trigramIds.size),
      last: new Int32Array(trigramIds.size).fill(-1),
    },
  };
}

/** The titles of a school's bachelor's programs. */
export const programTitlesOf = (cat: Catalog, school: CatalogSchool): string[] =>
  cat.index.programsOf[school.pos]!.map((i) => cat.index.programs[i]!.title);

// ---- search_colleges ---------------------------------------------------------------------------

export type CatalogHit = {
  school: CatalogSchool;
  /** 0 exact, 1 name prefix, 2 word prefix, 3 close spelling, 4 text, 5 major, 6 browse. */
  tier: number;
  sim: number;
  odds: number | null;
  fit: "reach" | "target" | "likely" | null;
  miles: number | null;
};

export type CatalogSearch = {
  q: string;
  /** search_colleges' p_filters, as lib/collegesV10.ts searchFilters writes them. */
  filters?: Record<string, unknown>;
  sort?: string | null;
  limit?: number;
  offset?: number;
};

const FILTER_KEYS = new Set([
  "states", "near", "enrollment", "control", "admitRate", "testPolicy", "netPrice", "majors", "hbcu", "hsi", "womenOnly",
  "religious", "setting", "student", "fit", "superscore", "cssProfile", "stars",
]);
const SETTING_DIGIT: Record<string, number> = { city: 1, suburb: 2, town: 3, rural: 4 };
const RADIANS_PER_DEGREE = 0.0174532925199432957692;

/** Every word is the start of one of these words: a `'a':* & 'b':*` text search. */
const everyWordStarts = (words: string[], wanted: string[]): boolean => wanted.every((w) => words.some((x) => x.startsWith(w)));

/** The schools whose name, alias, city or state has every query word as the start of a word. */
function textMatches(index: WordIndex, wanted: string[], size: number): Uint8Array {
  // hits[p] counts how many of the wanted words, in order, school p has matched so far.
  const hits = new Uint8Array(size);
  wanted.forEach((w, n) => {
    let lo = 0;
    let hi = index.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (index.words[mid]! < w) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < index.words.length && index.words[i]!.startsWith(w); i++) {
      for (const pos of index.postings[i]!) if (hits[pos] === n) hits[pos] = n + 1;
    }
  });
  for (let p = 0; p < size; p++) hits[p] = hits[p] === wanted.length ? 1 : 0;
  return hits;
}

/** How many of the query's different trigrams each school's text has. */
function sharedCounts(index: TrigramIndex, queryIds: number[], size: number): Uint16Array {
  const out = new Uint16Array(size);
  for (const id of queryIds) for (const pos of index.postings[id] ?? []) out[pos]!++;
  return out;
}

const startsAWord = (text: string, q: string): boolean => text.startsWith(q) || text.includes(` ${q}`);

/** round(x::numeric, 1): a double is read at 15 significant digits first, as Postgres casts it. */
const oneDecimal = (x: number): number => Math.round(Number(x.toPrecision(15)) * 10) / 10;

/** The estimate of lib/collegesV10.ts studentOdds, as search_colleges computes it in decimal. */
function oddsOf(f: Facts, sat: number | null, gpa: number | null): number | null {
  if (f.admitRate === null || (sat === null && gpa === null)) return null;
  const satEdge = sat !== null && f.satMid !== null ? (sat - f.satMid) / 80 : 0;
  const gpaEdge = gpa !== null && f.gpaMid !== null ? (gpa - f.gpaMid) / 0.2 : 0;
  // The rate has four decimals: times 100 from the whole number, so 0.57 is 57 and not 56.99999999999999.
  const percent = Math.round(f.admitRate * 10_000) / 100;
  return Math.max(0.5, Math.min(94, percent * Math.exp(0.35 * satEdge + 0.35 * gpaEdge)));
}

const nullsLast = (a: number | null, b: number | null, sign: 1 | -1): number =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : (a - b) * sign;

/**
 * public.search_colleges over the catalog in memory: the same schools, the
 * same order, the same total. Null when the answer has to come from SQL.
 * Schools whose tier, score and name are all equal have no order in SQL
 * either; here it is always the same one, so pages don't overlap.
 */
export function searchCatalog(cat: Catalog, s: CatalogSearch): { hits: CatalogHit[]; total: number } | null {
  const ix = cat.index;
  const f = s.filters ?? {};
  for (const key of Object.keys(f)) if (!FILTER_KEYS.has(key)) return null;
  const q = searchNorm([...s.q].slice(0, 120).join(""), ix.letters);
  if (q === null) return null;
  const size = cat.schools.length;
  const words = q ? q.split(" ") : [];

  // The filters, read once.
  const listOf = (key: string): Set<unknown> | null => (Array.isArray(f[key]) ? new Set(f[key] as unknown[]) : null);
  const states = listOf("states");
  const control = listOf("control");
  const testPolicy = listOf("testPolicy");
  const fitWanted = listOf("fit");
  const superscore = listOf("superscore");
  const settings = Array.isArray(f.setting) ? new Set((f.setting as string[]).map((x) => SETTING_DIGIT[x])) : null;
  const near = (f.near ?? null) as { lat: number; lng: number; miles?: number } | null;
  const enrollment = (f.enrollment ?? null) as { min?: number; max?: number } | null;
  const admit = (f.admitRate ?? null) as { min?: number; max?: number } | null;
  const price = (f.netPrice ?? null) as { max: number; band?: string } | null;
  const band = price?.band ?? "";
  const student = (f.student ?? null) as { sat?: number | null; gpa?: number | null } | null;
  const sat = student?.sat ?? null;
  const gpa = student?.gpa ?? null;
  const cssProfile = typeof f.cssProfile === "boolean" ? f.cssProfile : null;
  const stars = typeof f.stars === "boolean" ? f.stars : null;

  let offersMajor: Uint8Array | null = null;
  if (Array.isArray(f.majors)) {
    offersMajor = new Uint8Array(size);
    for (const want of f.majors as string[]) {
      const text = searchNorm(want, ix.letters);
      if (text === null) return null;
      for (const p of ix.programs) if (p.cip === want || p.lower.includes(text)) for (const pos of p.at) offersMajor[pos] = 1;
    }
  }

  // What the words match, before any filter.
  const inText = words.length ? textMatches(ix.docs, words, size) : null;
  let inMajor: Uint8Array | null = null;
  if (words.length && q.length >= 4) {
    inMajor = new Uint8Array(size);
    for (const p of ix.programs) if (everyWordStarts(p.words, words)) for (const pos of p.at) inMajor[pos] = 1;
  }
  const queryTrigrams = new Set(trigramsOf(q));
  const ulen1 = queryTrigrams.size;
  const queryIds = [...queryTrigrams].map((t) => ix.trigramIds.get(t)).filter((id): id is number => id !== undefined);
  const inName = words.length ? sharedCounts(ix.name, queryIds, size) : null;
  const inAka = words.length ? sharedCounts(ix.aka, queryIds, size) : null;
  for (const id of queryIds) ix.flag[id] = 1;

  const wordIn = (index: TrigramIndex, pos: number, shared: number): number =>
    shared === 0 ? 0 : wordSimilarity(index.ids, index.start[pos]!, index.start[pos + 1]!, ulen1, ix.flag, ix.last);

  const cosNear = near ? Math.cos(RADIANS_PER_DEGREE * near.lat) : 0;
  const hits: (CatalogHit & { at: Facts; dist: number | null; price: number | null })[] = [];
  for (let pos = 0; pos < size; pos++) {
    const at = ix.facts[pos]!;
    let tier = 6;
    let sim = 0;
    if (words.length) {
      const sharedName = inName![pos]!;
      const sharedAka = inAka![pos]!;
      const nameSim = shareOf(sharedName, ix.name.distinct[pos]!, ulen1);
      const text = inText![pos] === 1;
      const major = inMajor !== null && inMajor[pos] === 1;
      // word_similarity is at most shared / ulen1, so most schools need no closer look.
      const maybeTypo = nameSim >= 0.3 || sharedName * 2 >= ulen1 || sharedAka * 2 >= ulen1;
      if (!text && !major && !maybeTypo) continue;

      const wordName = wordIn(ix.name, pos, sharedName);
      const wordAka = wordIn(ix.aka, pos, sharedAka);
      const typo = wordName >= 0.5 || wordAka >= 0.5 || nameSim >= 0.3;
      if (!text && !major && !typo) continue;
      if (at.searchName === q || at.akaList.includes(q)) tier = 0;
      else if (at.searchName.startsWith(q) || at.akaList.some((a) => a.startsWith(q))) tier = 1;
      else if (startsAWord(at.searchName, q) || startsAWord(at.searchAka, q)) tier = 2;
      else if (q.length >= 3 && typo) tier = 3;
      else if (text) tier = 4;
      else if (major) tier = 5;
      else continue;
      const akaSim = shareOf(sharedAka, ix.aka.distinct[pos]!, ulen1);
      sim = Math.fround(Math.max(nameSim, akaSim) + 0.5 * Math.max(wordName, wordAka));
    }

    if (states && !states.has(at.state)) continue;
    let dist: number | null = null;
    if (near) {
      if (at.lat === null || at.lng === null) continue;
      const a = Math.sin((RADIANS_PER_DEGREE * (at.lat - near.lat)) / 2);
      const b = Math.sin((RADIANS_PER_DEGREE * (at.lng - near.lng)) / 2);
      dist = 3959 * 2 * Math.asin(Math.sqrt(a * a + cosNear * Math.cos(RADIANS_PER_DEGREE * at.lat) * (b * b)));
      if (!(dist <= (near.miles ?? 100))) continue;
    }
    if (enrollment && (at.enrollment === null || at.enrollment < (enrollment.min ?? 0) || at.enrollment > (enrollment.max ?? 2_147_483_647))) continue;
    if (control && !control.has(at.control)) continue;
    if (admit && (at.admitRate === null || at.admitRate < (admit.min ?? 0) || at.admitRate > (admit.max ?? 1))) continue;
    if (testPolicy && !testPolicy.has(at.testPolicy)) continue;
    const net = at.bands && Object.hasOwn(at.bands, band) ? (at.bands[band] == null ? null : Number(at.bands[band])) : at.avgNetPrice;
    if (price && (net === null || net > price.max)) continue;
    if (offersMajor && offersMajor[pos] !== 1) continue;
    if (f.hbcu === true && !at.hbcu) continue;
    if (f.hsi === true && !at.hsi) continue;
    if (f.womenOnly === true && !at.womenOnly) continue;
    if (f.religious === true && !(at.religious !== null && at.religious > 0)) continue;
    if (settings && (at.locale === null || !settings.has(Math.trunc(at.locale / 10)))) continue;
    if (superscore && !superscore.has(at.superscore)) continue;
    if (cssProfile !== null && at.cssProfile !== cssProfile) continue;
    if (stars !== null && at.stars !== stars) continue;
    const odds = oddsOf(at, sat, gpa);
    const fit =
      sat === null && gpa === null
        ? null
        : odds === null || (at.admitRate ?? 0) < 0.15 || odds < 35
          ? ("reach" as const)
          : odds < 70
            ? ("target" as const)
            : ("likely" as const);
    if (fitWanted && !fitWanted.has(fit)) continue;

    hits.push({
      school: cat.schools[pos]!,
      tier,
      sim,
      odds: odds === null ? null : Math.round(odds * 10) / 10,
      fit,
      miles: dist === null ? null : oneDecimal(dist),
      at,
      dist,
      price: net,
    });
  }
  for (const id of queryIds) ix.flag[id] = 0;

  const sort = s.sort ?? (words.length ? "relevance" : "name");
  hits.sort((a, b) => {
    const first =
      sort === "relevance"
        ? a.tier - b.tier || b.sim - a.sim
        : sort === "admit-rate"
          ? nullsLast(a.at.admitRate, b.at.admitRate, 1)
          : sort === "net-price"
            ? nullsLast(a.price, b.price, 1)
            : sort === "enrollment"
              ? nullsLast(a.at.enrollment, b.at.enrollment, -1)
              : sort === "distance"
                ? nullsLast(a.dist, b.dist, 1)
                : 0;
    return first || a.at.nameRank - b.at.nameRank || a.school.pos - b.school.pos;
  });
  const limit = Math.max(1, Math.min(s.limit ?? 48, 100));
  const offset = Math.max(0, Math.min(s.offset ?? 0, 10_000));
  return {
    hits: hits.slice(offset, offset + limit).map(({ school, tier, sim, odds, fit, miles }) => ({ school, tier, sim, odds, fit, miles })),
    total: hits.length,
  };
}

// ---- match_college_names -----------------------------------------------------------------------

/**
 * public.match_college_names: the school each hand-typed name means (its name
 * or an alias, then an alias without its spaces, then the closest spelling at
 * 0.45 or better). A name with no match is left out; `ask` holds the names
 * only SQL can normalize.
 */
export function matchCatalogNames(cat: Catalog, names: string[]): { matches: Map<string, string>; ask: string[] } {
  const ix = cat.index;
  const matches = new Map<string, string>();
  const ask: string[] = [];
  for (const name of names) {
    const n = searchNorm(name, ix.letters);
    if (n === null) {
      ask.push(name);
      continue;
    }
    const trigrams = new Set(trigramsOf(n));
    const ids = [...trigrams].map((t) => ix.trigramIds.get(t)).filter((id): id is number => id !== undefined);
    const shared = sharedCounts(ix.name, ids, cat.schools.length);
    const simOf = (pos: number) => (trigrams.size ? shareOf(shared[pos]!, ix.name.distinct[pos]!, trigrams.size) : 0);
    // Between two just as close (two schools of the same name), the one stored first, which is the one SQL meets first.
    const closest = (among: number[]): number | null => {
      let best: number | null = null;
      for (const pos of among) {
        const ahead = best === null ? 1 : simOf(pos) - simOf(best) || cat.schools[best]!.storedAt - cat.schools[pos]!.storedAt;
        if (ahead > 0) best = pos;
      }
      return best;
    };
    const tight = ix.byAkaTight.get(n.replace(/ /g, "")) ?? [];
    const exact = [...new Set([...(ix.byName.get(n) ?? []), ...(ix.byAka.get(n) ?? [])])];
    // Exact first, and among those one whose alias matches too.
    let pos = closest(exact.filter((p) => tight.includes(p))) ?? closest(exact) ?? closest(tight);
    if (pos === null) {
      const near: number[] = [];
      for (let p = 0; p < shared.length; p++) if (shared[p]! > 0 && simOf(p) >= 0.45) near.push(p);
      pos = closest(near);
    }
    if (pos !== null) matches.set(name, cat.schools[pos]!.id);
  }
  return { matches, ask };
}
