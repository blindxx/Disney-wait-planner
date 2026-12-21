/**
 * entertainmentShowtimes.ts — Phase 12.3 normalized Entertainment showtimes.
 *
 * The single server-side boundary between ThemeParks.wiki live data and any
 * consumer that wants "today's showtimes for a curated DWP Entertainment
 * entry". It sits above the existing ThemeParks client (themeParksApi.ts) and
 * the explicit DWP→provider UUID mapping (themeParksEntertainmentMapping.ts);
 * consumers (Wait Times today, Today/Tom later) must use this output and never
 * interpret or join raw provider data themselves.
 *
 * Scope: only active curated DWP Entertainment (ENTERTAINMENT_PLACES) for one
 * park is ever returned. Provider entities are resolved solely via explicit
 * mapped UUIDs — no name matching, no provider-only entries. DWP stays the
 * identity authority; Queue-Times stays attraction wait/open authority.
 *
 * Normalized per-entry `status`:
 *   upcoming     ≥1 known performance today not yet passed
 *   all_passed   known performances today, all passed  → "No more showtimes today"
 *   none_posted  provider answered; none known today   → "No showtimes posted"
 *   unavailable  provider failed / no usable data      → "Showtimes unavailable"
 *   unmapped     intentionally unmapped; never provider-checked → "Showtimes not tracked"
 *                (Phase 14.4B: a truthful label, never blank, and distinct from
 *                "No showtimes posted" — which claims the provider answered empty)
 * `stale` (park-level) marks stale-if-error data (provider refresh failed,
 * last good payload served) so it stays distinguishable from current data; it
 * does not change the status. Provider `lastUpdated` is retained as
 * maintenance metadata only — never used as a freshness/trust test.
 *
 * Showtimes are never fabricated. Only provider showtime types in
 * PERFORMANCE_SHOWTIME_TYPES count as performances; other types (notably
 * "Operating", which carries operating hours on meet-and-greet style SHOW
 * entities) are excluded and only counted in `provider` metadata.
 *
 * Completeness: a mapped entry is only claimed empty ("No showtimes posted")
 * when every mapped provider ref is present in the live payload and no
 * showtime that could matter today is of an unrecognized type. A missing ref
 * (live omits dormant entities) or an unrecognized type is uncertainty, so a
 * result with no performances then becomes `unavailable`; usable performances
 * from present refs are still returned, with `incomplete: true`.
 *
 * Client-safe: this module has only type imports from the (server-only)
 * ThemeParks client, so the browser may reuse the pure helpers below
 * (`resolveShowtimesResponse`, `showtimesForDisplay`) to degrade consistently
 * on request failure or resort-local date rollover. The server fetch lives in
 * entertainmentShowtimesService.ts.
 *
 * DEV checks (run manually, returns failing labels): runDevEntertainmentShowtimeCases().
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { ENTERTAINMENT_PLACES, getLegacyEntertainmentPlaces } from "./entertainmentSuggestions";
import {
  MIN_PUBLISHED_ENTITIES_TODAY,
  buildParkHistoryEvidence,
  historyShowsActivityToday,
  historySupportForRef,
  type InactivityBasis,
  type ParkHistoryEvidence,
} from "./entertainmentHistory";
import { PARK_TO_RESORT } from "./parkMetadata";
import { effectiveEntertainmentMapping } from "./provisionalMapping";
import type { ProvisionalAssociation } from "./providerDiscovery";
import { getPartyNightState } from "./seasonalEvents";
import { filterEligibleProviderRefs } from "./seasonalEntertainmentDisplayNames";
import { addDaysToLocalDate, formatResortLocalTime, getResortLocalDate } from "./resortTime";
import type {
  ThemeParksError,
  ThemeParksHistoryDaily,
  ThemeParksLive,
  ThemeParksResult,
  ThemeParksShowtime,
} from "./themeParksApi";
import {
  entertainmentMappingKey,
  getEntertainmentProviderMapping,
  getLegacyProviderMapping,
  isLegacyIdentityEstablished,
  type EntertainmentProviderMapping,
} from "./themeParksEntertainmentMapping";

// ============================================
// TYPES
// ============================================

export type EntertainmentShowtimeStatus =
  | "upcoming"
  | "all_passed"
  | "none_posted"
  | "unavailable"
  | "unmapped";

/** Consumer-facing copy for non-upcoming states. */
export const SHOWTIME_STATUS_MESSAGES: Record<EntertainmentShowtimeStatus, string | null> = {
  upcoming: null,
  all_passed: "No more showtimes today",
  none_posted: "No showtimes posted",
  unavailable: "Showtimes unavailable",
  unmapped: "Showtimes not tracked",
};

/** Compact note shown beside known upcoming times when the schedule is incomplete (not exhaustive). */
export const PARTIAL_SHOWTIMES_NOTE = "More showtimes may be unavailable";

/** Provider showtime `type` values that are real performances. */
export const PERFORMANCE_SHOWTIME_TYPES: readonly string[] = ["Performance Time", "Special Ticketed Event"];
/** Known non-performance types (e.g. operating hours on meet-and-greet SHOW entities): excluded, not uncertain. */
export const NON_PERFORMANCE_SHOWTIME_TYPES: readonly string[] = ["Operating"];
/** Label used in `unrecognizedTypes` for a showtime with no type. */
export const UNTYPED_SHOWTIME_LABEL = "(untyped)";

export interface EntertainmentPerformance {
  /** Offset-aware ISO start, verbatim from the provider. */
  startTime: string;
  endTime: string | null;
  /** Resort-local start, e.g. "7:30 PM". */
  localTime: string;
  /** Provider type label ("Performance Time" | "Special Ticketed Event"). */
  type: string | null;
  /** True when the performance has already passed (end, else start, before now). */
  passed: boolean;
}

export interface EntertainmentShowtimeProviderRef {
  entityId: string;
  /** Entity present in the provider's live payload for this park. */
  present: boolean;
  /** Provider status (OPERATING/CLOSED/...), when present. Metadata only. */
  status: string | null;
  /** Provider's own lastUpdated — maintenance/drift metadata, NOT a trust test. */
  lastUpdated: string | null;
  /** Raw provider showtimes seen (all types, any day). */
  rawShowtimeCount: number;
  /** Showtimes excluded for a known non-performance type (e.g. "Operating"). */
  excludedShowtimeCount: number;
  /** Malformed showtime records the ThemeParks validation discarded for this entity (dates unknown). */
  droppedShowtimeCount: number;
  /** Showtimes (any day) whose type is neither a performance nor a known non-performance type. */
  unrecognizedShowtimeCount: number;
}

export interface EntertainmentShowtimeEntry {
  dwpName: string;
  parkId: ParkId;
  status: EntertainmentShowtimeStatus;
  /** All of today's known performances (resort-local), deduped, ascending. May be non-empty for `unavailable` (incomplete data whose known performances have all passed). */
  performances: EntertainmentPerformance[];
  /** Copy for none_posted/all_passed/unavailable; null otherwise. */
  message: string | null;
  /**
   * True when completeness is uncertain: a mapped ref was absent from the live
   * payload, the payload was fetched on a different resort-local day, a ref had malformed showtime records dropped by validation, or an
   * unrecognized-type showtime falls on today. `performances`
   * may then be partial; with none, the status is `unavailable`.
   */
  incomplete: boolean;
  /** Distinct unrecognized provider showtime types dated today (maintenance metadata). */
  unrecognizedTypes: string[];
  /** Per-ref provider metadata; empty for unmapped/unavailable-by-failure. */
  provider: EntertainmentShowtimeProviderRef[];
  /** Reason, for unmapped entries (from the mapping). */
  unmappedReason?: string;
  /**
   * Phase 14.4.1: true ONLY when complete, current, date-specific provider
   * evidence confirms the entry has no performance and no operating hours on
   * `localDate` (see `scanDayActivity` / `entryFromMapping` for the exact
   * conditions). Absent/false means "not confirmed" — never "performs today",
   * and never a reason to hide. Older bodies lacking the field are unconfirmed.
   */
  confirmedNoActivityToday?: boolean;
  /**
   * Phase 14.4.2: how `confirmedNoActivityToday` was established, for
   * diagnostics only — "forward_horizon" (feed demonstrably extends past
   * today), "history" / "history_party" / "history_weekly" (ThemeParks history corroborated a
   * clean live empty day; see entertainmentHistory.ts). Absent when unconfirmed.
   */
  inactivityBasis?: InactivityBasis;
  /**
   * Phase 14.4.2: live data is clean and empty today but the forward horizon
   * does not prove it, so history COULD decide. Lets the server fetch history
   * only when it can matter (bounded provider usage). Never a reason to hide.
   */
  historyCandidate?: boolean;
}

export interface EntertainmentShowtimeMeta {
  origin: "network" | "cache" | "revalidated" | "stale";
  /** Epoch ms the provider last confirmed this payload. */
  fetchedAt: number;
  /** Present iff stale: why the refresh failed. */
  staleReason?: ThemeParksError;
}

