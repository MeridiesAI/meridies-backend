/**
 * This process's copy of the college catalog: when it is loaded, how old it
 * may get, and who drops it. What it holds and how it is searched is
 * lib/collegeCatalog.ts.
 *
 * The catalog is the same for every signed-in user, so one copy serves them
 * all. Two parts, both read with the service role (clients can't run either
 * function) and both ONLY tables whose SELECT policy is "any signed-in user"
 * (migration 20261223400001 lists them):
 *   - the snapshot: every school, with what search, suggest and the cards show;
 *   - records: every row a profile, its extras, its majors and Compare show, a
 *     school at a time, the most recently used kept.
 * Anything that depends on the caller (webinar notes, a practice's edits to
 * Accessibility & Support, whose list a school is on) is never kept here. A
 * route reads this only after `app.authenticate`, which refuses the accounts
 * the tables' own approval gate would hide everything from.
 *
 * How old it can be. Once a minute the database is asked for its version of
 * the catalog; while that hasn't moved nothing is read, and when it has the
 * snapshot is loaded again and every record dropped. So a change made
 * anywhere (another replica, an ingest, by hand) shows within about 70
 * seconds, and one made by this process's own routes (`collegeCatalogChanged`)
 * within a few, on the school's own page at once. A copy that couldn't be checked for five minutes isn't used.
 *
 * Without the copy (starting up, before the migration, no service key, a
 * database that isn't answering) everything here answers null and the routes
 * read the tables as they always did, so nobody waits for a load.
 * On in a process started as production; COLLEGE_CATALOG_CACHE=on | off
 * overrides that.
 */

import type { FastifyInstance } from "fastify";
import { buildCatalog, type Catalog, type CatalogSnapshot } from "./collegeCatalog.js";
import { serviceClient } from "./supabase.js";

type Row = Record<string, unknown>;

/** One school from public.college_records, each part as the table's own rows. */
export type CollegeRecord = {
  id: string;
  college: Row;
  photo: Row | null;
  intel: Row | null;
  admissionStats: Row[];
  aidProfile: Row | null;
  aidRatings: Row[];
  aidBandRatings: Row[];
  cdsFactors: Row[];
  courseRequirements: Row[];
  rigorFlags: Row[];
  facts: Row | null;
  admitted: Row | null;
  cdsEditions: Row[];
  programs: Row[];
  listProfile: Row | null;
  supplements: Row[];
  stats: Row | null;
  factors: Row | null;
  bachelors: Row[];
  associates: Row[];
  policies: Row | null;
  requirements: Row | null;
  majorAdmitRates: Row[];
  siteInfo: Row | null;
  accessibility: Row | null;
  majors: Row[];
  majorStats: Row[];
  majorRequirements: Row[];
  majorFlags: Row[];
};

export const CATALOG_CHECK_MS = 60_000;
export const CATALOG_MAX_AGE_MS = 5 * 60_000;
export const CATALOG_MISSING_MS = 5 * 60_000;
export const CATALOG_RELOAD_AFTER_MS = 5_000;
/** Records kept, the least recently opened dropped first (a full profile is 20 to 60 KB). */
export const MAX_RECORDS = 400;

/** The migration isn't in (or PostgREST hasn't seen it yet). */
export class CatalogNotInstalled extends Error {}

export type CatalogSource = {
  /** The snapshot, or null when the database's version is still `known`. */
  snapshot: (known: string | null) => Promise<CatalogSnapshot | null>;
  records: (ids: string[]) => Promise<CollegeRecord[]>;
};

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

export class CatalogStore {
  private catalog: Catalog | null = null;
  /** When the check that last succeeded was started. */
  private checkedAt = -Infinity;
  private triedAt = -Infinity;
  private missingUntil = -Infinity;
  private checking: Promise<void> | null = null;
  private again = false;
  private scheduled = false;
  /** Moves with every change seen or made, so a load that began before it is never kept. */
  private generation = 0;
  private readonly records = new Map<string, CollegeRecord>();
  private readonly loading = new Map<string, Promise<CollegeRecord | null>>();

  constructor(
    private readonly source: CatalogSource,
    private readonly log: Log | null = null,
    private readonly now: () => number = Date.now,
    private readonly later: (run: () => void) => void = (run) => void setTimeout(run, CATALOG_RELOAD_AFTER_MS).unref()
  ) {}

  /** The copy, or null when there is none fresh enough. Never waits; asks for a check when one is due. */
  current(): Catalog | null {
    const at = this.now();
    if (at - this.triedAt >= CATALOG_CHECK_MS) void this.check();
    return this.catalog && at - this.checkedAt <= CATALOG_MAX_AGE_MS ? this.catalog : null;
  }

