/**
 * refurbishmentIntelligenceDev.ts — Phase 14.8B DEV checks (AGENTS.md convention: run manually from Node, not CI):
 *   import { runDevRefurbishmentIntelligenceCases } from "@/lib/refurbishmentIntelligenceDev";
 *   console.log(await runDevRefurbishmentIntelligenceCases()); // [] when everything passes
 * Covers: display resolution (permanent precedence, fresh/stale/missing live evidence, ended/upcoming), known /
 * extended / ended refurbishments, early reopening vs isolated/contradictory/stale signals, recovery, the schedule
 * (resort-local windows across DST, vercel.json), and the catalog-findings read/audit shape. No network, no database.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import {
  CATALOG_FINDING_GROUP, assessCatalogParkHealth, evaluateCatalogItem, isCatalogFinalWindow, observeCatalogParkDay,
  type CatalogDayClass, type CatalogFindingType, type OpenFindingRef, type PlannedClosureContext, type StoredCatalogObservation,
} from "./catalogLifecycleDetector";
import { CATALOG_CRON_PATH, CATALOG_CRON_SCHEDULE } from "./catalogLifecycleMonitor";
import { queryCatalogFindingsPage } from "./catalogLifecycleStore";
import { applyMaintainedClosureDisplay } from "./liveWaitApi";
import { isClosureStatusEnforced, type ClosureEntry } from "./plannedClosures";
import {
  EARLY_REOPEN_LIVE_MAX_AGE_MS, REFURBISHMENT_FINDING_TYPES, evaluateRefurbishment, isFreshOperatingSignal, resolveClosureDisplay,
} from "./refurbishmentIntelligence";
import { addDaysToLocalDate } from "./resortTime";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { MappedCatalogItem } from "./themeParksCatalogMapping";
import type { ThemeParksLive, ThemeParksLiveEntry, ThemeParksResult } from "./themeParksApi";

const PARK: ParkId = "mk";
const PARK_ENTITY = THEMEPARKS_PARKS.mk.entityId;
const TODAY = "2026-12-02";
/** 20:00Z = 15:00 EST (inside the final window). */
const AFTERNOON = new Date("2026-12-02T20:00:00Z");
const NOW = new Date("2026-12-02T18:00:00Z");
const RIDE: MappedCatalogItem = {
  category: "attraction", itemKey: "attraction:test-ride", name: "Test Ride", parkId: PARK, entityType: "ATTRACTION",
  provider: [{ entityId: "11111111-1111-4111-8111-111111111111", providerName: "Test Ride" }],
};

const iso = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const MIN = 60_000;
const none = new Map<CatalogFindingType, OpenFindingRef>();
const date = (ago: number) => addDaysToLocalDate(TODAY, -ago) as string;

function ctx(dateRange: string | undefined, closureType: "TEMPORARY" | "PERMANENT" = "TEMPORARY"): PlannedClosureContext {
  const entry: ClosureEntry = { name: "Test Ride", parkId: PARK, dateRange, closureType };
  return { entry, enforced: isClosureStatusEnforced(dateRange, new Date(`${TODAY}T12:00:00`), closureType) };
}
type Spec = [ago: number, cls: CatalogDayClass, basis?: string, final?: boolean];
const obs = (spec: Spec[]): StoredCatalogObservation[] => spec.map(([ago, cls, basis, final]) => ({
  itemKey: RIDE.itemKey, localDate: date(ago), dayClass: cls, final: final ?? true, basis: basis ?? null, driftKind: null, identityChecked: false,
}));
const days = (from: number, to: number, cls: CatalogDayClass, basis: string): Spec[] => Array.from({ length: from - to + 1 }, (_, i) => [from - i, cls, basis] as Spec);
const REFURB = "provider_refurbishment_unplanned";
const OPEN_DURING = "operating_during_planned_closure";

const evalR = (o: StoredCatalogObservation[], pc: PlannedClosureContext | null, open = none) => evaluateRefurbishment({ today: TODAY, observations: o, open, plannedClosure: pc });
const evalItem = (o: StoredCatalogObservation[], pc: PlannedClosureContext | null, open = none, category: "attraction" | "dining" = "attraction") =>
  evaluateCatalogItem({ today: TODAY, category, observations: o, open, plannedClosure: pc });