export interface ParkEntertainmentShowtimes {
  parkId: ParkId;
  resort: ResortId;
  /** Resort-local calendar date the performances were filtered to. */
  localDate: string;
  /** ISO instant the passed/upcoming split was computed against. */
  asOf: string;
  /** Resort-local date the provider payload was fetched on; null on failure. A value ≠ `localDate` makes every mapped schedule incomplete. */
  fetchedLocalDate: string | null;
  /** True iff the data is stale-if-error (provider refresh failed). */
  stale: boolean;
  /** Provider response metadata; null when the provider call failed outright. */
  meta: EntertainmentShowtimeMeta | null;
  /** Typed provider failure when there was no usable data; null otherwise. */
  error: ThemeParksError | null;
  /** Every active curated Entertainment entry for the park. */
  entries: EntertainmentShowtimeEntry[];
  /**
   * Phase 14.5D: provider showtimes for LEGACY catalog shows whose provider identity is established
   * (`isLegacyIdentityEstablished`: park-qualified, exact, unambiguous). Never part of `entries`: the
   * pages render one only while the lifecycle monitor has persisted it as a legacy comeback
   * (`lifecycleLegacyComebacks`), so a legacy show is never listed on provider data alone. Absent on
   * failed fetches and when no legacy identity is established.
   */
  legacyEntries?: EntertainmentShowtimeEntry[];
  /**
   * Phase 14.5D: canonical legacy names the lifecycle monitor has persisted as comebacks (attached by
   * the API route). Absent = unknown: no legacy show is surfaced.
   */
  lifecycleLegacyComebacks?: string[];
  /** Phase 14.5D follow-up: persisted validated discovered legacy provider identities (attached by the route; lets the page re-validate comebacks). */
  lifecycleLegacyIdentities?: Array<{ parkId: ParkId; name: string; entityId: string; providerName: string }>;
  /**
   * Phase 14.5C: canonical names the lifecycle monitor has persisted as auto-hidden
   * (attached by the API route, never by the normalizer). Absent = unknown: nothing
   * automatic is hidden. Applied via entertainmentLifecycleVisibility.ts only.
   */
  lifecycleAutoHidden?: string[];
  /**
   * Phase 14.5C review fix: PROVIDER-WIDE coverage of the live payload (not just curated
   * entries): distinct live entities (any type) with a record overlapping today, and
   * the entities/showtimes the validation layer discarded. Lets the lifecycle monitor
   * judge feed health independent of how many curated shows a park has, and refuse to
   * read a discarded (malformed) entity as genuine absence. Absent on failed fetches.
   */
  providerCoverage?: { publishedEntities: number; droppedEntities: number; droppedShowtimes: number };
  /** Phase 14.5C: registry-hidden names durably overridden by a verified performance (registry record unchanged). */
  lifecycleRegistryRestored?: string[];
}

// ============================================
// NORMALIZATION (pure)
// ============================================

function toMs(iso: string): number {
  return new Date(iso).getTime();
}

/**
 * Single "passed" rule: a performance is passed once its end — or its start,
 * when there is no meaningful end (absent, or not after the start) — is before
 * `nowMs`. No grace period.
 */
export function isPerformancePassed(startMs: number, endMs: number, nowMs: number): boolean {
  return Math.max(startMs, Number.isFinite(endMs) ? endMs : startMs) < nowMs;
}

/** Single status rule over today's known performances (shared by the normalizer and display re-evaluation). */
export function statusForPerformances(
  performances: Array<{ passed: boolean }>,
  incomplete: boolean,
): EntertainmentShowtimeStatus {
  if (performances.some((p) => !p.passed)) return "upcoming"; // a known upcoming show is real even if the schedule is partial
  // "No more showtimes" / "none posted" are completeness claims: only complete data may make them.
  if (incomplete) return "unavailable";
  return performances.length > 0 ? "all_passed" : "none_posted";
}

export function collectPerformances(
  resort: ResortId,
  localDate: string,
  nowMs: number,
  raw: ThemeParksShowtime[],
): { performances: EntertainmentPerformance[]; unrecognizedTypes: string[] } {
  // start instant → { first-seen record, latest valid end instant seen }
  const byStart = new Map<number, { startTime: string; endTime: string | null; endMs: number; type: string }>();
  const unrecognized = new Set<string>();
  for (const s of raw) {
    const startMs = toMs(s.startTime);
    if (!Number.isFinite(startMs)) continue;
    // Resort-local "today": convert the instant, never trust the string's offset/date part.
    if (getResortLocalDate(resort, new Date(startMs)) !== localDate) continue;
    if (s.type !== null && NON_PERFORMANCE_SHOWTIME_TYPES.includes(s.type)) continue;
    if (s.type === null || !PERFORMANCE_SHOWTIME_TYPES.includes(s.type)) {
      unrecognized.add(s.type ?? UNTYPED_SHOWTIME_LABEL);
      continue;
    }
    const endMs = s.endTime ? toMs(s.endTime) : NaN;
    const existing = byStart.get(startMs);
    if (existing) {
      // Same start from another ref/record: one performance. Keep the LATEST
      // valid end so a longer/in-progress duration is never cut short.
      if (Number.isFinite(endMs) && (!Number.isFinite(existing.endMs) || endMs > existing.endMs)) {
        existing.endTime = s.endTime;
        existing.endMs = endMs;
      }
      continue;
    }
    byStart.set(startMs, { startTime: s.startTime, endTime: s.endTime, endMs, type: s.type });
  }
  // `passed` is computed only after merging, from the final end time.
  const performances = [...byStart.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([startMs, p]): EntertainmentPerformance => ({
      startTime: p.startTime,
      endTime: p.endTime,
      localTime: formatResortLocalTime(resort, new Date(startMs)),
      type: p.type,
      passed: isPerformancePassed(startMs, p.endMs, nowMs),
    }));
  return { performances, unrecognizedTypes: [...unrecognized].sort() };
}

/** Longest provider "Operating" interval accepted; anything longer is treated as invalid data, never displayed. */
export const MAX_OPERATING_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface EntertainmentOperatingInterval {
  /** Offset-aware ISO instants, verbatim from the provider. */
  startTime: string;
  endTime: string;
  /** Resort-local "9:00 AM–5:00 PM"; an end on a later resort-local day is suffixed " (next day)". */
  label: string;
}

/**
 * Today's provider "Operating" intervals (Phase 12.12) — operating hours, kept
 * separate from performances. An interval belongs to `localDate` by its
 * resort-local START (same rule as performances); one that began the previous
 * day and runs past midnight is not claimed for today. Only complete,
 * well-ordered intervals ≤ 24 h are kept (no end, invalid, reversed or
 * zero-length → dropped, never guessed). Duplicates and overlapping/touching
 * intervals from several refs are merged. Labels are formatted per-instant in
 * the resort zone, so DST days and overnight spans stay correct.
 */
export function collectOperatingIntervals(
  resort: ResortId,
  localDate: string,
  raw: ThemeParksShowtime[],
): EntertainmentOperatingInterval[] {
  return scanOperatingIntervals(resort, localDate, raw).intervals;
}

/**
 * As `collectOperatingIntervals`, plus `rejected`: the number of "Operating"
 * records that could not be used (unparseable start, missing/invalid/reversed/
 * over-long end) for today or an unknown date. Valid intervals on other days are
 * not rejections. Used to qualify hours as possibly incomplete.
 */
export function scanOperatingIntervals(
  resort: ResortId,
  localDate: string,
  raw: ThemeParksShowtime[],
): { intervals: EntertainmentOperatingInterval[]; rejected: number } {
  const spans: Array<{ s: number; e: number; startTime: string; endTime: string }> = [];
  let rejected = 0;
  for (const x of raw) {
    if (x.type === null || !NON_PERFORMANCE_SHOWTIME_TYPES.includes(x.type)) continue;
    const s = toMs(x.startTime);
    if (!Number.isFinite(s)) { rejected++; continue; }
    if (getResortLocalDate(resort, new Date(s)) !== localDate) continue;
    const e = x.endTime ? toMs(x.endTime) : NaN;
    if (!x.endTime || !Number.isFinite(e) || e <= s || e - s > MAX_OPERATING_INTERVAL_MS) { rejected++; continue; }
    spans.push({ s, e, startTime: x.startTime, endTime: x.endTime });
  }
  spans.sort((a, b) => a.s - b.s || a.e - b.e);
  const merged: typeof spans = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp.s <= last.e) {
      if (sp.e > last.e) { last.e = sp.e; last.endTime = sp.endTime; }
    } else {
      merged.push({ ...sp });
    }
  }
  const intervals = merged.map((m) => {
    // An end exactly at resort-local midnight closes today ("…–12:00 AM"); the
    // last included instant (end − 1 ms) decides, so only a later end is "next day".
    const nextDay = getResortLocalDate(resort, new Date(m.e - 1)) !== localDate;
    return {
      startTime: m.startTime,
      endTime: m.endTime,
      label: `${formatResortLocalTime(resort, new Date(m.s))}–${formatResortLocalTime(resort, new Date(m.e))}${nextDay ? " (next day)" : ""}`,
    };
  });
  return { intervals, rejected };
}

export interface DayActivityScan {
  /** A performance or operating interval overlaps `localDate` (including one that began the previous resort-local day and runs past midnight). */
  activeToday: boolean;
  /** A record that could matter for today cannot be interpreted (unparseable start, unrecognized/untyped type near today, unusable operating interval): today's emptiness is unproven. */
  uncertain: boolean;
  /** A valid performance/operating record exists on a LATER resort-local day: the feed demonstrably extends past today, so an empty today is a gap in a populated forward schedule. */
  forwardHorizon: boolean;
}

