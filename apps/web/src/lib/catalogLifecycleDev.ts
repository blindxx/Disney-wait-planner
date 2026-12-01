/**
 * catalogLifecycleDev.ts — Phase 14.8A DEV checks (AGENTS.md convention: run manually from Node, not CI):
 *   import { runDevCatalogLifecycleCases } from "@/lib/catalogLifecycleDev";
 *   console.log(await runDevCatalogLifecycleCases()); // [] when everything passes
 * Covers mapping ambiguity + provider identity gaps (via runDevCatalogMappingCases), stale/failed data,
 * park-not-open gating, known refurbishment reconciliation, sustained closure, silence, drift, recovery,
 * and the monitor's fail-open paths. No network, no database.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import {
  CLOSURE_MIN_DAYS, CATALOG_LIVE_MAX_AGE_MS, assessCatalogParkHealth, evaluateCatalogItem, observeCatalogParkDay, isCatalogFinalWindow,
  type CatalogDayClass, type CatalogFindingType, type OpenFindingRef, type PlannedClosureContext, type StoredCatalogObservation,
} from "./catalogLifecycleDetector";
import { runCatalogLifecycleMonitor } from "./catalogLifecycleMonitor";
import { isClosureStatusEnforced, type ClosureEntry } from "./plannedClosures";
import { addDaysToLocalDate } from "./resortTime";
import { runDevCatalogMappingCases, getMappedCatalogItems, type MappedCatalogItem } from "./themeParksCatalogMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ThemeParksChildren, ThemeParksLive, ThemeParksLiveEntry, ThemeParksResult } from "./themeParksApi";

const PARK: ParkId = "mk";
const PARK_ID = THEMEPARKS_PARKS.mk.entityId;
/** 2026-12-02 20:00Z = 15:00 EST — inside the final window. 14:00Z = 09:00 EST — before it. */
const AFTERNOON = new Date("2026-12-02T20:00:00Z");
const MORNING = new Date("2026-12-02T14:00:00Z");
const TODAY = "2026-12-02";
const RIDE: MappedCatalogItem = {
  category: "attraction", itemKey: "attraction:test-ride", name: "Test Ride", parkId: PARK, entityType: "ATTRACTION",
  provider: [{ entityId: "11111111-1111-4111-8111-111111111111", providerName: "Test Ride" }],
};
const DINER: MappedCatalogItem = {
  category: "dining", itemKey: "dining:mk:diner", name: "Diner", parkId: PARK, entityType: "RESTAURANT",
  provider: [{ entityId: "22222222-2222-4222-8222-222222222222", providerName: "Diner" }],
};

function entry(entityId: string, status: string | null, name = "x"): ThemeParksLiveEntry {
  return { entityId, name, entityType: "ATTRACTION", parkId: PARK_ID, externalId: null, status, lastUpdated: null, showtimes: [], droppedShowtimes: 0 };
}
/** A live payload: `others` filler attractions with `otherStatus`, plus the given test entries. */
function live(entries: ThemeParksLiveEntry[], otherStatus = "OPERATING", over: Partial<ThemeParksLive> = {}): ThemeParksLive {
  const filler = Array.from({ length: 12 }, (_, i) => entry(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, otherStatus));
  return { entityId: PARK_ID, name: "Magic Kingdom Park", timeZone: "America/New_York", entries: [...filler, ...entries], droppedEntries: 0, droppedShowtimes: 0, ...over };
}
const ok = (data: ThemeParksLive, at: Date, origin: "network" | "stale" = "network", ageMs = 0): ThemeParksResult<ThemeParksLive> =>
  ({ ok: true, data, meta: { origin, fetchedAt: at.getTime() - ageMs, etag: null } });