  /** Ask the database whether the catalog moved, and load it if so. Never throws; callers together share one. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    if (this.now() < this.missingUntil) return Promise.resolve();
    this.checking = this.load().finally(() => {
      this.checking = null;
      if (this.again) {
        this.again = false;
        void this.check();
      }
    });
    return this.checking;
  }

  private async load(): Promise<void> {
    const started = this.now();
    this.triedAt = started;
    const generation = this.generation;
    try {
      const snapshot = await this.source.snapshot(this.catalog?.version || null);
      if (snapshot) {
        const next = await buildCatalog(snapshot, () => new Promise<void>((resolve) => setImmediate(resolve)));
        // This process changed the catalog while this was being read, so it may hold the old rows: keep no version,
        // and the check that change asked for reads it all again.
        this.catalog = this.generation === generation ? next : { ...next, version: "" };
        this.forgetRecords();
        this.log?.info({ schools: next.schools.length, version: next.version, ms: this.now() - started }, "college catalog: loaded");
      }
      this.checkedAt = started;
    } catch (err) {
      if (err instanceof CatalogNotInstalled) {
        this.missingUntil = this.now() + CATALOG_MISSING_MS;
        this.log?.info({}, "college catalog: its functions aren't in the database yet, reading the tables");
      } else {
        this.log?.warn({ err: err instanceof Error ? err.message : "failed" }, "college catalog: not refreshed");
      }
    }
  }

  private forgetRecords(): void {
    this.generation += 1;
    this.records.clear();
    this.loading.clear();
  }

  /**
   * This process just changed the catalog (one school, or `null` for any of
   * them). Its record goes now, so its profile is right at once; the snapshot
   * is read again a few seconds later, once for however many changes came by
   * then, and version or not, because the database's count runs a little behind.
   */
  changed(id: string | null): void {
    if (id === null) this.forgetRecords();
    else {
      this.generation += 1;
      this.records.delete(id);
      this.loading.delete(id);
    }
    if (!this.catalog) return;
    // The copy still serves while the new one loads; without a version the check reads everything.
    this.catalog = { ...this.catalog, version: "" };
    if (this.scheduled) return;
    this.scheduled = true;
    this.later(() => {
      this.scheduled = false;
      if (this.checking) this.again = true;
      else void this.check();
    });
  }

  /**
   * These schools' records by id (a school that doesn't exist is left out), or
   * null when they can't be had this way and the caller should read the tables.
   */
  async read(ids: string[]): Promise<Map<string, CollegeRecord> | null> {
    if (this.now() < this.missingUntil) return null;
    // Without a checked copy nothing says when a record goes out of date, so nothing is kept.
    const keep = this.current() !== null;
    const generation = this.generation;
    const wanted = [...new Set(ids)];
    const fresh = wanted.filter((id) => !(keep && this.records.has(id)) && !this.loading.has(id));
    if (fresh.length) {
      const batch = this.source.records(fresh).then((rows) => new Map(rows.map((r) => [String(r.id), r])));
      for (const id of fresh) {
        const one = batch.then((rows) => {
          const record = rows.get(id) ?? null;
          if (record && keep && this.generation === generation) this.keep(id, record);
          return record;
        });
        this.loading.set(id, one);
        // Handled by whoever awaits it below; this only clears it away.
        void one.catch(() => {}).then(() => {
          if (this.loading.get(id) === one) this.loading.delete(id);
        });
      }
    }
    try {
      const found = await Promise.all(wanted.map(async (id) => (keep && this.touch(id)) || (await this.loading.get(id)) || null));
      return new Map(found.filter((r): r is CollegeRecord => r !== null).map((r) => [String(r.id), r]));
    } catch (err) {
      if (err instanceof CatalogNotInstalled) this.missingUntil = this.now() + CATALOG_MISSING_MS;
      else this.log?.warn({ err: err instanceof Error ? err.message : "failed" }, "college records: not read");
      return null;
    }
  }

  private touch(id: string): CollegeRecord | null {
    const record = this.records.get(id);
    if (!record) return null;
    this.records.delete(id);
    this.records.set(id, record);
    return record;
  }

  private keep(id: string, record: CollegeRecord): void {
    this.records.set(id, record);
    if (this.records.size > MAX_RECORDS) this.records.delete(this.records.keys().next().value!);
  }

  get size(): number {
    return this.records.size;
  }
}

// ---- This process's copy -------------------------------------------------------------------------

const MISSING = new Set(["PGRST202", "42883"]);

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const svc = serviceClient();
  if (!svc) throw new CatalogNotInstalled("no service role key");
  const { data, error } = await svc.rpc(name, args);
  if (!error) return data as T;
  if (MISSING.has(error.code ?? "")) throw new CatalogNotInstalled(name);
  throw new Error(`${name}: ${error.code ?? "failed"}`);
}

const source: CatalogSource = {
  snapshot: async (known) => {
    const s = await call<CatalogSnapshot & { unchanged?: boolean }>("college_catalog_snapshot", { p_known: known });
    return s.unchanged ? null : s;
  },
  records: (ids) => call<CollegeRecord[]>("college_records", { p_ids: ids }),
};

// The raw NODE_ENV, as env.ts decides the profile cache: only a process started as production keeps a copy.
const setting = process.env.COLLEGE_CATALOG_CACHE;
const enabled = setting === "on" || (setting !== "off" && process.env.NODE_ENV === "production");
let store: CatalogStore | null = null;

/** The catalog in memory, or null: read the tables instead. */
export const collegeCatalog = (): Catalog | null => store?.current() ?? null;

/** Everything on file about these schools (at most 24), or null: read the tables instead. */
export const collegeRecords = async (ids: string[]): Promise<Map<string, CollegeRecord> | null> => (await store?.read(ids)) ?? null;

/** Call after a write to any catalog table: one school's id, or null for any of them. */
export const collegeCatalogChanged = (id: string | null): void => store?.changed(id);

/** Load the copy once the server is up, in the background, and keep checking it. */
export function startCollegeCatalog(app: FastifyInstance): void {
  if (!enabled || !serviceClient()) return;
  store = new CatalogStore(source, app.log);
  let timer: NodeJS.Timeout | null = null;
  app.addHook("onReady", async () => {
    void store?.check();
    timer = setInterval(() => void store?.check(), CATALOG_CHECK_MS);
    timer.unref();
  });
  app.addHook("onClose", async () => {
    if (timer) clearInterval(timer);
  });
}

/** For tests: use this store (null for none). */
export function setCatalogStore(next: CatalogStore | null): void {
  store = next;
}