const confirmTypes = (r: { confirm: Array<{ type: string }> }) => r.confirm.map((c) => c.type).sort().join(",");
const openRef = (type: CatalogFindingType, lastConfirmedAgo: number): Map<CatalogFindingType, OpenFindingRef> => new Map([[type, { firstDetectedDate: date(lastConfirmedAgo + 2), lastConfirmedDate: date(lastConfirmedAgo) }]]);

const entry = (entityId: string, status: string | null): ThemeParksLiveEntry =>
  ({ entityId, name: "x", entityType: "ATTRACTION", parkId: PARK_ENTITY, externalId: null, status, lastUpdated: null, showtimes: [], droppedShowtimes: 0 });
function liveWith(testStatus: string): ThemeParksResult<ThemeParksLive> {
  const filler = Array.from({ length: 12 }, (_, i) => entry(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, "OPERATING"));
  return { ok: true, data: { entityId: PARK_ENTITY, name: "Magic Kingdom Park", timeZone: "America/New_York", entries: [...filler, entry(RIDE.provider[0].entityId, testStatus)], droppedEntries: 0, droppedShowtimes: 0 }, meta: { origin: "network", fetchedAt: AFTERNOON.getTime(), etag: null } };
}
function observeWith(status: string, pc: PlannedClosureContext | null) {
  const res = liveWith(status);
  const health = assessCatalogParkHealth(res, AFTERNOON, PARK_ENTITY, "WDW");
  return observeCatalogParkDay({ parkId: PARK, resort: "WDW", instant: AFTERNOON, items: [RIDE], live: res, health, drift: [], plannedClosureFor: () => pc })[0];
}

async function readFileUtf8(rel: string[]): Promise<string | null> {
  const fs = await import("node:fs");
  const path = await import("node:path");
  for (const base of [process.cwd(), path.join(process.cwd(), "apps/web"), path.join(process.cwd(), "..")]) {
    for (const r of rel) { const p = path.join(base, r); if (fs.existsSync(p)) return fs.readFileSync(p, "utf8"); }
  }
  return null;
}