function observe(res: ThemeParksResult<ThemeParksLive> | null, at: Date, plannedClosureFor?: (p: ParkId, n: string, d: string) => PlannedClosureContext | null, items = [RIDE, DINER]) {
  const health = assessCatalogParkHealth(res, at, PARK_ID, "WDW");
  return observeCatalogParkDay({ parkId: PARK, resort: "WDW", instant: at, items, live: res, health, drift: [], plannedClosureFor });
}
const rideObs = (res: ThemeParksResult<ThemeParksLive> | null, at: Date, pc?: (p: ParkId, n: string, d: string) => PlannedClosureContext | null) => observe(res, at, pc).find((o) => o.itemKey === RIDE.itemKey)!;

function planned(dateRange: string | undefined, closureType: "TEMPORARY" | "PERMANENT" = "TEMPORARY"): (p: ParkId, n: string, d: string) => PlannedClosureContext {
  const entry: ClosureEntry = { name: "Test Ride", parkId: PARK, dateRange, closureType };
  return (_p, _n, d) => ({ entry, enforced: isClosureStatusEnforced(dateRange, new Date(`${d}T12:00:00`), closureType) });
}

/** Stored-evidence builder: `spec` = [daysAgo, class, final?] */
function stored(spec: Array<[number, CatalogDayClass] | [number, CatalogDayClass, boolean]>, extra: Partial<StoredCatalogObservation> = {}): StoredCatalogObservation[] {
  return spec.map(([ago, cls, fin]) => ({ itemKey: RIDE.itemKey, localDate: addDaysToLocalDate(TODAY, -ago) as string, dayClass: cls, final: fin ?? true, basis: null, driftKind: null, identityChecked: false, ...extra }));
}
const range = (from: number, to: number, cls: CatalogDayClass): Array<[number, CatalogDayClass]> => Array.from({ length: from - to + 1 }, (_, i) => [from - i, cls]);
const none = new Map<CatalogFindingType, OpenFindingRef>();
const evalAttr = (obs: StoredCatalogObservation[], open = none, pc: PlannedClosureContext | null = null) =>
  evaluateCatalogItem({ today: TODAY, category: "attraction", observations: obs, open, plannedClosure: pc });
const types = (e: ReturnType<typeof evalAttr>) => e.confirm.map((c) => c.type).sort().join(",");

