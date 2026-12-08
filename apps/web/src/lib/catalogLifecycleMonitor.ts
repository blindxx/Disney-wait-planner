/**
 * catalogLifecycleMonitor.ts — Phase 14.8A cross-catalog lifecycle monitor (Attractions + Dining).
 * Server-only. Scheduled (Phase 14.8B) by a Vercel Schedule via `/api/cron/catalog-lifecycle` at CATALOG_CRON_SCHEDULE
 * (fail-closed like the other cron routes). Phase 14.8B also adds refurbishment/reopening findings
 * (refurbishmentIntelligence.ts), evaluated by the same per-park transaction.
 *
 * Per run, for each of the six parks (the single maintained park list):
 *  1. FETCH (all parks concurrently, per-park deadline): the shared ThemeParks REST client — `/children`
 *     (identity) and `/live` (status), both through its existing caching/rate-limit handling. No new client,
 *     no browser calls, no history requests.
 *  2. OBSERVE (pure, catalogLifecycleDetector): park health gate → per-item day class + identity drift for items
 *     with a VERIFIED mapping only. Unmapped/unsupported items (incl. every Experience and non-park Dining)
 *     produce nothing: a missing mapping is never closure evidence.
 *  3. PERSIST + EVALUATE (parks sequentially; one transaction each under a per-park advisory lock): upsert
 *     observations, re-read the stored window, evaluate each item, open/refresh/resolve PROVISIONAL findings.
 *     Idempotent; a duplicate or late delivery changes nothing.
 * Fail open: any provider/DB failure leaves stored state untouched and creates no finding. The monitor never
 * edits catalogs, planned closures, Smart Entry, My Plans, sync, Queue-Times data or Entertainment lifecycle
 * state. Queue-Times remains the guest-facing wait provider; ThemeParks is supplemental evidence.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import {
  CATALOG_RETENTION_DAYS,
  assessCatalogParkHealth,
  evaluateCatalogItem,
  getPlannedClosureContext,
  observeCatalogParkDay,
  type CatalogDayClass,
  type CatalogFindingType,
  type CatalogObservation,
  type OpenFindingRef,
} from "./catalogLifecycleDetector";
import {
  confirmFinding,
  pruneCatalogEvidence,
  readCatalogEvidence,
  readOpenFindings,
  resolveFinding,
  tryCatalogLifecycleLock,
  upsertCatalogObservations,
} from "./catalogLifecycleStore";
import { getParkHoursPool } from "./db";
import { PARK_LABELS, PARK_TO_RESORT } from "./parkMetadata";
import { createPoolExecutor, type Queryable } from "./parkHoursStore";
import { addDaysToLocalDate, getResortLocalDate } from "./resortTime";
import { themeParks, type ThemeParksChildren, type ThemeParksLive, type ThemeParksResult } from "./themeParksApi";
import { MIN_CHILDREN_FOR_DRIFT, getMappedCatalogItems, verifyCatalogProviderIdentity, type MappedCatalogItem, type ProvisionalCatalogMapping } from "./themeParksCatalogMapping";
import { QUEUE_TIMES_PARK_MAP } from "./liveWaitApi";
import { queueTimesRidesFromBody, runCatalogDiscoveryStep, type DiscoveryStepResult } from "./providerDiscoveryMonitor";
import { readAssociations } from "./providerDiscoveryStore";
import { isRejected } from "./providerDiscovery";
import { repositoryRejections } from "./providerDiscoveryDecisions";
import { THEMEPARKS_PARKS } from "./themeParksProviders";

export const CATALOG_PARK_IDS = Object.keys(PARK_LABELS) as ParkId[];
export const CATALOG_CRON_PATH = "/api/cron/catalog-lifecycle";
/** Must equal the vercel.json entry. 23:00 UTC = 18:00 EST/19:00 EDT (WDW) and 15:00 PST/16:00 PDT (DLR): inside [15:00, 24:00) all year. */
export const CATALOG_CRON_SCHEDULE = "0 23 * * *";
export const CATALOG_PROVIDER_DEADLINE_MS = 20_000;
export const CATALOG_BUDGET_MS = 45_000;
const DB_ATTEMPTS = 3;
const DB_RETRY_PAUSE_MS = 400;

export type CatalogParkStatus = "ok" | "provider_unavailable" | "db_unavailable" | "busy" | "skipped_deadline";

export interface CatalogParkResult {
  parkId: ParkId;
  status: CatalogParkStatus;
  observed: number;
  classes: Record<CatalogDayClass, number>;
  identity: "checked" | "unreliable";
  opened: string[];
  resolved: string[];
  /** Phase 14.8D provider discovery (ThemeParks catalog + Queue-Times identity); never affects the lifecycle result above. */
  discovery: { status: "ok" | "skipped" | "unavailable" | "not_run"; associationsApplied: string[]; findingsOpened: number; superseded: string[]; notes: string[] };
}

export interface CatalogMonitorReport {
  ok: boolean;
  startedAt: string;
  durationMs: number;
  parks: CatalogParkResult[];
  counts: { total: number; ok: number; failed: number };
}