export const DEV_REFURBISHMENT_CASES: Array<{ label: string; check: () => boolean | Promise<boolean> }> = [
  // ---- display ----
  { label: "TEMPORARY active closure, no live row (mock/missing) → Refurbishment", check: () => resolveClosureDisplay({ dateRange: "2026-11-01 - 2027-03-01" }, NOW, undefined).kind === "refurbishment" },
  { label: "TEMPORARY with no date range (indefinite) stays enforced → Refurbishment", check: () => resolveClosureDisplay({ dateRange: undefined }, NOW, undefined).kind === "refurbishment" },
  { label: "fresh open + positive wait overrides TEMPORARY (early reopening) without touching the record", check: () => {
      const entryRec = { dateRange: "2026-11-01 - 2027-03-01", closureType: "TEMPORARY" as const };
      const before = JSON.stringify(entryRec);
      return resolveClosureDisplay(entryRec, NOW, { is_open: true, wait_time: 15, last_updated: iso(5 * MIN) }).kind === "early_reopening" && JSON.stringify(entryRec) === before;
    } },
  { label: "stale live operating row never overrides (older than the freshness bound)", check: () => resolveClosureDisplay({ dateRange: "2026-11-01 - 2027-03-01" }, NOW, { is_open: true, wait_time: 15, last_updated: iso(EARLY_REOPEN_LIVE_MAX_AGE_MS + MIN) }).kind === "refurbishment" },
  { label: "missing/invalid timestamp, wait 0, is_open false or null wait never override", check: () => {
      const e = { dateRange: "2026-11-01 - 2027-03-01" };
      return ["refurbishment"].every((k) => [
        { is_open: true, wait_time: 15 }, { is_open: true, wait_time: 15, last_updated: "garbage" }, { is_open: true, wait_time: 0, last_updated: iso(MIN) },
        { is_open: false, wait_time: 15, last_updated: iso(MIN) }, { is_open: true, wait_time: null, last_updated: iso(MIN) },
      ].every((l) => resolveClosureDisplay(e, NOW, l).kind === k));
    } },
  { label: "future-dated provider timestamp is not fresh evidence", check: () => !isFreshOperatingSignal({ is_open: true, wait_time: 10, last_updated: iso(-30 * MIN) }, NOW) && isFreshOperatingSignal({ is_open: true, wait_time: 10, last_updated: iso(-2 * MIN) }, NOW) },
  { label: "PERMANENT closure is NEVER overridden, even by fresh operating evidence or past the retention window", check: () => {
      const fresh = { is_open: true, wait_time: 30, last_updated: iso(MIN) };
      return resolveClosureDisplay({ dateRange: "2026-01-01 - TBD", closureType: "PERMANENT" }, NOW, fresh).kind === "permanent_closed"
        && resolveClosureDisplay({ dateRange: "2020-01-01 - TBD", closureType: "PERMANENT" }, NOW, fresh).kind === "permanent_closed"
        && resolveClosureDisplay({ dateRange: undefined, closureType: "PERMANENT" }, NOW, fresh).kind === "permanent_closed";
    } },
  { label: "ended TEMPORARY and UPCOMING closures are not enforced (live status governs, timing semantics unchanged)", check: () =>
      resolveClosureDisplay({ dateRange: "2026-01-01 - 2026-06-01" }, NOW, undefined).kind === "not_enforced"
      && resolveClosureDisplay({ dateRange: "2027-01-01 - 2027-02-01" }, NOW, undefined).kind === "not_enforced"
      && resolveClosureDisplay(undefined, NOW, undefined).kind === "not_enforced" },

  { label: "fallback (mock/outage) path keeps the maintained presentation: enforced TEMPORARY → Refurbishment, PERMANENT → plain CLOSED, others untouched", check: () => {
      const row = (name: string, status: "OPERATING" | "CLOSED" = "OPERATING") => ({ id: name, themeParksId: name, name, resortId: "WDW" as const, parkId: "mk" as const, status, waitMins: status === "OPERATING" ? 20 : null, updatedAt: "", waitSource: "fallback" as const });
      const out = applyMaintainedClosureDisplay([row("Walt Disney\u2019s Carousel of Progress", "CLOSED"), row("Space Mountain")], new Date("2026-12-01T12:00:00"));
      return out[0].refurbishment === true && out[0].status === "CLOSED" && out[0].waitMins === null && out[1].refurbishment === undefined && out[1].status === "OPERATING";
    } },

  // ---- known / extended / ended refurbishments ----
  { label: "known refurbishment (enforced): known_closure days raise no refurbishment, closure or duplicate flag", check: () => {
      const e = evalItem(obs(days(20, 0, "known_closure", "planned_closure")), ctx("2026-11-01 - 2027-03-01"));
      return e.confirm.length === 0 && e.resolve.length === 0;
    } },
  { label: "extended refurbishment: end date passed + provider closed ≥ 2 final days after it → refurbishment_extension (no invented date)", check: () => {
      const r = evalR(obs([...days(14, 8, "known_closure", "planned_closure"), ...days(6, 0, "closed", REFURB)]), ctx("2026-11-01 - 2026-11-25"));
      const f = r.confirm[0];
      return confirmTypes(r) === "refurbishment_extension" && f.evidence.reopeningDate === null && f.evidence.maintainedEnd === "2026-11-25" && f.evidence.daysPastMaintainedEnd === 7 && f.evidence.providerClosedFinalDaysAfterEnd === 7;
    } },
  { label: "one closed day after the end date (or only provisional ones) is not an extension", check: () =>
      confirmTypes(evalR(obs([[0, "closed", REFURB]]), ctx("2026-11-01 - 2026-11-25"))) === ""
      && confirmTypes(evalR(obs([[1, "closed", REFURB, false], [0, "closed", REFURB, false]]), ctx("2026-11-01 - 2026-11-25"))) === "" },
  { label: "closed days dated before/at the maintained end never count toward an extension", check: () => confirmTypes(evalR(obs(days(6, 3, "closed", REFURB)), ctx("2026-11-01 - 2026-12-05"))) === "" },
  { label: "ended refurbishment that reopened (operating after the closed days) raises nothing and resolves an open extension", check: () => {
      const o = obs([...days(6, 3, "closed", REFURB), [1, "operating", "operating"], [0, "operating", "operating"]]);
      const r = evalR(o, ctx("2026-11-01 - 2026-11-25"), openRef("refurbishment_extension", 3));
      return confirmTypes(r) === "" && r.resolve.length === 1 && r.resolve[0].evidence.recovery === "reopened_after_overdue";
    } },
  { label: "open extension resolves when the maintained record is updated to cover today (no duplicate flag)", check: () => {
      const r = evalR(obs(days(3, 0, "known_closure", "planned_closure")), ctx("2026-11-01 - 2027-01-15"), openRef("refurbishment_extension", 1));
      return r.resolve.length === 1 && r.resolve[0].evidence.recovery === "maintained_record_updated" && r.confirm.length === 0;
    } },
  { label: "ended record with an open extension that is still met is refreshed, not duplicated or resolved", check: () => {
      const r = evalR(obs(days(3, 0, "closed", REFURB)), ctx("2026-11-01 - 2026-11-25"), openRef("refurbishment_extension", 1));
      return confirmTypes(r) === "refurbishment_extension" && r.resolve.length === 0;
    } },
  { label: "unlisted refurbishment: provider REFURBISHMENT on ≥ 7 final days with no maintained record → refurbishment_new", check: () => {
      const r = evalR(obs(days(7, 0, "closed", REFURB)), null);
      return confirmTypes(r) === "refurbishment_new" && r.confirm[0].evidence.maintainedRecord === false && r.confirm[0].evidence.reopeningDate === null;
    } },
  { label: "6 refurbishment days, plain provider CLOSED, or an interrupting operating day do not raise refurbishment_new", check: () =>
      confirmTypes(evalR(obs(days(5, 0, "closed", REFURB)), null)) === ""
      && confirmTypes(evalR(obs(days(7, 0, "closed", "provider_closed")), null)) === ""
      && confirmTypes(evalR(obs([...days(7, 3, "closed", REFURB), [2, "operating", "operating"], ...days(1, 0, "closed", REFURB)]), null)) === "" },
  { label: "a maintained record (even ended/upcoming) suppresses refurbishment_new; a newly added record resolves an open one", check: () => {
      const o = obs(days(7, 0, "closed", REFURB));
      const r = evalR(o, ctx("2026-11-01 - 2027-03-01"), openRef("refurbishment_new", 1));
      return confirmTypes(evalR(o, ctx("2026-11-01 - 2026-11-20"))).includes("refurbishment_new") === false && r.resolve.length === 1 && r.resolve[0].evidence.recovery === "maintained_record_added";
    } },
  { label: "stale/missing data: no rows, unknown rows and provisional (non-final) rows raise nothing", check: () =>
      confirmTypes(evalR([], null)) === "" && confirmTypes(evalR([], ctx("2026-11-01 - 2026-11-25"))) === ""
      && confirmTypes(evalR(obs(days(9, 0, "closed", REFURB).map(([a, c, b]) => [a, c, b, false] as Spec)), null)) === ""
      && confirmTypes(evalR(obs(days(9, 0, "unknown", "park_not_open")), null)) === "" },

  // ---- early reopening / contradictory ----
  { label: "early reopening: operating on 2 distinct days during an enforced TEMPORARY closure → early_reopening, record untouched", check: () => {
      const r = evalR(obs([[2, "known_closure", "planned_closure"], [1, "operating", OPEN_DURING], [0, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"));
      const f = r.confirm[0];
      return confirmTypes(r) === "early_reopening" && f.evidence.operatingFinalDays === 2 && f.evidence.reopeningDate === null && f.evidence.daysBeforeMaintainedEnd === 61;
    } },
  { label: "an isolated single operating day is held, not a finding", check: () => {
      const r = evalR(obs([[0, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"));
      return r.confirm.length === 0 && r.held.some((h) => h.startsWith("isolated_operating_signal"));
    } },
  { label: "contradictory observations (closed again after operating) are held, no finding", check: () => {
      const r = evalR(obs([[2, "operating", OPEN_DURING], [1, "operating", OPEN_DURING], [0, "known_closure", "planned_closure"]]), ctx("2026-11-01 - 2027-02-01"));
      return r.confirm.length === 0 && r.held.some((h) => h.startsWith("contradictory_provider_observations"));
    } },
  { label: "a provisional (non-final) closed observation does not contradict verified operation", check: () =>
      confirmTypes(evalR(obs([[2, "operating", OPEN_DURING], [1, "operating", OPEN_DURING], [0, "known_closure", "planned_closure", false]]), ctx("2026-11-01 - 2027-02-01"))) === "early_reopening" },
  { label: "operating days that are too old do not confirm a CURRENT early reopening", check: () => {
      const r = evalR(obs([[6, "operating", OPEN_DURING], [5, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"));
      return r.confirm.length === 0 && r.held.some((h) => h.startsWith("stale_operating_signal"));
    } },
  { label: "PERMANENT closure precedence: operating evidence never raises an early-reopening finding", check: () => {
      const r = evalR(obs(days(3, 0, "operating", OPEN_DURING)), ctx("2026-01-01 - TBD", "PERMANENT"));
      return r.confirm.length === 0 && r.held.some((h) => h.startsWith("permanent_closure_precedence"));
    } },
  { label: "open early_reopening: refreshed while met; resolves when the closure ends or closed is observed again", check: () => {
      const o = obs([[1, "operating", OPEN_DURING], [0, "operating", OPEN_DURING]]);
      const still = evalR(o, ctx("2026-11-01 - 2027-02-01"), openRef("early_reopening", 1));
      const ended = evalR(o, ctx("2026-11-01 - 2026-11-30"), openRef("early_reopening", 1));
      const again = evalR(obs([[1, "known_closure", "planned_closure"], [0, "known_closure", "planned_closure"]]), ctx("2026-11-01 - 2027-02-01"), openRef("early_reopening", 3));
      return confirmTypes(still) === "early_reopening" && still.resolve.length === 0
        && ended.resolve[0]?.evidence.recovery === "maintained_closure_no_longer_enforced"
        && again.resolve[0]?.evidence.recovery === "closure_observed_again";
    } },

  // ---- observation → evaluation wiring (detector) ----
  { label: "observation: provider REFURBISHMENT with an ENDED maintained record is `closed` (not known_closure), basis refurbishment", check: () => { const o = observeWith("REFURBISHMENT", ctx("2026-11-01 - 2026-11-25")); return o.dayClass === "closed" && o.basis === REFURB && o.final; } },
  { label: "observation: provider REFURBISHMENT inside an enforced record is known_closure (no duplicate flag)", check: () => { const o = observeWith("REFURBISHMENT", ctx("2026-11-01 - 2027-03-01")); return o.dayClass === "known_closure" && o.basis === "planned_closure"; } },
  { label: "observation: OPERATING during enforced TEMPORARY or PERMANENT closure is recorded `operating` with the conflict basis", check: () =>
      observeWith("OPERATING", ctx("2026-11-01 - 2027-03-01")).basis === OPEN_DURING && observeWith("OPERATING", ctx("2026-01-01 - TBD", "PERMANENT")).basis === OPEN_DURING },
  { label: "evaluateCatalogItem merges refurbishment findings and exposes held signals; dining never gets them", check: () => {
      const e = evalItem(obs([[1, "operating", OPEN_DURING], [0, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"));
      const held = evalItem(obs([[0, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"));
      const dining = evalItem(obs(days(9, 0, "closed", REFURB)), null, none, "dining");
      return e.confirm.map((c) => c.type).includes("early_reopening") && held.held.length === 1 && dining.confirm.length === 0 && dining.held.length === 0;
    } },
  { label: "unlisted refurbishment overlaps sustained_closure only after 14 days; both findings carry distinct types/groups", check: () => {
      const e = evalItem(obs(days(15, 0, "closed", REFURB)), null);
      const t = e.confirm.map((c) => c.type);
      return t.includes("refurbishment_new") && t.includes("sustained_closure") && CATALOG_FINDING_GROUP.refurbishment_new === "refurbishment_reopening" && CATALOG_FINDING_GROUP.sustained_closure === "closure_status";
    } },
  { label: "open refurbishment findings are never resolved by the generic operating-days rule while their own rule still holds", check: () => {
      const e = evalItem(obs([[1, "operating", OPEN_DURING], [0, "operating", OPEN_DURING]]), ctx("2026-11-01 - 2027-02-01"), openRef("early_reopening", 3));
      return e.resolve.length === 0 && e.confirm.some((c) => c.type === "early_reopening");
    } },
  { label: "every finding type has an audit group and refurbishment types are exactly the three new ones", check: () =>
      (Object.keys(CATALOG_FINDING_GROUP) as CatalogFindingType[]).length === 7 && REFURBISHMENT_FINDING_TYPES.every((t) => CATALOG_FINDING_GROUP[t] === "refurbishment_reopening") },
  { label: "db-schema.sql accepts every finding type (constraint widened for an already-migrated 14.8A database)", check: async () => {
      const sql = await readFileUtf8(["src/lib/db-schema.sql", "apps/web/src/lib/db-schema.sql"]);
      if (!sql) return false;
      const types = Object.keys(CATALOG_FINDING_GROUP);
      const checks = sql.match(/finding_type IN \([^)]*\)/g) ?? [];
      return checks.length >= 2 && checks.every((c) => types.every((t) => c.includes(`'${t}'`)))
        && sql.includes("DROP CONSTRAINT IF EXISTS catalog_lifecycle_findings_type_chk");
    } },

  // ---- local dates and scheduling ----
  { label: "evidence is keyed by the resort-local date (window start from the local 'today', not UTC)", check: () => date(0) === "2026-12-02" && date(6) === "2026-11-26" && evalR(obs([[0, "closed", REFURB]]), null).confirm.length === 0 },
  { label: "schedule: `0 23 * * *` UTC keeps every hour-minute inside the resort-local final window [15:00, 24:00) at BOTH resorts, winter and summer", check: () => {
      if (CATALOG_CRON_SCHEDULE !== "0 23 * * *") return false;
      for (const day of ["2027-01-15", "2027-07-15", "2027-03-14", "2027-11-07", "2027-03-28"]) {
        for (let m = 0; m < 60; m += 5) {
          const at = new Date(`${day}T23:${String(m).padStart(2, "0")}:00Z`);
          if (!isCatalogFinalWindow("WDW", at) || !isCatalogFinalWindow("DLR", at)) return false;
        }
      }
      return true;
    } },
  { label: "schedule: 22:00 UTC would miss DLR in winter (documents why 23:00 was chosen)", check: () => !isCatalogFinalWindow("DLR", new Date("2027-01-15T22:30:00Z")) },
  { label: "vercel.json: catalog schedule registered once at the shared cron expression; existing schedules preserved; snapshot dispatch runs after it; no legacy crons", check: async () => {
      const raw = await readFileUtf8(["vercel.json", "apps/web/vercel.json"]);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { crons?: unknown; schedules: Record<string, { path: string; schedule: string; timezone?: string; requestMethod?: string }> };
      if (parsed.crons !== undefined || !parsed.schedules) return false;
      const crons = Object.values(parsed.schedules);
      if (!crons.every((c) => c.requestMethod === "GET" && c.timezone === "UTC")) return false;
      const mine = crons.filter((c) => c.path === CATALOG_CRON_PATH);
      const need = ["/api/cron/park-hours", "/api/cron/entertainment-lifecycle?window=wdw", "/api/cron/entertainment-lifecycle?window=dlr", "/api/cron/lifecycle-snapshot-dispatch"];
      const dispatch = crons.find((c) => c.path === "/api/cron/lifecycle-snapshot-dispatch");
      return mine.length === 1 && mine[0].schedule === CATALOG_CRON_SCHEDULE && need.every((p) => crons.some((c) => c.path === p)) && dispatch?.schedule === "0 9 * * *" && new Set(crons.map((c) => c.path)).size === crons.length;
    } },

  // ---- audit read shape (fake Queryable) ----
  { label: "findings page: maps rows, clamps the limit, reports the total, never invents rows", check: async () => {
      const calls: string[] = [];
      const row = { park_id: "mk", item_key: "attraction:test-ride", category: "attraction", item_name: "Test Ride", finding_type: "early_reopening", status: "open", first_d: "2026-12-01", last_d: "2026-12-02", resolved_d: null, evidence: { a: 1 }, limitations: ["x"], resolution_evidence: null, audit_status: "unreviewed" };
      const q = { query: async (text: string) => { calls.push(text); return text.includes("COUNT(*)") ? { rowCount: 1, rows: [{ n: "7" }] } : { rowCount: 1, rows: [row] }; } };
      const p = await queryCatalogFindingsPage(q, { limit: 99999 });
      const empty = await queryCatalogFindingsPage({ query: async (t: string) => (t.includes("COUNT(*)") ? { rowCount: 1, rows: [{ n: "0" }] } : { rowCount: 0, rows: [] }) }, {});
      return p.limit === 1000 && p.total === 7 && p.findings.length === 1 && p.findings[0].type === "early_reopening" && p.findings[0].auditStatus === "unreviewed"
        && calls.every((c) => c.includes("status = 'open'")) && empty.findings.length === 0 && empty.total === 0;
    } },
  { label: "findings page propagates database errors (the route reports 'unavailable', never 'no findings')", check: async () => {
      try { await queryCatalogFindingsPage({ query: async () => { throw new Error("db"); } }, {}); return false; } catch { return true; }
    } },
];

export async function runDevRefurbishmentIntelligenceCases(): Promise<string[]> {
  const failed: string[] = [];
  for (const c of DEV_REFURBISHMENT_CASES) {
    try { if (!(await c.check())) failed.push(c.label); } catch { failed.push(c.label); }
  }
  return failed;
}