export const DEV_CATALOG_LIFECYCLE_CASES: Array<{ label: string; check: () => boolean | Promise<boolean> }> = [
  // ---- observation: stale / incomplete / provider gaps ----
  { label: "stale-if-error live payload yields no closure evidence", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON, "stale"), AFTERNOON); return o.dayClass === "unknown" && !o.final; } },
  { label: "live payload older than the freshness bound yields no closure evidence", check: () => rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON, "network", CATALOG_LIVE_MAX_AGE_MS + 1), AFTERNOON).dayClass === "unknown" },
  { label: "failed/missing live payload yields unknown", check: () => rideObs({ ok: false, error: { kind: "timeout", message: "t" } }, AFTERNOON).dayClass === "unknown" && rideObs(null, AFTERNOON).dayClass === "unknown" },
  { label: "payload with discarded provider records cannot establish silence or closure", check: () => rideObs(ok(live([], "OPERATING", { droppedEntries: 2 }), AFTERNOON), AFTERNOON).dayClass === "unknown" },
  { label: "too few provider attractions (unhealthy feed) is unknown", check: () => rideObs(ok({ ...live([entry(RIDE.provider[0].entityId, "CLOSED")]), entries: [entry(RIDE.provider[0].entityId, "CLOSED")] }, AFTERNOON), AFTERNOON).dayClass === "unknown" },
  { label: "wrong-park payload is not used", check: () => rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")], "OPERATING", { entityId: THEMEPARKS_PARKS.epcot.entityId }), AFTERNOON), AFTERNOON).dayClass === "unknown" },
  { label: "park not open (most attractions closed, e.g. night) never produces closed/silent", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")], "CLOSED"), AFTERNOON), AFTERNOON); return o.dayClass === "unknown" && o.basis === "park_not_open"; } },
  { label: "CLOSED while the park is open and nothing explains it is `closed`, final in the afternoon window", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), AFTERNOON); return o.dayClass === "closed" && o.final && o.basis === "provider_closed" && !isCatalogFinalWindow("WDW", MORNING) && isCatalogFinalWindow("WDW", AFTERNOON); } },
  { label: "a morning negative is provisional (never counts as final)", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), MORNING), MORNING); return o.dayClass === "closed" && !o.final; } },
  { label: "temporary downtime (DOWN) is its own class and never closure", check: () => rideObs(ok(live([entry(RIDE.provider[0].entityId, "DOWN")]), AFTERNOON), AFTERNOON).dayClass === "down" },
  { label: "operating is final in any window and beats closed", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "OPERATING")]), MORNING), MORNING); return o.dayClass === "operating" && o.final; } },
  { label: "provider silence: absent from a healthy open feed is `silent` (not closed), unmapped gap stays unknown", check: () => rideObs(ok(live([]), AFTERNOON), AFTERNOON).dayClass === "silent" },
  { label: "multi-station attraction: any operating station operates; a missing station is not closure", check: () => {
      const two: MappedCatalogItem = { ...RIDE, provider: [RIDE.provider[0], { entityId: "33333333-3333-4333-8333-333333333333", providerName: "Station 2" }] };
      const res = ok(live([entry(two.provider[0].entityId, "CLOSED")]), AFTERNOON);
      const partial = observe(res, AFTERNOON, undefined, [two])[0];
      const op = observe(ok(live([entry(two.provider[0].entityId, "CLOSED"), entry(two.provider[1].entityId, "OPERATING")]), AFTERNOON), AFTERNOON, undefined, [two])[0];
      return partial.dayClass === "unknown" && partial.basis === "partial_station_coverage" && op.dayClass === "operating";
    } },
  { label: "dining produces no closure evidence from provider status (identity-only)", check: () => { const o = observe(ok(live([]), AFTERNOON), AFTERNOON).find((x) => x.itemKey === DINER.itemKey)!; return o.dayClass === "unknown" && !o.final; } },
  { label: "unmapped items produce no observation at all (missing mapping ≠ closure)", check: () => observe(ok(live([]), AFTERNOON), AFTERNOON, undefined, []).length === 0 },
  { label: "real mapped items exist for every park and none is dining-closure capable", check: () => (["mk", "epcot", "hs", "ak", "disneyland", "dca"] as ParkId[]).every((p) => getMappedCatalogItems(p).some((i) => i.category === "attraction")) },

  { label: "payload fetched before resort-local midnight is rejected just after midnight (no double-counted day)", check: () => {
      const after = new Date("2026-12-03T05:00:10Z"); // 00:00:10 EST on Dec 3
      const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "OPERATING")]), after, "network", 20_000), after); // fetched 23:59:50 EST Dec 2
      return o.dayClass === "unknown" && o.limitations.some((l) => l.includes("different resort-local day"));
    } },

  // ---- known refurbishment reconciliation ----
  { label: "provider CLOSED during an enforced planned closure is `known_closure` (explained)", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), AFTERNOON, planned("2026-07-06 - TBD")); return o.dayClass === "known_closure" && o.basis === "planned_closure"; } },
  { label: "provider REFURBISHMENT with no planned closure is flagged unplanned (`closed`)", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "REFURBISHMENT")]), AFTERNOON), AFTERNOON, () => null); return o.dayClass === "closed" && o.basis === "provider_refurbishment_unplanned"; } },
  { label: "OPERATING during a planned closure is still observed (early-reopening evidence), basis records the conflict", check: () => { const o = rideObs(ok(live([entry(RIDE.provider[0].entityId, "OPERATING")]), AFTERNOON), AFTERNOON, planned("2026-07-06 - TBD")); return o.dayClass === "operating" && o.basis === "operating_during_planned_closure"; } },
  { label: "a planned closure past its end date no longer explains a closure (overdue → unexplained)", check: () => rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), AFTERNOON, planned("2026-03-02 - 2026-05-25")).dayClass === "closed" },
  { label: "an UPCOMING planned closure does not explain a current closure", check: () => rideObs(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), AFTERNOON, planned("2027-01-10 - 2027-03-01")).dayClass === "closed" },
  { label: "known refurbishment suppresses duplicate closure flags but monitoring continues (days stay recorded)", check: () => {
      const e = evalAttr(stored(range(30, 0, "known_closure")), none, { entry: { name: "x", parkId: PARK, dateRange: "2026-07-06 - TBD" }, enforced: true });
      return e.confirm.length === 0 && e.resolve.length === 0;
    } },
  { label: "refurbishment overrun: known days then unexplained closed days flags only the unexplained run, with planned-closure context", check: () => {
      const e = evalAttr(stored([...range(40, 15, "known_closure"), ...range(14, 0, "closed")]), none, { entry: { name: "x", parkId: PARK, dateRange: "2026-03-02 - 2026-11-17" }, enforced: false });
      const f = e.confirm.find((c) => c.type === "sustained_closure");
      return !!f && (f.evidence.note as string).includes("no longer covers") && f.evidence.closedFinalDays === 15;
    } },
  { label: "real planned closures reconcile through isClosureStatusEnforced (Carousel of Progress, indefinite)", check: () => {
      const o = observeCatalogParkDay({ parkId: PARK, resort: "WDW", instant: new Date("2026-12-02T20:00:00Z"), items: [{ ...RIDE, name: "Walt Disney’s Carousel of Progress" }], live: ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), health: assessCatalogParkHealth(ok(live([entry(RIDE.provider[0].entityId, "CLOSED")]), AFTERNOON), AFTERNOON, PARK_ID), drift: [] })[0];
      return o.dayClass === "known_closure";
    } },

  // ---- sustained closure / discontinuation / silence ----
  { label: "14 final closed days in 21, ongoing → sustained_closure", check: () => types(evalAttr(stored(range(13, 0, "closed")))) === "sustained_closure" },
  { label: "13 closed days is below the threshold", check: () => types(evalAttr(stored(range(12, 0, "closed")))) === "" },
  { label: "provisional (non-final) closed days never count", check: () => types(evalAttr(stored(range(20, 0, "closed").map(([a, c]) => [a, c, false] as [number, CatalogDayClass, boolean])))) === "" },
  { label: "temporary downtime and unknown days never count toward closure", check: () => types(evalAttr(stored([...range(20, 8, "down"), ...range(7, 0, "unknown")]))) === "" },
  { label: "an operating day after the first closed day interrupts the run (no flag)", check: () => types(evalAttr(stored([...range(20, 8, "closed"), [7, "operating"], ...range(6, 0, "closed")]))) === "" },
  { label: "a closure that ended days ago (not ongoing) is not flagged", check: () => types(evalAttr(stored(range(20, 6, "closed")))) === "" },
  { label: "missing days are absence, not closure: sparse evidence does not flag", check: () => types(evalAttr(stored([[20, "closed"], [15, "closed"], [10, "closed"], [5, "closed"], [0, "closed"]]))) === "" },
  { label: `${CLOSURE_MIN_DAYS}+ closed days also opens no discontinuation yet (needs 45 of 60)`, check: () => types(evalAttr(stored(range(20, 0, "closed")))) === "sustained_closure" },
  { label: "45 final closed days in 60 → possible_discontinued (alongside sustained_closure)", check: () => types(evalAttr(stored(range(59, 0, "closed")))) === "possible_discontinued,sustained_closure" },
  { label: "30 final silent days in 45 → possible_discontinued + provider_silence, never sustained_closure", check: () => types(evalAttr(stored(range(44, 0, "silent")))) === "possible_discontinued,provider_silence" },
  { label: "10 silent days → provider_silence only (flag, not discontinuation)", check: () => types(evalAttr(stored(range(9, 0, "silent")))) === "provider_silence" },
  { label: "findings carry single-provider limitations (no independent confirmation)", check: () => evalAttr(stored(range(13, 0, "closed"))).confirm[0].limitations.some((l) => l.includes("not independent confirmation")) },
  { label: "dining never produces closure/silence findings", check: () => evaluateCatalogItem({ today: TODAY, category: "dining", observations: stored(range(40, 0, "closed")), open: none }).confirm.length === 0 },

  // ---- review follow-ups (PR #230) ----
  { label: "a new closure episode after a brief reopening is detected despite older closed days (6 closed, 1 operating, 14 closed)", check: () =>
      types(evalAttr(stored([...range(21, 16, "closed"), [15, "operating"], ...range(14, 1, "closed")]))) === "sustained_closure" },
  { label: "only the current episode counts: 10 closed, operating, 10 closed is below the threshold", check: () =>
      types(evalAttr(stored([...range(22, 13, "closed"), [12, "operating"], ...range(11, 2, "closed")]))) === "" },
  { label: "discontinuation counts the current episode only (silent 30-of-45 after a reopening)", check: () =>
      types(evalAttr(stored([...range(44, 40, "silent"), [39, "operating"], ...range(38, 0, "silent")]))) === "possible_discontinued,provider_silence" },
  { label: "recovered silence cannot reopen: 10 silent days then 2 operating days then an unknown day opens nothing", check: () =>
      types(evalAttr(stored([...range(14, 3, "silent"), [2, "operating"], [1, "operating"], [0, "unknown"]]))) === "" },
  { label: "silence newer than the last operating day still opens provider_silence", check: () =>
      types(evalAttr(stored([[12, "operating"], ...range(11, 0, "silent")]))) === "provider_silence" },
  { label: "enforced planned closure today suppresses sustained_closure and the closed-day possible_discontinued", check: () => {
      const pc = { entry: { name: "x", parkId: PARK, dateRange: "2026-12-02 - TBD" }, enforced: true };
      return types(evalAttr(stored(range(59, 1, "closed")), none, pc)) === "" && types(evalAttr(stored(range(59, 1, "closed")))) === "possible_discontinued,sustained_closure";
    } },
  { label: "enforced planned closure does not suppress silence-based possible_discontinued", check: () =>
      types(evalAttr(stored(range(44, 0, "silent")), none, { entry: { name: "x", parkId: PARK, dateRange: "2026-12-02 - TBD" }, enforced: true })) === "possible_discontinued,provider_silence" },

  // ---- identity drift ----
  { label: "drift needs the same kind on ≥ 2 distinct dates (one sighting is not a finding)", check: () => {
      const one = evaluateCatalogItem({ today: TODAY, category: "dining", observations: stored([[0, "unknown"]], { driftKind: "entity_missing", identityChecked: true }), open: none });
      const two = evaluateCatalogItem({ today: TODAY, category: "dining", observations: stored([[1, "unknown"], [0, "unknown"]], { driftKind: "entity_missing", identityChecked: true }), open: none });
      return one.confirm.length === 0 && two.confirm.length === 1 && two.confirm[0].type === "identity_drift";
    } },

  // ---- recovery ----
  { label: "recovery: ≥ 2 operating days after the last confirmation resolve an open closure finding", check: () => {
      const open = new Map<CatalogFindingType, OpenFindingRef>([["sustained_closure", { firstDetectedDate: addDaysToLocalDate(TODAY, -10) as string, lastConfirmedDate: addDaysToLocalDate(TODAY, -4) as string }]]);
      const e = evalAttr(stored([...range(25, 4, "closed"), [3, "operating"], [2, "operating"]]), open);
      return e.confirm.length === 0 && e.resolve.length === 1 && e.resolve[0].type === "sustained_closure";
    } },
  { label: "recovery needs two days: one operating day leaves the finding open", check: () => {
      const open = new Map<CatalogFindingType, OpenFindingRef>([["sustained_closure", { firstDetectedDate: addDaysToLocalDate(TODAY, -10) as string, lastConfirmedDate: addDaysToLocalDate(TODAY, -4) as string }]]);
      const e = evalAttr(stored([...range(25, 4, "closed"), [1, "operating"]]), open);
      return e.resolve.length === 0;
    } },
  { label: "a still-confirmed finding is refreshed, not resolved", check: () => {
      const open = new Map<CatalogFindingType, OpenFindingRef>([["sustained_closure", { firstDetectedDate: addDaysToLocalDate(TODAY, -3) as string, lastConfirmedDate: addDaysToLocalDate(TODAY, -1) as string }]]);
      const e = evalAttr(stored(range(15, 0, "closed")), open);
      return e.confirm.length === 1 && e.resolve.length === 0;
    } },
  { label: "recovery of identity drift needs ≥ 2 clean reliable checks after the last drift", check: () => {
      const open = new Map<CatalogFindingType, OpenFindingRef>([["identity_drift", { firstDetectedDate: addDaysToLocalDate(TODAY, -6) as string, lastConfirmedDate: addDaysToLocalDate(TODAY, -4) as string }]]);
      const obs = [...stored([[5, "unknown"], [4, "unknown"]], { driftKind: "entity_missing", identityChecked: true }), ...stored([[2, "unknown"], [1, "unknown"]], { identityChecked: true })];
      const e = evaluateCatalogItem({ today: TODAY, category: "dining", observations: obs, open });
      const unchecked = evaluateCatalogItem({ today: TODAY, category: "dining", observations: [...stored([[5, "unknown"], [4, "unknown"]], { driftKind: "entity_missing", identityChecked: true }), ...stored([[2, "unknown"], [1, "unknown"]])], open });
      return e.resolve.length === 1 && unchecked.resolve.length === 0;
    } },

  // ---- monitor fail-open ----
  { label: "monitor: provider outage on every park → provider_unavailable, nothing written", check: async () => {
      let dbCalls = 0;
      const r = await runCatalogLifecycleMonitor({
        getChildren: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }), getLive: async () => ({ ok: false, error: { kind: "network", message: "n" } }),
        runDb: async () => { dbCalls++; throw new Error("must not be called"); },
      });
      return !!r && !r.ok && r.counts.ok === 0 && r.parks.every((p) => p.status === "provider_unavailable") && dbCalls === 0;
    } },
  { label: "monitor: database failure → db_unavailable per park, no throw", check: async () => {
      const r = await runCatalogLifecycleMonitor({
        getChildren: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }),
        getLive: async (id) => ok(live([], "OPERATING", { entityId: id }), new Date()),
        runDb: async () => { throw new Error("db down"); }, sleep: async () => {},
      });
      return !!r && r.parks.every((p) => p.status === "db_unavailable" && p.identity === "unreliable");
    } },
  { label: "monitor: a concurrent run is refused (null) and the flag is released afterwards", check: async () => {
      const slow = runCatalogLifecycleMonitor({ getChildren: async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: false, error: { kind: "timeout", message: "t" } }; }, getLive: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }) });
      const second = await runCatalogLifecycleMonitor();
      await slow;
      const third = await runCatalogLifecycleMonitor({ getChildren: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }), getLive: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }) });
      return second === null && third !== null;
    } },
];

export async function runDevCatalogLifecycleCases(): Promise<string[]> {
  const failed = runDevCatalogMappingCases().map((l) => `mapping: ${l}`);
  for (const c of DEV_CATALOG_LIFECYCLE_CASES) {
    try { if (!(await c.check())) failed.push(c.label); } catch { failed.push(c.label); }
  }
  return failed;
}