type RunDb = <T>(parkId: ParkId, fn: (q: Queryable) => Promise<T>) => Promise<T>;

export interface CatalogMonitorOptions {
  instant?: Date;
  budgetMs?: number;
  providerDeadlineMs?: number;
  /** Test seams. */
  getChildren?: (entityId: string) => Promise<ThemeParksResult<ThemeParksChildren>>;
  getLive?: (entityId: string) => Promise<ThemeParksResult<ThemeParksLive>>;
  /** Phase 14.8D: Queue-Times queue_times.json body for a Queue-Times park id (identity evidence only). null/undefined = unavailable. */
  getQueueTimes?: (qtParkId: number) => Promise<unknown | null>;
  runDb?: RunDb;
  sleep?: (ms: number) => Promise<void>;
}

class LockBusyError extends Error {}
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function emptyClasses(): Record<CatalogDayClass, number> {
  return { operating: 0, down: 0, closed: 0, known_closure: 0, silent: 0, unknown: 0 };
}

/** One locked transaction body (exported for DEV cases with a fake Queryable). */
export async function evaluateAndPersistCatalog(
  q: Queryable,
  parkId: ParkId,
  today: string,
  observations: CatalogObservation[],
  items: MappedCatalogItem[],
): Promise<{ opened: string[]; resolved: string[] }> {
  // Rows that carry no information (unknown class, no drift, no clean identity check) are not written.
  await upsertCatalogObservations(q, observations.filter((o) => o.dayClass !== "unknown" || o.drift !== null || o.identityChecked));
  const from = addDaysToLocalDate(today, -(CATALOG_RETENTION_DAYS - 1)) ?? today;
  const rows = await readCatalogEvidence(q, parkId, from, today);
  const open = await readOpenFindings(q, parkId);
  const byItem = new Map<string, typeof rows>();
  for (const r of rows) byItem.set(r.itemKey, [...(byItem.get(r.itemKey) ?? []), r]);
  const opened: string[] = [];
  const resolved: string[] = [];
  for (const it of items) {
    const obs = byItem.get(it.itemKey) ?? [];
    const openForItem = open.get(it.itemKey) ?? new Map<CatalogFindingType, OpenFindingRef>();
    if (obs.length === 0 && openForItem.size === 0) continue;
    const ev = evaluateCatalogItem({
      today, category: it.category, observations: obs, open: openForItem,
      plannedClosure: it.category === "attraction" ? getPlannedClosureContext(parkId, it.name, today) : null,
    });
    for (const f of ev.confirm) {
      const isNew = await confirmFinding(q, { parkId, itemKey: it.itemKey, category: it.category, itemName: it.name, today, finding: f, open: openForItem.get(f.type) });
      if (isNew) opened.push(`${it.name}: ${f.type}`);
    }
    for (const r of ev.resolve) {
      await resolveFinding(q, { parkId, itemKey: it.itemKey, type: r.type, today, evidence: r.evidence });
      resolved.push(`${it.name}: ${r.type}`);
    }
  }
  await pruneCatalogEvidence(q, parkId, from);
  return { opened, resolved };
}

function defaultRunDb(sleep: (ms: number) => Promise<void>): RunDb {
  return async (_parkId, fn) => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= DB_ATTEMPTS; attempt++) {
      try {
        if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
        return await createPoolExecutor(getParkHoursPool()).run(fn);
      } catch (e) {
        lastErr = e;
        if (e instanceof LockBusyError) throw e;
        if (attempt < DB_ATTEMPTS) await sleep(DB_RETRY_PAUSE_MS);
      }
    }
    throw lastErr;
  };
}

let running = false;