/**
 * Phase 14.4.1 — date-specific activity scan over ONE provider ref's showtimes.
 * Pure. Same resort-local-date rule as performances/hours (instants converted,
 * never the string's date part), but overlap-aware: a record belongs to today if
 * its resort-local start date ≤ today ≤ its last-instant date, so a late-night
 * record spanning midnight counts for both days. An empty array proves nothing
 * on its own: callers must also require `forwardHorizon` and `!uncertain`.
 */
export function scanDayActivity(resort: ResortId, localDate: string, raw: ThemeParksShowtime[]): DayActivityScan {
  const yesterday = addDaysToLocalDate(localDate, -1);
  const out: DayActivityScan = { activeToday: false, uncertain: false, forwardHorizon: false };
  for (const s of raw) {
    const startMs = toMs(s.startTime);
    if (!Number.isFinite(startMs)) { out.uncertain = true; continue; }
    const startDate = getResortLocalDate(resort, new Date(startMs));
    const endMs = s.endTime ? toMs(s.endTime) : NaN;
    const validEnd = Number.isFinite(endMs) && endMs > startMs;
    const endDate = validEnd ? getResortLocalDate(resort, new Date(endMs - 1)) : startDate;
    const overlaps = startDate <= localDate && localDate <= endDate;
    const isPerformance = s.type !== null && PERFORMANCE_SHOWTIME_TYPES.includes(s.type);
    const isOperating = s.type !== null && NON_PERFORMANCE_SHOWTIME_TYPES.includes(s.type);
    if (!isPerformance && !isOperating) {
      // Unrecognized/untyped: uncertainty only when it could be today's (today, yesterday-spanning, or unbounded).
      if (overlaps || startDate === localDate || startDate === yesterday) out.uncertain = true;
      continue;
    }
    if (overlaps) { out.activeToday = true; continue; }
    if (isOperating && startDate === yesterday && (!validEnd || endMs - startMs > MAX_OPERATING_INTERVAL_MS)) {
      out.uncertain = true; // unusable interval that began yesterday: cannot rule out that it spans midnight
      continue;
    }
    // A later-day record only proves the feed extends past today if it is usable:
    // an Operating record must pass the same validity checks as the shared hours
    // normalizer (valid later end, ≤ 24 h). Performances need only a valid start.
    const usable = !isOperating || (validEnd && endMs - startMs <= MAX_OPERATING_INTERVAL_MS);
    if (startDate > localDate && usable) out.forwardHorizon = true;
  }
  return out;
}

/**
 * Phase 14.4.2: distinct live entities (any type, any ref) that have a
 * performance/operating record overlapping today. A published-today quorum means
 * the provider has posted today's schedules, so an empty ref is meaningful — no
 * universal "midnight publication" hour is assumed.
 */
export function countEntitiesActiveToday(live: ThemeParksLive | null, resort: ResortId, localDate: string): number {
  if (!live) return 0;
  let n = 0;
  for (const e of live.entries) if (e.showtimes.length > 0 && scanDayActivity(resort, localDate, e.showtimes).activeToday) n++;
  return n;
}

export function entryFromMapping(
  m: EntertainmentProviderMapping,
  live: ThemeParksLive | null,
  resort: ResortId,
  localDate: string,
  nowMs: number,
  payloadCurrent: boolean,
  /** Stale-if-error payload (provider refresh failed): never evidence of inactivity. */
  payloadStale = false,
  /** Phase 14.4.2 park history evidence (null/unusable → forward-horizon proof only). */
  history: ParkHistoryEvidence | null = null,
): EntertainmentShowtimeEntry {
  const base = { dwpName: m.dwpName, parkId: m.parkId };
  if (m.disposition === "unmapped") {
    return { ...base, status: "unmapped", performances: [], message: SHOWTIME_STATUS_MESSAGES.unmapped, incomplete: false, unrecognizedTypes: [], provider: [], unmappedReason: m.reason };
  }
  if (!live) {
    return { ...base, status: "unavailable", performances: [], message: SHOWTIME_STATUS_MESSAGES.unavailable, incomplete: true, unrecognizedTypes: [], provider: [] };
  }
  const byId = new Map(live.entries.map((e) => [e.entityId.toLowerCase(), e]));
  // Phase 15.5A: run-only provider refs outside their confirmed run are not part of the mapping for this date — they add no
  // showtimes/hours/evidence and their absence is not incompleteness. Every downstream consumer reads `provider` / these refs.
  const refs = filterEligibleProviderRefs(m.parkId, m.dwpName, m.provider, localDate);
  const provider: EntertainmentShowtimeProviderRef[] = [];
  const raw: ThemeParksShowtime[] = [];
  let anyAbsent = false;
  let anyDropped = false;
  let anyProviderOperating = false;
  const scans: DayActivityScan[] = [];
  for (const ref of refs) {
    const e = byId.get(ref.entityId.toLowerCase());
    if (!e) anyAbsent = true;
    if (e && e.droppedShowtimes > 0) anyDropped = true;
    if (e?.status?.toUpperCase() === "OPERATING") anyProviderOperating = true;
    const showtimes = e?.showtimes ?? [];
    if (e) scans.push(scanDayActivity(resort, localDate, showtimes));
    provider.push({
      entityId: ref.entityId,
      present: !!e,
      status: e?.status ?? null,
      lastUpdated: e?.lastUpdated ?? null,
      rawShowtimeCount: showtimes.length,
      droppedShowtimeCount: e?.droppedShowtimes ?? 0,
      excludedShowtimeCount: showtimes.filter((s) => s.type !== null && NON_PERFORMANCE_SHOWTIME_TYPES.includes(s.type)).length,
      unrecognizedShowtimeCount: showtimes.filter((s) => s.type === null || !(PERFORMANCE_SHOWTIME_TYPES.includes(s.type) || NON_PERFORMANCE_SHOWTIME_TYPES.includes(s.type))).length,
    });
    raw.push(...showtimes);
  }
  const { performances, unrecognizedTypes } = collectPerformances(resort, localDate, nowMs, raw);
  const incomplete = anyAbsent || anyDropped || !payloadCurrent || unrecognizedTypes.length > 0;
  const status = statusForPerformances(performances, incomplete);
  // Phase 14.4.1/14.4.2 zero-activity evidence. Live basics (all must hold): a
  // current, non-stale payload for today; every mapped ref present with nothing
  // dropped; every ref's records interpretable and none overlapping today
  // (performance OR operating); and no ref reports OPERATING (a provider that
  // says it is operating while publishing no times is ambiguous).
  const liveClean =
    payloadCurrent && !payloadStale && !incomplete && !anyProviderOperating &&
    refs.length > 0 && scans.length === refs.length &&
    scans.every((s) => !s.activeToday && !s.uncertain);
  // Then EVERY ref needs support from one route: the feed extends past today
  // (14.4.1), or ThemeParks history corroborates (14.4.2). History can also
  // veto either route when today's own history row shows activity.
  let inactivityBasis: InactivityBasis | undefined;
  let historyCandidate = false;
  if (liveClean && !refs.some((r) => historyShowsActivityToday(history, r.entityId))) {
    const allForward = scans.every((s) => s.forwardHorizon);
    if (allForward) {
      inactivityBasis = "forward_horizon";
    } else {
      historyCandidate = true;
      const todayParty = getPartyNightState(m.parkId, localDate);
      const published = countEntitiesActiveToday(live, resort, localDate) >= MIN_PUBLISHED_ENTITIES_TODAY;
      const bases = refs.map((r, i) => (scans[i].forwardHorizon ? "forward_horizon" as const : published ? historySupportForRef(history, r.entityId, todayParty) : null));
      if (bases.every((b) => b !== null)) inactivityBasis = bases.includes("history_party") ? "history_party" : bases.includes("history_weekly") ? "history_weekly" : bases.includes("history") ? "history" : "forward_horizon";
    }
  }
  const confirmedNoActivityToday = inactivityBasis !== undefined;
  return { ...base, status, performances, message: SHOWTIME_STATUS_MESSAGES[status], incomplete, unrecognizedTypes, provider, confirmedNoActivityToday, ...(inactivityBasis ? { inactivityBasis } : {}), ...(historyCandidate ? { historyCandidate: true } : {}) };
}

/**
 * Phase 14.5D: showtime entries for LEGACY catalog shows whose provider identity is established in
 * `legacyMapping` (manual `mapped` entries plus persisted discovered identities; see
 * `mergeDiscoveredLegacyIdentities`). Same entry rules as active shows; empty on provider failure.
 */
export function legacyEntriesFor(
  parkId: ParkId,
  result: ThemeParksResult<ThemeParksLive>,
  instant: Date,
  historyResult: ThemeParksResult<ThemeParksHistoryDaily> | null = null,
  legacyMapping?: EntertainmentProviderMapping[],
): EntertainmentShowtimeEntry[] {
  if (!result.ok) return [];
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const localDate = getResortLocalDate(resort, instant);
  const fetchedLocalDate = getResortLocalDate(resort, new Date(result.meta.fetchedAt));
  const history = buildParkHistoryEvidence(parkId, resort, historyResult, instant);
  const out: EntertainmentShowtimeEntry[] = [];
  for (const place of getLegacyEntertainmentPlaces()) {
    if (place.parkId !== parkId || !isLegacyIdentityEstablished(parkId, place.name, legacyMapping)) continue;
    const m = getLegacyProviderMapping(place.name, parkId, legacyMapping);
    if (m) out.push(entryFromMapping(m, result.data, resort, localDate, instant.getTime(), fetchedLocalDate === localDate, result.meta.origin === "stale", history));
  }
  return out;
}

/**
 * Pure: turn a provider live result for a park into normalized showtimes for
 * every active curated Entertainment entry in that park. `instant` is "now".
 */
export function normalizeParkEntertainmentShowtimes(
  parkId: ParkId,
  result: ThemeParksResult<ThemeParksLive>,
  instant: Date = new Date(),
  /** Phase 14.4.2: park-level history result (null = not fetched / failed → forward-horizon proof only). */
  historyResult: ThemeParksResult<ThemeParksHistoryDaily> | null = null,
  /** Phase 14.5D: effective legacy registry (manual + persisted discovered identities); default = the shipped manual registry. */
  legacyMapping?: EntertainmentProviderMapping[],
  /** Phase 14.8D: provisional discovered associations; fill ONLY identities the maintained mapping leaves unmapped (maintained always wins). */
  provisional?: ReadonlyArray<ProvisionalAssociation> | null,
): ParkEntertainmentShowtimes {
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const localDate = getResortLocalDate(resort, instant);
  const nowMs = instant.getTime();
  const live = result.ok ? result.data : null;
  // A cached/stale payload fetched on another resort-local day (e.g. just after
  // midnight) cannot vouch that today's schedule is complete. Same-day cache
  // and stale-if-error are unaffected.
  const fetchedLocalDate = result.ok ? getResortLocalDate(resort, new Date(result.meta.fetchedAt)) : null;
  const payloadCurrent = fetchedLocalDate === localDate;
  const history = buildParkHistoryEvidence(parkId, resort, historyResult, instant);
  const entries: EntertainmentShowtimeEntry[] = [];
  const effective = provisional && provisional.length > 0 ? new Map(effectiveEntertainmentMapping(provisional, undefined, legacyMapping).map((x) => [entertainmentMappingKey(x.parkId, x.dwpName), x])) : null;
  for (const place of ENTERTAINMENT_PLACES) {
    if (place.parkId !== parkId) continue;
    const m = effective ? effective.get(entertainmentMappingKey(parkId, place.name)) : getEntertainmentProviderMapping(place.name, parkId);
    if (!m) {
      // Mapping completeness is enforced elsewhere; absent disposition is not provider-checked either.
      entries.push({ dwpName: place.name, parkId, status: "unmapped", performances: [], message: SHOWTIME_STATUS_MESSAGES.unmapped, incomplete: false, unrecognizedTypes: [], provider: [], unmappedReason: "No provider disposition" });
      continue;
    }
    entries.push(entryFromMapping(m, live, resort, localDate, nowMs, payloadCurrent, result.ok && result.meta.origin === "stale", history));
  }
  const legacyEntries = live ? legacyEntriesFor(parkId, result, instant, historyResult, legacyMapping) : [];
  return {
    parkId,
    resort,
    localDate,
    asOf: instant.toISOString(),
    fetchedLocalDate,
    stale: result.ok && result.meta.origin === "stale",
    meta: result.ok
      ? { origin: result.meta.origin, fetchedAt: result.meta.fetchedAt, ...(result.meta.staleReason ? { staleReason: result.meta.staleReason } : {}) }
      : null,
    error: result.ok ? null : result.error,
    entries,
    ...(legacyEntries.length > 0 ? { legacyEntries } : {}),
    ...(live ? { providerCoverage: { publishedEntities: countEntitiesActiveToday(live, resort, localDate), droppedEntities: live.droppedEntries, droppedShowtimes: live.droppedShowtimes } } : {}),
  };
}

// ============================================
// DEGRADATION HELPERS (pure, client-safe)
// ============================================

function unavailablePark(parkId: ParkId, instant: Date, message: string): ParkEntertainmentShowtimes {
  return normalizeParkEntertainmentShowtimes(parkId, { ok: false, error: { kind: "network", message } }, instant);
}

/**
 * Browser-side: turn a fetched /api/entertainment/showtimes body into display
 * state. `body` is the parsed JSON, or null when the request failed / was
 * non-2xx / was unparseable. Failure (or a body for a different park, or one
 * that isn't the contract shape) degrades to the normalized "unavailable"
 * state — previously shown showtimes are never retained.
 */
export function resolveShowtimesResponse(
  parkId: ParkId,
  body: unknown,
  instant: Date = new Date(),
): ParkEntertainmentShowtimes {
  const d = body as Partial<ParkEntertainmentShowtimes> | null;
  if (!d || typeof d !== "object" || d.parkId !== parkId || !Array.isArray(d.entries) || typeof d.localDate !== "string") {
    return unavailablePark(parkId, instant, "Showtimes request failed");
  }
  return d as ParkEntertainmentShowtimes;
}

/**
 * Display-time guard: data computed for a previous resort-local day (the page
 * stayed open across midnight and refreshes have not succeeded) is never shown
 * as today's showtimes — it degrades to "unavailable".
 */
export function showtimesForDisplay(
  data: ParkEntertainmentShowtimes | null,
  instant: Date = new Date(),
): ParkEntertainmentShowtimes | null {
  if (!data) return null;
  if (data.localDate === getResortLocalDate(data.resort, instant)) return data;
  return unavailablePark(data.parkId, instant, "Showtimes are for a previous day");
}

/**
 * Display-time view of one entry at `instant`: re-evaluates `passed` from the
 * performance start/end so a card does not keep showing a time that passed
 * since the response was computed, and returns only the performances still to
 * show. Status uses the same completeness rule as the normalizer (incomplete
 * data never becomes all_passed). Entries without performances (none_posted,
 * unavailable-by-failure, unmapped) are returned unchanged.
 */
export function entryDisplayAt(
  entry: EntertainmentShowtimeEntry,
  instant: Date = new Date(),
): {
  status: EntertainmentShowtimeStatus;
  message: string | null;
  remaining: EntertainmentPerformance[];
  /** Upcoming times shown from an incomplete schedule: the list may not be exhaustive. */
  partial: boolean;
} {
  if (entry.performances.length === 0) return { status: entry.status, message: entry.message, remaining: [], partial: false };
  const nowMs = instant.getTime();
  const evaluated = entry.performances.map((p) => ({
    p,
    passed: isPerformancePassed(toMs(p.startTime), p.endTime ? toMs(p.endTime) : NaN, nowMs),
  }));
  const status = statusForPerformances(evaluated, entry.incomplete);
  return {
    status,
    message: SHOWTIME_STATUS_MESSAGES[status],
    remaining: evaluated.filter((e) => !e.passed).map((e) => e.p),
    partial: status === "upcoming" && entry.incomplete,
  };
}

// ============================================
// DEV CASES
// ============================================

/**
 * Run manually from Node (e.g. via tsx), like the other DEV_* helpers:
 *   import { runDevEntertainmentShowtimeCases } from "./entertainmentShowtimes";
 *   console.log(await runDevEntertainmentShowtimeCases()); // [] = all pass
 */