/** Resolves to null when a run is already active on this instance. Never throws. */
export async function runCatalogLifecycleMonitor(options: CatalogMonitorOptions = {}): Promise<CatalogMonitorReport | null> {
  if (running) return null;
  running = true;
  const startedMs = Date.now();
  try {
    const instant = options.instant ?? new Date();
    const budgetMs = options.budgetMs ?? CATALOG_BUDGET_MS;
    const deadlineMs = options.providerDeadlineMs ?? CATALOG_PROVIDER_DEADLINE_MS;
    const sleep = options.sleep ?? defaultSleep;
    const runDb = options.runDb ?? defaultRunDb(sleep);
    const getChildren = options.getChildren ?? ((id: string) => themeParks.getChildren(id));
    const getLive = options.getLive ?? ((id: string) => themeParks.getLive(id));

    const getQueueTimes = options.getQueueTimes ?? (async (qtParkId: number): Promise<unknown | null> => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), deadlineMs);
      try {
        const res = await fetch(`https://queue-times.com/parks/${qtParkId}/queue_times.json`, { cache: "no-store", signal: ctl.signal });
        return res.ok ? await res.json() : null;
      } catch { return null; } finally { clearTimeout(t); }
    });

    const withDeadline = async <T,>(p: Promise<T>): Promise<T | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([p, new Promise<null>((r) => { timer = setTimeout(() => r(null), deadlineMs); })]);
      } catch {
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const fetched = await Promise.all(CATALOG_PARK_IDS.map(async (parkId) => {
      const id = THEMEPARKS_PARKS[parkId].entityId;
      const qtId = QUEUE_TIMES_PARK_MAP[`${PARK_TO_RESORT[parkId]}:${parkId}`];
      const [children, live, qt] = await Promise.all([withDeadline(getChildren(id)), withDeadline(getLive(id)), qtId === undefined ? Promise.resolve(null) : withDeadline(getQueueTimes(qtId))]);
      return { children, live, qt };
    }));

    // Phase 14.8D: provisional ThemeParks associations for attractions/dining (maintained mapping wins). One bounded, fail-open read.
    let provisionalCatalog: ProvisionalCatalogMapping[] = [];
    if (fetched.some((f) => f.live?.ok || f.children?.ok)) try { // only when some provider answered: a full outage touches no database
      provisionalCatalog = (await runDb(CATALOG_PARK_IDS[0], (q) => readAssociations(q)))
        .filter((a) => (a.category === "attraction" || a.category === "dining") && a.provider === "themeparks" && a.kind === "mapping" && !isRejected(repositoryRejections(), a.parkId, a.provider, a.entityId, a.canonicalId)) // a repository-rejected association is never observed
        .map((a) => ({ parkId: a.parkId, category: a.category as "attraction" | "dining", canonicalId: a.canonicalId, canonicalName: a.canonicalName, entityId: a.entityId, providerName: a.providerName }));
    } catch { provisionalCatalog = []; }

    const parks: CatalogParkResult[] = [];
    for (let i = 0; i < CATALOG_PARK_IDS.length; i++) {
      const parkId = CATALOG_PARK_IDS[i];
      const resort = PARK_TO_RESORT[parkId] as ResortId;
      const { children, live, qt } = fetched[i];
      const base: CatalogParkResult = { parkId, status: "ok", observed: 0, classes: emptyClasses(), identity: "unreliable", opened: [], resolved: [], discovery: { status: "not_run", associationsApplied: [], findingsOpened: 0, superseded: [], notes: [] } };
      if (Date.now() - startedMs > budgetMs) { parks.push({ ...base, status: "skipped_deadline" }); continue; }
      const childrenData = children?.ok ? children.data : null;
      if (!live?.ok && !childrenData) { parks.push({ ...base, status: "provider_unavailable" }); continue; }

      const items = getMappedCatalogItems(parkId, provisionalCatalog);
      const health = assessCatalogParkHealth(live ?? null, instant, THEMEPARKS_PARKS[parkId].entityId, resort);
      const verification = verifyCatalogProviderIdentity(parkId, childrenData && children?.ok && children.meta.origin !== "stale" ? childrenData : null, items);
      base.identity = verification.reliable ? "checked" : "unreliable";
      const observations = observeCatalogParkDay({ parkId, resort, instant, items, live: live ?? null, health, drift: verification.reliable ? verification.findings : null });
      for (const o of observations) base.classes[o.dayClass]++;
      base.observed = observations.length;
      const today = getResortLocalDate(resort, instant);
      try {
        const applied = await runDb(parkId, async (q) => {
          if (!(await tryCatalogLifecycleLock(q, parkId))) throw new LockBusyError("catalog lifecycle run already active for park");
          return evaluateAndPersistCatalog(q, parkId, today, observations, items);
        });
        base.opened.push(...applied.opened);
        base.resolved.push(...applied.resolved);
        // Phase 14.8D: provider discovery (own locked transaction; a failure never changes the lifecycle result).
        try {
          const reliableChildren = childrenData && children?.ok && children.meta.origin !== "stale" && childrenData.droppedEntries === 0 && childrenData.children.length >= MIN_CHILDREN_FOR_DRIFT ? childrenData.children : null;
          const d: DiscoveryStepResult = await runDb(parkId, async (q) => {
            if (!(await tryCatalogLifecycleLock(q, parkId))) throw new LockBusyError("catalog lifecycle run already active for park");
            return runCatalogDiscoveryStep(q, { parkId, today, children: reliableChildren, qtRides: queueTimesRidesFromBody(qt) });
          });
          base.discovery = { status: d.status, associationsApplied: d.associationsApplied, findingsOpened: d.findingsOpened.length, superseded: d.superseded, notes: d.notes };
        } catch {
          base.discovery = { status: "unavailable", associationsApplied: [], findingsOpened: 0, superseded: [], notes: [] };
        }
        parks.push(base);
      } catch (e) {
        parks.push({ ...base, status: e instanceof LockBusyError ? "busy" : "db_unavailable" });
      }
    }
    const ok = parks.filter((p) => p.status === "ok").length;
    return { ok: ok === parks.length, startedAt: new Date(startedMs).toISOString(), durationMs: Date.now() - startedMs, parks, counts: { total: parks.length, ok, failed: parks.length - ok } };
  } finally {
    running = false;
  }
}