export async function runDevEntertainmentShowtimeCases(): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };

  const FANTASMIC_HS = "42328c39-76ab-4f03-b862-4206c8d9f7bb";
  const HAPPILY = "22b78ed9-a692-47cb-b6a4-6d1224ff67e3";
  const STARLIGHT = "d69261dc-62b8-434c-83bd-93649b43c408";
  const BLUEY_SHOW = "95a9cde3-ff1f-40a3-8276-2477ded688f8";
  const BLUEY_ATTR = "888525b0-5a6f-4b8e-9f07-b6a32812b04d";
  const HALLOWEEN_FW = "0bd8e001-83f8-4c9e-9e14-df5a2d6400c3";
  const HALLOWEEN_PR = "7bedcc70-2443-4b54-9815-b41d3a3a59f2";

  const st = (startTime: string, type: string | null = "Performance Time", endTime: string | null = null): ThemeParksShowtime => ({ type, startTime, endTime });
  const entry = (entityId: string, showtimes: ThemeParksShowtime[], status = "OPERATING", droppedShowtimes = 0) =>
    ({ entityId, name: "x", entityType: "SHOW", parkId: null, externalId: null, status, lastUpdated: "2020-01-01T00:00:00Z", showtimes, droppedShowtimes });
  const live = (entries: ReturnType<typeof entry>[], fetchedAt?: number): ThemeParksResult<ThemeParksLive> => ({
    ok: true,
    data: { entityId: "p", name: "p", timeZone: null, entries, droppedEntries: 0, droppedShowtimes: 0 },
    meta: { origin: "network", fetchedAt: fetchedAt ?? NOW.getTime(), etag: null },
  });
  const find = (r: ParkEntertainmentShowtimes, name: string) => r.entries.find((e) => e.dwpName === name)!;

  // WDW (EDT, -04:00) 2026-10-01; now = 3:00 PM EDT
  const NOW = new Date("2026-10-01T19:00:00Z");

  // Upcoming + ordering + passed split + local time formatting
  {
    const r = normalizeParkEntertainmentShowtimes("hs", live([entry(FANTASMIC_HS, [
      st("2026-10-01T21:00:00-04:00"), st("2026-10-01T10:00:00-04:00"), st("2026-10-01T19:30:00-04:00"),
    ])]), NOW);
    const e = find(r, "Fantasmic!");
    check("upcoming: status", e.status === "upcoming" && e.message === null);
    check("ordering: chronological", e.performances.map((p) => p.localTime).join() === "10:00 AM,7:30 PM,9:00 PM");
    check("passed flag split at now", e.performances.map((p) => p.passed).join() === "true,false,false");
    check("resort-local date retained", r.localDate === "2026-10-01" && r.resort === "WDW" && !r.stale);
  }
  // Dedup (exact repeat; same instant expressed with different offset), keeps an end time
  {
    const e = find(normalizeParkEntertainmentShowtimes("hs", live([entry(FANTASMIC_HS, [
      st("2026-10-01T21:00:00-04:00"), st("2026-10-01T21:00:00-04:00", "Performance Time", "2026-10-01T21:25:00-04:00"), st("2026-10-02T01:00:00Z"),
    ])]), NOW), "Fantasmic!");
    check("dedup: same instant collapses to one", e.performances.length === 1 && e.performances[0].endTime === "2026-10-01T21:25:00-04:00");
  }
  // Date filtering / boundaries (resort-local)
  {
    const e = find(normalizeParkEntertainmentShowtimes("hs", live([entry(FANTASMIC_HS, [
      st("2026-09-30T23:59:00-04:00"),  // yesterday, last minute
      st("2026-10-01T00:00:00-04:00"),  // today, first minute
      st("2026-10-01T23:59:00-04:00"),  // today, last minute
      st("2026-10-02T00:00:00-04:00"),  // tomorrow, first minute
      st("2026-10-02T03:30:00Z"),       // 11:30 PM EDT Oct 1 (UTC says Oct 2) → today
      st("2026-10-01T03:30:00Z"),       // 11:30 PM EDT Sep 30 (UTC says Oct 1) → not today
    ])]), NOW), "Fantasmic!");
    check("date filter: resort-local boundaries", e.performances.map((p) => p.localTime).join() === "12:00 AM,11:30 PM,11:59 PM");
  }
  // DLR uses its own zone: 2026-10-02T03:00Z is 8 PM PDT Oct 1; now = Oct 1 1 PM PDT
  {
    const dlrNow = new Date("2026-10-01T20:00:00Z");
    const e = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry("8c36ff0b-3a32-4d7b-9388-0516c19277db", [
      st("2026-10-02T03:00:00Z"), st("2026-10-02T08:00:00Z"),
    ])]), dlrNow), "Fantasmic!");
    check("date filter: DLR zone (PDT)", e.performances.length === 1 && e.performances[0].localTime === "8:00 PM");
  }
  // All passed
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T09:00:00-04:00"), st("2026-10-01T10:00:00-04:00")])]), NOW), "Happily Ever After");
    check("all passed: status/message", e.status === "all_passed" && e.message === "No more showtimes today" && e.performances.length === 2 && e.performances.every((p) => p.passed));
  }
  // End time keeps an in-progress performance upcoming
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T14:45:00-04:00", "Performance Time", "2026-10-01T15:15:00-04:00")])]), NOW), "Happily Ever After");
    check("in progress (end after now) is not passed", e.status === "upcoming");
  }
  // Only tomorrow's/yesterday's known → none posted (not "all passed")
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-02T21:00:00-04:00"), st("2026-09-30T21:00:00-04:00")])]), NOW), "Happily Ever After");
    check("none today (other days only) → none_posted", e.status === "none_posted" && e.message === "No showtimes posted" && e.performances.length === 0);
  }
  // Empty showtimes / entity absent from a successful payload → none posted
  {
    const r = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])]), NOW);
    check("valid-empty showtimes → none_posted", find(r, "Happily Ever After").status === "none_posted" && find(r, "Happily Ever After").provider[0].present);
    const missing = find(r, "Disney Starlight: Dream the Night Away");
    check("mapped entity absent from ok payload → unavailable, never none_posted",
      missing.status === "unavailable" && missing.message === "Showtimes unavailable" && missing.incomplete && !missing.provider[0].present);
    check("complete valid-empty entry is not incomplete", !find(r, "Happily Ever After").incomplete);
  }
  // Known non-performance type ("Operating") is excluded without being uncertain
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T09:00:00-04:00", "Operating", "2026-10-01T17:00:00-04:00")])]), NOW), "Happily Ever After");
    check("Operating only → none_posted (known type, complete), not a performance",
      e.status === "none_posted" && !e.incomplete && e.provider[0].excludedShowtimeCount === 1 && e.provider[0].unrecognizedShowtimeCount === 0 && e.performances.length === 0);
    const t = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00", "Special Ticketed Event")])]), NOW), "Happily Ever After");
    check("ticketed-event performances count", t.status === "upcoming" && t.performances[0].type === "Special Ticketed Event");
  }
  // Unrecognized / untyped showtime types are uncertainty, never a confident none_posted or a fabricated performance
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00", "Mystery Type")])]), NOW), "Happily Ever After");
    check("unknown type today only → unavailable, no fabricated performance",
      e.status === "unavailable" && e.incomplete && e.performances.length === 0 && e.unrecognizedTypes.join() === "Mystery Type" && e.provider[0].unrecognizedShowtimeCount === 1);
    const n = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00", null)])]), NOW), "Happily Ever After");
    check("untyped showtime today → unavailable", n.status === "unavailable" && n.unrecognizedTypes.join() === UNTYPED_SHOWTIME_LABEL);
    const o = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-02T21:00:00-04:00", "Mystery Type")])]), NOW), "Happily Ever After");
    check("unknown type on another day does not affect today", o.status === "none_posted" && !o.incomplete && o.provider[0].unrecognizedShowtimeCount === 1);
    const m = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00"), st("2026-10-01T22:00:00-04:00", "Mystery Type")])]), NOW), "Happily Ever After");
    check("known performance + unknown type → performances kept, flagged incomplete",
      m.status === "upcoming" && m.performances.length === 1 && m.incomplete && m.unrecognizedTypes.length === 1);
  }
  // Cross-date provider payloads (cached just after resort-local midnight) cannot vouch for today
  {
    const ms = (iso: string) => new Date(iso).getTime();
    // WDW: now 12:30 AM EDT Oct 2 (04:30Z); payload fetched 11:30 PM EDT Oct 1 (03:30Z) vs 12:10 AM EDT Oct 2 (04:10Z)
    const wNow = new Date("2026-10-02T04:30:00Z");
    const prior = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])], ms("2026-10-02T03:30:00Z")), wNow);
    check("WDW prior-day payload: fetchedLocalDate reported, empty → unavailable (not none_posted)",
      prior.localDate === "2026-10-02" && prior.fetchedLocalDate === "2026-10-01" && find(prior, "Happily Ever After").status === "unavailable" && find(prior, "Happily Ever After").incomplete);
    const sameDay = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])], ms("2026-10-02T04:10:00Z")), wNow);
    check("WDW same-day payload (after local midnight) → none_posted", sameDay.fetchedLocalDate === "2026-10-02" && find(sameDay, "Happily Ever After").status === "none_posted");
    const priorPast = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-02T00:05:00-04:00")])], ms("2026-10-02T03:30:00Z")), new Date("2026-10-02T05:00:00Z")), "Happily Ever After");
    check("WDW prior-day payload, all passed → unavailable, not all_passed", priorPast.status === "unavailable" && priorPast.incomplete);
    const priorUp = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-02T09:00:00-04:00")])], ms("2026-10-02T03:30:00Z")), wNow), "Happily Ever After");
    check("WDW prior-day payload with a known upcoming performance → upcoming + incomplete", priorUp.status === "upcoming" && priorUp.incomplete);
    // UTC date equals the resort date here, but local dates differ: 11:30 PM EDT Oct 1 is Oct 2 in UTC — local date must decide
    const utcTrap = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])], ms("2026-10-02T03:30:00Z")), new Date("2026-10-02T03:45:00Z"));
    check("WDW uses resort-local (not UTC) date for fetchedAt: same local day → none_posted", utcTrap.localDate === "2026-10-01" && utcTrap.fetchedLocalDate === "2026-10-01" && find(utcTrap, "Happily Ever After").status === "none_posted");
    // DLR: now 12:30 AM PDT Oct 2 (07:30Z); fetched 11:30 PM PDT Oct 1 (06:30Z) vs 12:10 AM PDT Oct 2 (07:10Z)
    const dNow = new Date("2026-10-02T07:30:00Z");
    const dPrior = normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_FW, []), entry(HALLOWEEN_PR, [])], ms("2026-10-02T06:30:00Z")), dNow);
    check("DLR prior-day payload → unavailable", dPrior.fetchedLocalDate === "2026-10-01" && find(dPrior, "Halloween Screams").status === "unavailable");
    const dSame = normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_FW, []), entry(HALLOWEEN_PR, [])], ms("2026-10-02T07:10:00Z")), dNow);
    check("DLR same-day payload → none_posted", find(dSame, "Halloween Screams").status === "none_posted");
    // 02:30Z Oct 2 is 7:30 PM PDT Oct 1 (still same local day as the payload's 6:00 PM PDT fetch)
    const dEve = normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_FW, []), entry(HALLOWEEN_PR, [])], ms("2026-10-02T01:00:00Z")), new Date("2026-10-02T02:30:00Z"));
    check("DLR evening: UTC date rolled but resort-local date matches → none_posted", dEve.localDate === "2026-10-01" && find(dEve, "Halloween Screams").status === "none_posted");
    // Stale-if-error from the same local day keeps working; from a prior day it is incomplete
    const mkStale = (fetchedAt: number): ThemeParksResult<ThemeParksLive> => ({
      ...live([entry(HAPPILY, [])], fetchedAt) as Extract<ThemeParksResult<ThemeParksLive>, { ok: true }>,
      meta: { origin: "stale", fetchedAt, etag: null, staleReason: { kind: "http", message: "503", httpStatus: 503 } },
    });
    const sSame = normalizeParkEntertainmentShowtimes("mk", mkStale(ms("2026-10-02T04:10:00Z")), wNow);
    check("same-day stale-if-error: still flagged stale, none_posted", sSame.stale && find(sSame, "Happily Ever After").status === "none_posted");
    const sPrior = normalizeParkEntertainmentShowtimes("mk", mkStale(ms("2026-10-02T03:30:00Z")), wNow);
    check("prior-day stale-if-error: flagged stale and unavailable", sPrior.stale && find(sPrior, "Happily Ever After").status === "unavailable");
    check("failure has no fetchedLocalDate", normalizeParkEntertainmentShowtimes("mk", { ok: false, error: { kind: "timeout", message: "t" } }, wNow).fetchedLocalDate === null);
  }
  // all_passed is a completeness claim: only complete schedules may make it
  {
    const past = [st("2026-10-01T09:00:00-04:00"), st("2026-10-01T10:00:00-04:00")];
    const c = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, past)]), NOW), "Happily Ever After");
    check("complete all-passed → all_passed", c.status === "all_passed" && !c.incomplete && c.message === "No more showtimes today");
    const absent = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_PR, [st("2026-10-01T09:00:00-07:00")])]), new Date("2026-10-01T22:00:00Z")), "Halloween Screams");
    check("incomplete (absent ref) all-passed → unavailable, known performances retained",
      absent.status === "unavailable" && absent.incomplete && absent.message === "Showtimes unavailable" && absent.performances.length === 1 && absent.performances[0].passed);
    const dropped = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, past, "OPERATING", 1)]), NOW), "Happily Ever After");
    check("incomplete (dropped record) all-passed → unavailable", dropped.status === "unavailable" && dropped.incomplete);
    const unk = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [...past, st("2026-10-01T22:00:00-04:00", "Mystery Type")])]), NOW), "Happily Ever After");
    check("incomplete (unrecognized type) all-passed → unavailable", unk.status === "unavailable" && unk.incomplete);
    const up = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [...past, st("2026-10-01T21:00:00-04:00")], "OPERATING", 1)]), NOW), "Happily Ever After");
    check("incomplete with a known upcoming performance → upcoming + incomplete",
      up.status === "upcoming" && up.incomplete && up.performances.length === 3 && up.performances.filter((p) => !p.passed).length === 1);
  }
  // Passed/end-time semantics and display-time re-evaluation (no grace period)
  {
    // now = 3:00 PM EDT
    const pf = (start: string, end: string | null) => find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st(start, "Performance Time", end)])]), NOW), "Happily Ever After").performances[0];
    check("passed: no end → start cutoff (past)", pf("2026-10-01T14:59:00-04:00", null).passed);
    check("passed: no end → start at now is not passed (no grace, no early drop)", !pf("2026-10-01T15:00:00-04:00", null).passed);
    check("passed: end == start (non-meaningful) → start cutoff", pf("2026-10-01T14:00:00-04:00", "2026-10-01T14:00:00-04:00").passed && !pf("2026-10-01T16:00:00-04:00", "2026-10-01T16:00:00-04:00").passed);
    check("passed: meaningful end keeps it current until it ends", !pf("2026-10-01T14:30:00-04:00", "2026-10-01T15:30:00-04:00").passed && pf("2026-10-01T14:00:00-04:00", "2026-10-01T14:59:00-04:00").passed);
    const e0 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [
      st("2026-10-01T10:00:00-04:00"), st("2026-10-01T14:30:00-04:00", "Performance Time", "2026-10-01T15:30:00-04:00"), st("2026-10-01T20:00:00-04:00"),
    ])]), NOW), "Happily Ever After");
    check("passed: normalized data keeps ALL of today's performances", e0.performances.length === 3 && e0.performances.map((p) => p.passed).join() === "true,false,false");
    const at = (iso: string) => entryDisplayAt(e0, new Date(iso));
    check("display: only not-passed performances remain", at("2026-10-01T19:00:00Z").remaining.map((p) => p.localTime).join() === "2:30 PM,8:00 PM");
    check("display: re-evaluated later → in-progress dropped once its end passes", at("2026-10-01T19:31:00Z").remaining.map((p) => p.localTime).join() === "8:00 PM");
    const done = at("2026-10-02T00:30:00Z");
    check("display: all passed on complete data → all_passed message", done.status === "all_passed" && done.message === "No more showtimes today" && done.remaining.length === 0);
    const inc = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T10:00:00-04:00")], "OPERATING", 1)]), NOW), "Happily Ever After");
    check("display: all passed on incomplete data → unavailable, never all_passed", entryDisplayAt(inc).status === "unavailable");
    const none = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])]), NOW), "Happily Ever After");
    check("display: entries without performances unchanged", entryDisplayAt(none).status === "none_posted" && entryDisplayAt(none).remaining.length === 0);
  }
  // Partial indication: known upcoming times from incomplete schedules are flagged, complete ones are not
  {
    const complete = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")])]), NOW), "Happily Ever After");
    check("partial: complete upcoming schedule is not partial", entryDisplayAt(complete, NOW).status === "upcoming" && !entryDisplayAt(complete, NOW).partial);
    for (const [label, ent] of [
      ["dropped record", entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")], "OPERATING", 1)],
      ["unrecognized type", entry(HAPPILY, [st("2026-10-01T21:00:00-04:00"), st("2026-10-01T22:00:00-04:00", "Mystery Type")])],
    ] as const) {
      const e = find(normalizeParkEntertainmentShowtimes("mk", live([ent]), NOW), "Happily Ever After");
      const d = entryDisplayAt(e, NOW);
      check(`partial: incomplete upcoming (${label}) keeps known times and is flagged`, d.status === "upcoming" && d.partial && d.remaining.length === 1);
    }
    const absent = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_PR, [st("2026-10-01T21:30:00-07:00")])]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("partial: absent ref + known upcoming → partial", entryDisplayAt(absent, new Date("2026-10-01T16:00:00Z")).partial);
    const allPast = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T10:00:00-04:00")], "OPERATING", 1)]), NOW), "Happily Ever After");
    const dp = entryDisplayAt(allPast, NOW);
    check("partial: incomplete + all passed stays unavailable (not partial)", dp.status === "unavailable" && !dp.partial && dp.message === "Showtimes unavailable");
    check("partial: becomes unavailable once the last known time passes", entryDisplayAt(find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")], "OPERATING", 1)]), NOW), "Happily Ever After"), new Date("2026-10-02T02:00:00Z")).status === "unavailable");
  }
  // Dropped (malformed) showtime records from provider validation are uncertainty, never "none posted"
  {
    const d0 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [], "OPERATING", 0)]), NOW), "Happily Ever After");
    check("dropped: valid-empty entity (0 drops) → still none_posted", d0.status === "none_posted" && !d0.incomplete && d0.provider[0].droppedShowtimeCount === 0);
    const d1 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [], "OPERATING", 2)]), NOW), "Happily Ever After");
    check("dropped: malformed records, no valid performance → unavailable, not none_posted",
      d1.status === "unavailable" && d1.incomplete && d1.performances.length === 0 && d1.provider[0].droppedShowtimeCount === 2);
    const d2 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")], "OPERATING", 1)]), NOW), "Happily Ever After");
    check("dropped: valid performance retained + incomplete", d2.status === "upcoming" && d2.performances.length === 1 && d2.incomplete);
    const d3 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [], "OPERATING", 0), entry(STARLIGHT, [], "OPERATING", 3)]), NOW), "Happily Ever After");
    check("dropped: another entity's drops do not contaminate this entry", d3.status === "none_posted" && !d3.incomplete);
    const d4 = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [], "OPERATING", 0), entry(STARLIGHT, [], "OPERATING", 3)]), NOW), "Disney Starlight: Dream the Night Away");
    check("dropped: the affected entity itself is unavailable", d4.status === "unavailable" && d4.incomplete);
    const d5 = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_FW, [], "OPERATING", 0), entry(HALLOWEEN_PR, [], "OPERATING", 1)]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("dropped: any dropped ref on a multi-ref entry blocks none_posted", d5.status === "unavailable" && d5.incomplete);
  }
  // Duplicate start merges the latest end, and `passed` follows the merged performance
  {
    // 3:00 PM EDT now; same 2:45 PM start, first record has no/early end (would be passed), second runs to 3:15 PM
    for (const order of [0, 1]) {
      const a = st("2026-10-01T14:45:00-04:00", "Performance Time", null);
      const b = st("2026-10-01T14:45:00-04:00", "Performance Time", "2026-10-01T15:15:00-04:00");
      const c = st("2026-10-01T14:45:00-04:00", "Performance Time", "2026-10-01T14:50:00-04:00");
      const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, order ? [b, a, c] : [a, c, b])]), NOW), "Happily Ever After");
      check(`dup start (order ${order}): latest end wins, in-progress not passed`,
        e.performances.length === 1 && e.performances[0].endTime === "2026-10-01T15:15:00-04:00" && !e.performances[0].passed && e.status === "upcoming");
    }
    const f = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T14:00:00-04:00", "Performance Time", "2026-10-01T14:10:00-04:00"), st("2026-10-01T14:00:00-04:00", "Performance Time", "2026-10-01T14:20:00-04:00")])]), NOW), "Happily Ever After");
    check("dup start: merged end still before now → passed", f.status === "all_passed" && f.performances[0].endTime === "2026-10-01T14:20:00-04:00");
  }
  // Multiple provider refs merge + dedupe; one ref absent is fine
  {
    const e = find(normalizeParkEntertainmentShowtimes("disneyland", live([
      entry(BLUEY_SHOW, [st("2026-10-01T16:45:00-07:00"), st("2026-10-01T11:00:00-07:00")]),
      entry(BLUEY_ATTR, [st("2026-10-01T16:45:00-07:00"), st("2026-10-01T15:25:00-07:00")]),
    ]), new Date("2026-10-01T16:00:00Z")), "Bluey's Best Day Ever!");
    check("multi-ref: merged, deduped, sorted", e.performances.map((p) => p.localTime).join() === "11:00 AM,3:25 PM,4:45 PM" && e.provider.length === 2);
    const h = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_PR, [st("2026-10-01T21:30:00-07:00")])]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("multi-ref: one ref absent still resolves from the other (flagged incomplete)", h.status === "upcoming" && h.provider.length === 2 && h.incomplete && !h.provider.find((p) => p.entityId === HALLOWEEN_FW)!.present);
    const none = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_PR, [])]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("multi-ref: present ref empty but other ref absent → unavailable, not none_posted", none.status === "unavailable" && none.incomplete);
    const both = find(normalizeParkEntertainmentShowtimes("disneyland", live([entry(HALLOWEEN_FW, []), entry(HALLOWEEN_PR, [])]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("multi-ref: all refs present and empty → none_posted", both.status === "none_posted" && !both.incomplete);
    const allGone = find(normalizeParkEntertainmentShowtimes("disneyland", live([]), new Date("2026-10-01T16:00:00Z")), "Halloween Screams");
    check("multi-ref: no refs present → unavailable", allGone.status === "unavailable" && allGone.provider.every((p) => !p.present));
  }
  // Failure → unavailable for mapped; unmapped stays unmapped
  {
    const err: ThemeParksResult<ThemeParksLive> = { ok: false, error: { kind: "timeout", message: "t" } };
    const r = normalizeParkEntertainmentShowtimes("mk", err, NOW);
    const mappedE = find(r, "Happily Ever After");
    check("failure: mapped → unavailable", mappedE.status === "unavailable" && mappedE.message === "Showtimes unavailable" && mappedE.performances.length === 0);
    check("failure: error surfaced, not stale", r.error?.kind === "timeout" && !r.stale && r.meta === null);
    // Phase 14.4B: MK is fully mapped now; Wondrous Journeys (Disneyland) is the preserved unmapped example.
    const u = find(normalizeParkEntertainmentShowtimes("disneyland", err, NOW), "Wondrous Journeys");
    check("failure: unmapped is not 'unavailable' (truthful 'not tracked', never blank)", u.status === "unmapped" && u.message === "Showtimes not tracked" && !!u.unmappedReason);
  }
  // Unmapped entries on a success payload are not checked as empty
  {
    const r = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [])]), NOW);
    const u = find(normalizeParkEntertainmentShowtimes("disneyland", live([]), NOW), "Wondrous Journeys");
    check("success: unmapped is not none_posted ('not tracked' ≠ 'No showtimes posted')", u.status === "unmapped" && u.provider.length === 0 && u.message !== SHOWTIME_STATUS_MESSAGES.none_posted);
    check("only active curated entries for the park", r.entries.every((e) => e.parkId === "mk") && r.entries.length === ENTERTAINMENT_PLACES.filter((p) => p.parkId === "mk").length);
  }
  // Stale-if-error stays distinguishable and keeps data
  {
    const stale: ThemeParksResult<ThemeParksLive> = {
      ...live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")])]) as Extract<ThemeParksResult<ThemeParksLive>, { ok: true }>,
      meta: { origin: "stale", fetchedAt: NOW.getTime(), etag: null, staleReason: { kind: "http", message: "503", httpStatus: 503 } },
    };
    const r = normalizeParkEntertainmentShowtimes("mk", stale, NOW);
    check("stale: flagged with reason, data kept", r.stale && r.meta?.origin === "stale" && r.meta.staleReason?.kind === "http" && find(r, "Happily Ever After").status === "upcoming");
    check("current data is not stale", !normalizeParkEntertainmentShowtimes("mk", live([]), NOW).stale);
  }
  // Provider lastUpdated is retained, never used as a trust test (ancient lastUpdated still upcoming)
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")])]), NOW), "Happily Ever After");
    check("lastUpdated retained and not a freshness gate", e.status === "upcoming" && e.provider[0].lastUpdated === "2020-01-01T00:00:00Z");
  }
  // Provider status (e.g. CLOSED) does not suppress known showtimes or fabricate any
  {
    const e = find(normalizeParkEntertainmentShowtimes("mk", live([entry(STARLIGHT, [], "CLOSED")]), NOW), "Disney Starlight: Dream the Night Away");
    check("closed with no showtimes → none_posted, status retained as metadata", e.status === "none_posted" && e.provider[0].status === "CLOSED");
  }
  // Browser request failure / rollover degrade through the shared contract (page behavior)
  {
    const good = normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T21:00:00-04:00")])]), NOW);
    check("page: baseline success shows upcoming", find(good, "Happily Ever After").status === "upcoming");
    const failed = resolveShowtimesResponse("mk", null, NOW);
    check("page: failed/non-2xx request → unavailable for mapped (no retained showtimes)",
      find(failed, "Happily Ever After").status === "unavailable" && find(failed, "Happily Ever After").performances.length === 0 &&
      find(resolveShowtimesResponse("disneyland", null, NOW), "Wondrous Journeys").status === "unmapped" && failed.error !== null && !failed.stale);
    check("page: success response passes through", resolveShowtimesResponse("mk", good, NOW) === good);
    check("page: body for another park → unavailable", find(resolveShowtimesResponse("epcot", good, NOW), "Luminous The Symphony of Us").status === "unavailable");
    check("page: malformed body → unavailable", resolveShowtimesResponse("mk", { parkId: "mk" }, NOW).error !== null && resolveShowtimesResponse("mk", "x", NOW).error !== null);
    check("page: same-day display keeps data", showtimesForDisplay(good, new Date("2026-10-01T23:00:00Z")) === good);
    const rolled = showtimesForDisplay(good, new Date("2026-10-02T04:30:00Z")); // 12:30 AM EDT Oct 2
    check("page: resort-local date rollover → unavailable, not yesterday's showtimes",
      !!rolled && rolled !== good && find(rolled, "Happily Ever After").status === "unavailable" && rolled.localDate === "2026-10-02");
    // Clock-driven re-evaluation boundaries (the page ticks these every 15 s and on tab visibility)
    check("display clock: 11:59:59 PM EDT still shows today's data", showtimesForDisplay(good, new Date("2026-10-02T03:59:59Z")) === good);
    check("display clock: exactly resort-local midnight stops showing prior-day data", showtimesForDisplay(good, new Date("2026-10-02T04:00:00Z")) !== good);
    const dlrGood = normalizeParkEntertainmentShowtimes("disneyland", live([entry("8c36ff0b-3a32-4d7b-9388-0516c19277db", [st("2026-10-01T20:00:00-07:00")])], new Date("2026-10-01T20:00:00Z").getTime()), new Date("2026-10-01T20:00:00Z"));
    check("display clock: DLR keeps the day until PDT midnight (UTC midnight is irrelevant)",
      showtimesForDisplay(dlrGood, new Date("2026-10-02T06:59:59Z")) === dlrGood && showtimesForDisplay(dlrGood, new Date("2026-10-02T07:00:00Z")) !== dlrGood);
    const ended = find(normalizeParkEntertainmentShowtimes("mk", live([entry(HAPPILY, [st("2026-10-01T14:30:00-04:00", "Performance Time", "2026-10-01T15:30:00-04:00")])]), NOW), "Happily Ever After");
    check("display clock: performance disappears the instant after its end, not before",
      entryDisplayAt(ended, new Date("2026-10-01T19:30:00Z")).remaining.length === 1 && entryDisplayAt(ended, new Date("2026-10-01T19:30:00.001Z")).remaining.length === 0);
    check("page: no data → null (loading)", showtimesForDisplay(null, NOW) === null);
  }
  return failures;
}

// ============================================
// DEV CASES — Phase 14.4.1 performance-day evidence
// ============================================

/**
 * `confirmedNoActivityToday` is the ONLY signal that may hide an entry for not
 * performing today. Run manually from Node: `runDevPerformanceDayEvidenceCases()` → [] = all pass.
 */
export function runDevPerformanceDayEvidenceCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };

  const HAPPILY = "22b78ed9-a692-47cb-b6a4-6d1224ff67e3";
  const FANTASMIC_DLR = "8c36ff0b-3a32-4d7b-9388-0516c19277db";
  const BLUEY_SHOW = "95a9cde3-ff1f-40a3-8276-2477ded688f8";
  const BLUEY_ATTR = "888525b0-5a6f-4b8e-9f07-b6a32812b04d";
  const NOW = new Date("2026-10-01T19:00:00Z"); // 3:00 PM EDT Oct 1; 12:00 PM PDT

  const st = (startTime: string, type: string | null = "Performance Time", endTime: string | null = null): ThemeParksShowtime => ({ type, startTime, endTime });
  const op = (a: string, b: string | null) => st(a, "Operating", b);
  const entry = (entityId: string, showtimes: ThemeParksShowtime[], status = "CLOSED", droppedShowtimes = 0) =>
    ({ entityId, name: "x", entityType: "SHOW", parkId: null, externalId: null, status, lastUpdated: null, showtimes, droppedShowtimes });
  const live = (entries: ReturnType<typeof entry>[], over: { fetchedAt?: number; origin?: "network" | "stale" } = {}): ThemeParksResult<ThemeParksLive> => ({
    ok: true,
    data: { entityId: "p", name: "p", timeZone: null, entries, droppedEntries: 0, droppedShowtimes: 0 },
    meta: { origin: over.origin ?? "network", fetchedAt: over.fetchedAt ?? NOW.getTime(), etag: null, ...(over.origin === "stale" ? { staleReason: { kind: "http" as const, message: "503", httpStatus: 503 } } : {}) },
  });
  const mk = (entries: ReturnType<typeof entry>[], over = {}, at = NOW) =>
    normalizeParkEntertainmentShowtimes("mk", live(entries, over), at).entries.find((e) => e.dwpName === "Happily Ever After")!;
  const TOMORROW = st("2026-10-02T21:00:00-04:00"); // forward-horizon record (feed extends past today)
  const zero = (e: EntertainmentShowtimeEntry) => e.confirmedNoActivityToday === true;

  // Complete zero-performance day vs missing / partial / failed data
  check("zero day: complete current feed extending past today, nothing today → confirmed", zero(mk([entry(HAPPILY, [TOMORROW])])) && mk([entry(HAPPILY, [TOMORROW])]).status === "none_posted");
  check("empty showtimes array alone is NEVER evidence", !zero(mk([entry(HAPPILY, [])])) && mk([entry(HAPPILY, [])]).status === "none_posted");
  check("only past-day records (no forward horizon) are not evidence", !zero(mk([entry(HAPPILY, [st("2026-09-30T21:00:00-04:00")])])));
  check("future Operating record with missing/zero-length/reversed/over-24h end gives no horizon (unusable)", [
    op("2026-10-02T09:00:00-04:00", null), op("2026-10-02T09:00:00-04:00", "2026-10-02T09:00:00-04:00"),
    op("2026-10-02T17:00:00-04:00", "2026-10-02T09:00:00-04:00"), op("2026-10-02T09:00:00-04:00", "2026-10-03T09:00:01-04:00"),
  ].every((o) => !zero(mk([entry(HAPPILY, [o])]))) && zero(mk([entry(HAPPILY, [op("2026-10-02T09:00:00-04:00", "2026-10-02T17:00:00-04:00")])])));
  check("only unrecognized future records give no horizon", !zero(mk([entry(HAPPILY, [st("2026-10-02T21:00:00-04:00", "Mystery Type")])])));
  check("provider failure → not confirmed", !zero(normalizeParkEntertainmentShowtimes("mk", { ok: false, error: { kind: "timeout", message: "t" } }, NOW).entries.find((e) => e.dwpName === "Happily Ever After")!));
  check("mapped ref absent from an ok payload → not confirmed", !zero(mk([entry("00000000-0000-4000-8000-000000000000", [TOMORROW])])));
  check("dropped (malformed) showtime records → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW], "CLOSED", 1)])));
  check("unrecognized/untyped record today → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T20:00:00-04:00", "Mystery Type")])])) && !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T20:00:00-04:00", null)])])));
  check("unrecognized record that began yesterday (could span into today) → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-09-30T23:00:00-04:00", "Mystery Type")])])));
  check("unrecognized record on a later day does not block", zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-03T21:00:00-04:00", "Mystery Type")])])));
  check("unparseable start → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("garbage")])])));
  check("stale-if-error payload (same day) → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW])], { origin: "stale" })) && mk([entry(HAPPILY, [TOMORROW])], { origin: "stale" }).status === "none_posted");
  check("payload fetched on a previous resort-local day → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW])], { fetchedAt: new Date("2026-09-30T19:00:00Z").getTime() })));
  check("provider status OPERATING with no times today → ambiguous, not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW], "OPERATING")])));
  check("unmapped entry → never confirmed", !zero(normalizeParkEntertainmentShowtimes("disneyland", live([]), NOW).entries.find((e) => e.dwpName === "Wondrous Journeys")!));

  // Verified performances / operating hours keep it unconfirmed
  check("verified upcoming performance today → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T21:00:00-04:00")])])));
  check("verified passed performance today → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T10:00:00-04:00")])])));
  check("verified operating hours today (no performances) → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, op("2026-10-01T09:00:00-04:00", "2026-10-01T17:00:00-04:00")])])));
  check("operating record today with unusable end is still activity, never inactivity", !zero(mk([entry(HAPPILY, [TOMORROW, op("2026-10-01T09:00:00-04:00", null)])])));
  check("operating hours on another day only → confirmed zero today", zero(mk([entry(HAPPILY, [op("2026-10-02T09:00:00-04:00", "2026-10-02T17:00:00-04:00")])])));

  // Resort-local midnight and cross-midnight schedules
  check("23:59 local today counts as today", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T23:59:00-04:00")])])));
  check("00:00 local tomorrow is tomorrow (forward horizon), not today", zero(mk([entry(HAPPILY, [st("2026-10-02T00:00:00-04:00")])])));
  check("00:00 local today counts as today", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T00:00:00-04:00")])])));
  check("UTC-date trap: 03:30Z Oct 2 is 11:30 PM EDT Oct 1 → today", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-02T03:30:00Z")])])));
  check("UTC-date trap: 03:30Z Oct 1 is 11:30 PM EDT Sep 30 → not today", zero(mk([entry(HAPPILY, [TOMORROW, st("2026-10-01T03:30:00Z")])])));
  check("cross-midnight operating interval from yesterday running into today → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, op("2026-09-30T22:00:00-04:00", "2026-10-01T02:00:00-04:00")])])));
  check("cross-midnight performance from yesterday running into today → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, st("2026-09-30T23:30:00-04:00", "Performance Time", "2026-10-01T00:30:00-04:00")])])));
  check("yesterday interval ending exactly at local midnight does not reach today", zero(mk([entry(HAPPILY, [TOMORROW, op("2026-09-30T18:00:00-04:00", "2026-10-01T00:00:00-04:00")])])));
  check("yesterday operating record with unusable end can't be ruled out → not confirmed", !zero(mk([entry(HAPPILY, [TOMORROW, op("2026-09-30T18:00:00-04:00", null)])])));
  check("interval starting late today and ending after midnight counts for today", !zero(mk([entry(HAPPILY, [TOMORROW, op("2026-10-01T23:00:00-04:00", "2026-10-02T01:00:00-04:00")])])));
  check("a rollover at 12:30 AM judges the NEW local day (evening show on the new date still counts)", (() => {
    const at = new Date("2026-10-02T04:30:00Z"); // 12:30 AM EDT Oct 2
    return !zero(mk([entry(HAPPILY, [st("2026-10-03T21:00:00-04:00"), st("2026-10-02T21:00:00-04:00")])], { fetchedAt: at.getTime() }, at)) &&
      zero(mk([entry(HAPPILY, [st("2026-10-03T21:00:00-04:00")])], { fetchedAt: at.getTime() }, at));
  })());
  check("DLR uses Pacific midnight: 20:00 PDT today is today, tomorrow's forward record is not", (() => {
    const at = NOW; const f = (s: ThemeParksShowtime[]) => normalizeParkEntertainmentShowtimes("disneyland", live([entry(FANTASMIC_DLR, s)]), at).entries.find((e) => e.dwpName === "Fantasmic!")!;
    return zero(f([st("2026-10-02T20:00:00-07:00")])) && !zero(f([st("2026-10-02T20:00:00-07:00"), st("2026-10-02T03:00:00Z")]));
  })());

  // Multi-ref entries need every ref complete and forward-populated
  {
    const f = (a: ThemeParksShowtime[], b: ThemeParksShowtime[]) =>
      normalizeParkEntertainmentShowtimes("disneyland", live([entry(BLUEY_SHOW, a), entry(BLUEY_ATTR, b)]), NOW).entries.find((e) => e.dwpName === "Bluey's Best Day Ever!")!;
    const later = st("2026-10-02T11:00:00-07:00");
    check("multi-ref: every ref extends past today and none active → confirmed", zero(f([later], [later])));
    check("multi-ref: one ref with no forward record → not confirmed", !zero(f([later], [])));
    check("multi-ref: activity on any ref today → not confirmed", !zero(f([later], [later, st("2026-10-01T15:00:00-07:00")])));
    check("multi-ref: one ref absent → not confirmed", !zero(normalizeParkEntertainmentShowtimes("disneyland", live([entry(BLUEY_SHOW, [later])]), NOW).entries.find((e) => e.dwpName === "Bluey's Best Day Ever!")!));
  }

  // No regressions to existing statuses/messages
  check("status/message of a confirmed-zero entry is unchanged ('No showtimes posted')", mk([entry(HAPPILY, [TOMORROW])]).message === "No showtimes posted" && mk([entry(HAPPILY, [TOMORROW])]).performances.length === 0);
  check("operating-hours label: end exactly at local midnight is '…–12:00 AM' without '(next day)'; later end keeps it", (() => {
    const r = (a: string, b: string) => collectOperatingIntervals("WDW", "2026-10-01", [op(a, b)])[0]?.label;
    return r("2026-10-01T18:00:00-04:00", "2026-10-02T00:00:00-04:00") === "6:00 PM–12:00 AM" && r("2026-10-01T18:00:00-04:00", "2026-10-02T01:00:00-04:00") === "6:00 PM–1:00 AM (next day)";
  })());
  return failures;
}
