/**
 * tomParkIntelligence.ts — Phase 15.1 DWP Park & Entertainment Intelligence for Tom (server-only).
 *
 * Planner-independent, read-only composition of DWP's EXISTING maintained services/resolvers into four
 * server-to-server contracts (routes: /api/tom/{entertainment,seasonal-events,performances,park-hours}):
 *
 *   entertainment    → getParkAllEntertainment + getParkEventMeets + lifecycle visibility, with the SAME visibility
 *                      predicates the All Entertainment / Waits & Shows pages use (nothing re-decided here).
 *   seasonal-events  → seasonalEventData / seasonalEvents registry (+ party-night helper); no provider, no network.
 *   performances     → publishedPerformanceSchedule (official, Disney-owned sources); no provider, no network.
 *   park-hours       → getParkHoursForDate (exact resort-local date; regular + additional windows verbatim).
 *
 * No dataset, alias table or visibility rule lives here. Input validation is structural only (canonical ParkId,
 * ISO calendar date, bounded counts); Tom owns natural-language understanding. Failure semantics match the 12.x Tom
 * contracts: provider failure/timeout is a 200 with `error` set — never fabricated, never an empty "confirmed none".
 *
 * Source precedence (stated in each response `note`): official published schedule > registry/maintained DWP data >
 * ThemeParks.wiki live provider data (supplemental; cannot hide a confirmed official performance day or reveal a
 * confirmed non-performance day). Dates are resort-local; `localDate`/`asOf` accompany every payload.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { PARK_LABELS, PARK_TO_RESORT, isValidParkId } from "./parkMetadata";
import { addDaysToLocalDate, getResortLocalDate } from "./resortTime";
import { resolveEntertainmentDisplayName, resolveSeasonalNameLookup, seasonalLookupMessage, type SeasonalNameLookup } from "./seasonalEntertainmentDisplayNames";
import { isValidIsoCalendarDate } from "./plannerWarnings";
import { resolveCanonicalIdentity } from "./plannerContextSnapshot";
import { normalizeKey } from "./plansMatching";
import { QUEUE_TIMES_ATTRIBUTION_NAME, QUEUE_TIMES_ATTRIBUTION_URL, THEMEPARKS_ATTRIBUTION_NAME, THEMEPARKS_ATTRIBUTION_URL } from "./themeParksProviders";
import { getParkAllEntertainment } from "./entertainmentAllService";
import { allEntertainmentPresentsProviderData, allEntryLocationLabel, allEntryProviderStatus, type AllEntertainmentEntry, type ParkAllEntertainment } from "./entertainmentAll";
import { getParkEventMeets } from "./eventExclusiveMeetsService";
import type { EventMeetEntry, ParkEventMeets } from "./eventExclusiveMeets";
import { getLifecycleVisibilityState, type LifecycleVisibilityState } from "./entertainmentLifecycleStore";
import { mergeDiscoveredLegacyIdentities } from "./themeParksEntertainmentMapping";
import {
  filterLifecycleHiddenEntries,
  getLifecycleHiddenNames,
  legacyIdentityOptions,
  mergeLegacyComebackEntries,
  performingNamesFromAllEntries,
  splitLegacyComebackEntries,
} from "./entertainmentLifecycleVisibility";
import { filterProviderOnlyHiddenEntries } from "./providerOnlyLifecycle";
import {
  applyAllEntertainmentSeasonalVisibility,
  getOffSeasonCuratedEntertainment,
  isAllEntryConfirmedInactiveToday,
  isAllEntryConfirmedOutOfSeason,
  makeOffSeasonEntry,
} from "./seasonalVisibility";
import {
  SEASONAL_ENTERTAINMENT_EVENTS,
  eventStateOnDate,
  getSeasonalEntertainmentRank,
  getSeasonalProviderEntertainmentRank,
  type SeasonalEntertainmentRank,
} from "./seasonalEntertainment";
import { getEntryEventAssociations } from "./allEntertainmentEventFilter";
import { SEASONAL_EVENTS, type SeasonalEventDefinition, type SeasonalEventSeasonRecord } from "./seasonalEventData";
import { getPartyNightEventIds, getPartyNightState, getSeasonalEvent, getSeasonalEventSeasonStatus, listSeasonalEventSeasons } from "./seasonalEvents";
import {
  PUBLISHED_PERFORMANCE_SCHEDULES,
  getNextPublishedPerformance,
  getPublishedFullSchedule,
  getPublishedPerformanceDay,
  hasPublishedSchedule,
  type PublishedFullSeason,
} from "./publishedPerformanceSchedule";
import { ENTERTAINMENT_PLACES } from "./entertainmentSuggestions";
import { getParkHoursForDate } from "./parkHoursService";
import type { ParkDateHours, ParkHoursWindow } from "./parkHours";

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/** Provider-backed lookups share Tom's 6 s lookup budget (provider calls time out at 8 s); entertainment composes several, so it gets more. */
export const TOM_INTELLIGENCE_DEADLINE_MS = 6_000;
export const TOM_ENTERTAINMENT_DEADLINE_MS = 9_000;
export const MAX_PARK_HOURS_DAYS = 7;
export const MAX_PERFORMANCE_DAYS = 14;

export const TOM_ENTERTAINMENT_USED_SIGNAL = "dwp_entertainment";
export const TOM_SEASONAL_EVENTS_USED_SIGNAL = "dwp_seasonal_events";
export const TOM_PERFORMANCES_USED_SIGNAL = "dwp_performances";
export const TOM_PARK_HOURS_USED_SIGNAL = "dwp_park_hours";

const THEMEPARKS_ATTRIBUTION = { name: THEMEPARKS_ATTRIBUTION_NAME, url: THEMEPARKS_ATTRIBUTION_URL };
const QUEUE_TIMES_ATTRIBUTION = { name: QUEUE_TIMES_ATTRIBUTION_NAME, url: QUEUE_TIMES_ATTRIBUTION_URL };

type Failure = { ok: false; status: 400; error: string };
export type TomIntelligenceResult<T> = { ok: true; data: T } | Failure;

const fail = (error: string): Failure => ({ ok: false, status: 400, error });
const PARK_ERROR = "Missing or invalid park (expected one of: mk, epcot, hs, ak, disneyland, dca)";

function parsePark(v: unknown): ParkId | null {
  return typeof v === "string" && isValidParkId(v) ? v : null;
}
/** Optional bounded free-text name (structured lookup key, never parsed as a question). */
function parseName(v: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== "string" || v.trim().length === 0 || v.length > 120) return { ok: false };
  return { ok: true, value: v.trim() };
}
function parseDate(v: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  return typeof v === "string" && isValidIsoCalendarDate(v) ? { ok: true, value: v } : { ok: false };
}
function parseCount(v: unknown, max: number): { ok: true; value: number } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: 1 };
  if (typeof v !== "string" || !/^\d{1,2}$/.test(v)) return { ok: false };
  const n = Number(v);
  return n >= 1 && n <= max ? { ok: true, value: n } : { ok: false };
}
function parseFlag(v: unknown): boolean {
  return v === "1" || v === "true";
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  try { return await Promise.race([work.catch(() => null), deadline]); } finally { if (timer) clearTimeout(timer); }
}

const resortOf = (park: ParkId): ResortId => PARK_TO_RESORT[park] as ResortId;

/** Canonical identity key of a curated show name for this resort (same resolver planner items use). */
const entertainmentKey = (name: string, resort: ResortId): string => resolveCanonicalIdentity(name, "entertainment", resort, "");

// ---------------------------------------------------------------------------
// 1. Entertainment
// ---------------------------------------------------------------------------

export type TomEntertainmentSource = "curated" | "provider_only" | "legacy_comeback";
export type TomHiddenReason =
  | "lifecycle_hidden"
  | "provider_only_lifecycle_hidden"
  | "out_of_season"
  | "official_no_performance"
  | "confirmed_inactive_today";

export interface TomEntertainmentOfficial {
  state: "performance" | "no_performance" | "unknown";
  times: string[];
  performers: string[];
  performerLabel: string | null;
  note?: string;
  sourceUrl?: string;
  next: { date: string; times: string[]; performers: string[] } | null;
}

export interface TomEntertainmentEntry {
  id: string;
  /** Canonical identity name (stable; use for lookups). */
  name: string;
  /** What DWP's pages show today: the seasonal display name inside a confirmed run (Phase 15.5A), otherwise `name`. */
  displayName: string;
  source: TomEntertainmentSource;
  /** Where in the park (catalog land / explicit provider location table); null = unknown, never guessed. */
  land: string | null;
  venue: string | null;
  location: string | null;
  /** Provider showtime status for today (none_posted / upcoming / all_passed / unavailable …) — see `incomplete`. */
  status: string;
  message: string | null;
  /** True when completeness is uncertain: performances may be partial; never state a complete schedule. */
  incomplete: boolean;
  performances: Array<{ startTime: string; endTime: string | null; localTime: string; type: string | null; passed: boolean }>;
  operatingHours: Array<{ startTime: string; endTime: string; label: string }>;
  operatingHoursIncomplete: boolean;
  /** Provider operating status (OPERATING/CLOSED/…): metadata, not a showtime. */
  providerStatus: string | null;
  seasonal: {
    /** Maintained event associations (registry-driven; never inferred from names/times). */
    events: Array<{ eventId: string; eventName: string; kind: "party" | "season"; note?: string }>;
    /** Seasonal standing for today (resort-local): party-night / season / neutral / off-season. */
    rankToday: SeasonalEntertainmentRank | null;
  };
  /** Party Entertainment section on Waits & Shows (confirmed party night + explicit association) vs regular Entertainment. */
  section: "regular" | "party";
  /** Official published schedule for today (curated shows covered by a Disney-owned schedule); null when none exists. */
  official: TomEntertainmentOfficial | null;
}

export interface TomHiddenEntertainment {
  name: string;
  source: TomEntertainmentSource;
  reason: TomHiddenReason;
  /** False when the provider published no record for the show today (unmapped/omitted catalog entry or synthesized out-of-season entry). */
  liveRecord: boolean;
}

export interface TomEventMeetSummary {
  id: string;
  name: string;
  kind: "meet" | "offering";
  providerStatus: string | null;
  wait: EventMeetEntry["wait"];
  status: string;
  incomplete: boolean;
  performances: TomEntertainmentEntry["performances"];
  operatingHours: TomEntertainmentEntry["operatingHours"];
}

export interface TomEntertainment {
  source: "ThemeParks.wiki + DWP maintained data via Disney Wait Planner";
  attributions: Array<{ name: string; url: string }>;
  scope: "today_only";
  park: ParkId;
  parkName: string;
  /** Resort-local date everything below is for (always today). */
  localDate: string;
  asOf: string;
  /** Provider failure kind when no live inventory is known; null otherwise. */
  error: string | null;
  freshness: {
    origin: string | null;
    fetchedAt: string | null;
    /** Provider data is a stale-if-error copy. */
    stale: boolean;
    /** Payload was fetched on today's resort-local date; false → every schedule is incomplete. */
    currentDay: boolean;
    /** The live list may be missing shows (provider records were discarded by validation). */
    inventoryIncomplete: boolean;
    /** Persisted lifecycle state (auto-hide / legacy comebacks) was readable; false = nothing automatic was applied. */
    lifecycleKnown: boolean;
  };
  /** Party night(s) confirmed today for this park (registry). */
  partyNight: { confirmed: boolean; eventIds: string[] };
  entries: TomEntertainmentEntry[];
  /** Entries NOT shown on Waits & Shows / All Entertainment today, with the reason (never silently dropped). */
  hidden: TomHiddenEntertainment[];
  eventMeets: {
    /** Provider result for party meets: unavailable on a party date is NOT absence. */
    available: boolean;
    partyDate: boolean;
    error: string | null;
    stale: boolean;
    confirmedMeets: number;
    confirmedOfferings: number;
    meets: TomEventMeetSummary[];
    offerings: TomEventMeetSummary[];
  } | null;
  requested_show?: {
    input: string;
    matched: boolean;
    names: string[];
    /**
     * Phase 15.5A: present when `input` is a seasonal act name (e.g. Canadian Holiday Voyageurs). `in_run`: it is the stage's act today
     * (normal entries). `before_run` / `outside_confirmed_run`: the act is NOT performing — `entries` is empty (the stage's other acts are
     * never returned for it); ask for the canonical stage name to see what is on the stage today.
     */
    seasonal?: { act: string; canonicalName: string; status: SeasonalNameLookup["status"]; runStart: string | null; runEnd: string | null; message: string };
  };
  meta: { ok: true; provider_backed: boolean; count: number; hiddenCount: number };
  note: string;
}

const ENTERTAINMENT_NOTE =
  "Today-only (resort-local) view of what Waits & Shows / All Entertainment would list, using the same visibility rules. " +
  "Entries with status 'unavailable' or incomplete=true are NOT confirmed — never state a complete schedule for them and never infer times. " +
  "'hidden' lists shows deliberately not shown today (out of season, confirmed inactive, lifecycle) — do not describe them as performing. " +
  "Precedence: `official` (Disney-owned published schedule) decides performance days for covered shows; provider (ThemeParks.wiki) data is supplemental. " +
  "'passed' performances are over. A show absent from both lists has no provider-backed record (unmapped or not curated): say it is unavailable, do not guess. " +
  "Cite ThemeParks.wiki when using provider-backed data (and Queue-Times when using a party-meet wait).";

function summarizeEntry(entry: AllEntertainmentEntry, parkId: ParkId, resort: ResortId, today: string, instant: Date, legacy: boolean): TomEntertainmentEntry {
  const source: TomEntertainmentSource = legacy ? "legacy_comeback" : entry.source;
  const ctx = { resort, date: today, parkId, instant };
  let rank: SeasonalEntertainmentRank | null = null;
  if (entry.source === "curated") rank = getSeasonalEntertainmentRank(entry.name, ctx);
  else if (entry.id.startsWith("provider:")) rank = getSeasonalProviderEntertainmentRank(parkId, entry.id.slice("provider:".length), ctx);
  const events = getEntryEventAssociations(entry, parkId).map((a) => ({
    eventId: a.eventId,
    eventName: getSeasonalEvent(a.eventId)?.name ?? a.eventId,
    kind: a.kind,
    ...(a.note ? { note: a.note } : {}),
  }));
  return {
    id: entry.id,
    name: entry.name,
    // Phase 15.5A: seasonal display name of a curated identity (e.g. Canadian Holiday Voyageurs); `name` stays canonical.
    displayName: entry.source === "curated" ? resolveEntertainmentDisplayName(parkId, entry.name, today) : entry.name,
    source,
    land: entry.land,
    venue: entry.venue,
    location: allEntryLocationLabel(entry),
    status: entry.showtime.status,
    message: entry.showtime.message,
    incomplete: entry.showtime.incomplete,
    performances: entry.showtime.performances.map((p) => ({ startTime: p.startTime, endTime: p.endTime, localTime: p.localTime, type: p.type, passed: p.passed })),
    operatingHours: (entry.operatingHours ?? []).map((o) => ({ startTime: o.startTime, endTime: o.endTime, label: o.label })),
    operatingHoursIncomplete: entry.operatingHoursIncomplete === true,
    providerStatus: allEntryProviderStatus(entry),
    seasonal: { events, rankToday: rank },
    section: rank === "party-night" ? "party" : "regular",
    official: entry.source === "curated" ? officialForToday(parkId, entry.name, today) : null,
  };
}

function officialForToday(parkId: ParkId, name: string, today: string): TomEntertainmentOfficial | null {
  if (!hasPublishedSchedule(parkId, name)) return null;
  const day = getPublishedPerformanceDay(parkId, name, today);
  const next = getNextPublishedPerformance(parkId, name, today);
  return {
    state: day.state,
    times: day.times,
    performers: day.performers,
    performerLabel: day.record?.performerLabel ?? null,
    ...(day.note ? { note: day.note } : {}),
    ...(day.record ? { sourceUrl: day.record.sources[0]?.url } : {}),
    next: next ? { date: next.date, times: next.result.times, performers: next.result.performers } : null,
  };
}

function summarizeMeet(m: EventMeetEntry, kind: "meet" | "offering"): TomEventMeetSummary {
  return {
    id: m.id,
    name: m.name,
    kind,
    providerStatus: m.status,
    wait: m.wait,
    status: m.schedule.showtime.status,
    incomplete: m.schedule.showtime.incomplete,
    performances: m.schedule.showtime.performances.map((p) => ({ startTime: p.startTime, endTime: p.endTime, localTime: p.localTime, type: p.type, passed: p.passed })),
    operatingHours: (m.schedule.operatingHours ?? []).map((o) => ({ startTime: o.startTime, endTime: o.endTime, label: o.label })),
  };
}

/**
 * PURE composition (unit-testable offline). `lifecycle === undefined` = persisted state unknown → nothing automatic is
 * hidden and no legacy comeback is surfaced (fail-open, exactly like the pages). Visibility is decided by the shared
 * page predicates in the SAME order as `applyAllEntertainmentSeasonalVisibility`: lifecycle → out-of-season →
 * confirmed-inactive (official published no-performance first); legacy comebacks are exempt from the daily filters.
 */
export function composeTomEntertainment(input: {
  parkId: ParkId;
  all: ParkAllEntertainment;
  lifecycle: LifecycleVisibilityState | undefined;
  meets: ParkEventMeets | null | undefined;
  instant: Date;
  show?: string;
}): TomEntertainment {
  const { parkId, all, lifecycle, instant } = input;
  const resort = resortOf(parkId);
  const today = getResortLocalDate(resort, instant);

  const lifecycleHidden = getLifecycleHiddenNames(parkId, lifecycle?.autoHidden, performingNamesFromAllEntries(all.entries), undefined, lifecycle?.registryRestored);
  const merged = mergeLegacyComebackEntries(all.entries, all.legacyEntries, parkId, lifecycle?.legacyComebacks, legacyIdentityOptions(lifecycle?.legacyIdentities));
  const afterCurated = filterLifecycleHiddenEntries(merged, lifecycleHidden);
  const afterProvider = filterProviderOnlyHiddenEntries(afterCurated, lifecycle?.providerOnlyHidden);
  const keptCurated = new Set(afterCurated.map((e) => e.id));
  const kept = new Set(afterProvider.map((e) => e.id));

  const hidden: TomHiddenEntertainment[] = [];
  // liveRecord = the provider actually published the show today (a catalog entry the provider omitted, e.g. an unmapped show, has none).
  const hide = (e: AllEntertainmentEntry, reason: TomHiddenReason) =>
    hidden.push({ name: e.name, source: e.source === "curated" ? "curated" : "provider_only", reason, liveRecord: e.showtime.provider.some((r) => r.present) });

  for (const e of merged) {
    if (!keptCurated.has(e.id)) hide(e, "lifecycle_hidden");
    else if (!kept.has(e.id)) hide(e, "provider_only_lifecycle_hidden");
  }

  const split = splitLegacyComebackEntries(afterProvider, all.legacyEntries);
  const visibleRegular = applyAllEntertainmentSeasonalVisibility(split.regular, parkId, resort, today, false, instant, lifecycleHidden);
  const visibleIds = new Set(visibleRegular.map((e) => e.id));
  for (const e of split.regular) {
    if (visibleIds.has(e.id)) continue;
    if (isAllEntryConfirmedOutOfSeason(e, parkId, resort, today, instant)) hide(e, "out_of_season");
    else if (isAllEntryConfirmedInactiveToday(e, parkId, resort, today, instant)) {
      hide(e, e.source === "curated" && getPublishedPerformanceDay(parkId, e.name, today).state === "no_performance" ? "official_no_performance" : "confirmed_inactive_today");
    }
  }
  // Confirmed out-of-season catalog shows with no live record (the page's toggle path): reported as hidden, never as listed.
  if (all.entries.length > 0 || all.error === null) {
    const existing = new Set(merged.map((e) => e.id));
    for (const place of getOffSeasonCuratedEntertainment(parkId, today, existing, instant, lifecycleHidden)) {
      hide(makeOffSeasonEntry(place, parkId), "out_of_season");
    }
  }

  let entries = [
    ...visibleRegular.map((e) => summarizeEntry(e, parkId, resort, today, instant, false)),
    ...split.legacy.map((e) => summarizeEntry(e, parkId, resort, today, instant, true)),
  ];

  let requested: TomEntertainment["requested_show"];
  let hiddenOut = hidden;
  if (input.show !== undefined) {
    const seasonal = resolveSeasonalNameLookup(parkId, input.show, today);
    const wantKey = entertainmentKey(input.show, resort);
    const wantNorm = normalizeKey(input.show);
    const matches = (name: string, source: TomEntertainmentSource) =>
      (source !== "provider_only" && entertainmentKey(name, resort) === wantKey) || normalizeKey(name) === wantNorm;
    entries = entries.filter((e) => matches(e.name, e.source));
    hiddenOut = hidden.filter((h) => matches(h.name, h.source));
    const names = [...new Set([...entries.map((e) => e.name), ...hiddenOut.map((h) => h.name)])];
    requested = { input: input.show, matched: names.length > 0, names };
    if (seasonal) {
      requested.seasonal = { act: seasonal.displayName, canonicalName: seasonal.canonicalName, status: seasonal.status, runStart: seasonal.runStart, runEnd: seasonal.runEnd, message: seasonalLookupMessage(seasonal) };
      if (seasonal.status !== "in_run") {
        // The act is not on the stage today: never answer with the stage's other performances.
        entries = [];
        hiddenOut = [];
        requested.matched = true;
        requested.names = [seasonal.canonicalName];
      }
    }
  }

  const meets = input.meets ?? null;
  const partyIds = getPartyNightEventIds(parkId, today);
  const providerBacked =
    all.error === null &&
    all.entries.some((e) => e.showtime.performances.length > 0 || (e.operatingHours?.length ?? 0) > 0 || (e.showtime.status === "none_posted" && !e.showtime.incomplete));
  const meetsPresentQt = !!meets && [...meets.entries, ...meets.offerings].some((m) => m.wait.state === "live" || m.wait.state === "closed");

  return {
    source: "ThemeParks.wiki + DWP maintained data via Disney Wait Planner",
    attributions: [...(allEntertainmentPresentsProviderData(all) || (meets?.error === null && meets.partyDate) ? [THEMEPARKS_ATTRIBUTION] : []), ...(meetsPresentQt ? [QUEUE_TIMES_ATTRIBUTION] : [])],
    scope: "today_only",
    park: parkId,
    parkName: PARK_LABELS[parkId],
    localDate: today,
    asOf: all.asOf,
    error: all.error ? all.error.kind : null,
    freshness: {
      origin: all.meta?.origin ?? null,
      fetchedAt: all.meta ? new Date(all.meta.fetchedAt).toISOString() : null,
      stale: all.stale,
      currentDay: all.fetchedLocalDate === all.localDate,
      inventoryIncomplete: all.inventoryIncomplete,
      lifecycleKnown: lifecycle !== undefined,
    },
    partyNight: { confirmed: partyIds.length > 0, eventIds: partyIds },
    entries,
    hidden: hiddenOut,
    eventMeets: meets
      ? {
          available: meets.error === null,
          partyDate: meets.partyDate,
          error: meets.error ? meets.error.kind : null,
          stale: meets.stale,
          confirmedMeets: meets.confirmedMeets,
          confirmedOfferings: meets.confirmedOfferings,
          meets: meets.entries.map((m) => summarizeMeet(m, "meet")),
          offerings: meets.offerings.map((m) => summarizeMeet(m, "offering")),
        }
      : null,
    ...(requested ? { requested_show: requested } : {}),
    meta: { ok: true, provider_backed: providerBacked, count: entries.length, hiddenCount: hiddenOut.length },
    note: ENTERTAINMENT_NOTE,
  };
}

export interface TomEntertainmentDeps {
  instant?: Date;
  getLifecycle?: (park: ParkId) => Promise<LifecycleVisibilityState | undefined>;
  getAll?: (park: ParkId, lifecycle: LifecycleVisibilityState | undefined, instant: Date) => Promise<ParkAllEntertainment>;
  getMeets?: (park: ParkId, instant: Date) => Promise<ParkEventMeets>;
  deadlineMs?: number;
}

/** Same fetch sequence as the /api/entertainment/all route (lifecycle first: its persisted legacy identities feed the entries). */
export async function getTomEntertainment(parkInput: unknown, showInput: unknown, deps: TomEntertainmentDeps = {}): Promise<TomIntelligenceResult<TomEntertainment>> {
  const parkId = parsePark(parkInput);
  if (!parkId) return fail(PARK_ERROR);
  const show = parseName(showInput);
  if (!show.ok) return fail("Invalid show");
  const instant = deps.instant ?? new Date();
  const getLifecycle = deps.getLifecycle ?? ((p: ParkId) => getLifecycleVisibilityState(p));
  const getAll = deps.getAll ?? ((p, lc, at) => getParkAllEntertainment(p, { instant: at, legacyMapping: mergeDiscoveredLegacyIdentities(lc?.legacyIdentities), provisional: lc?.provisionalAssociations }));
  const getMeets = deps.getMeets ?? ((p: ParkId, at: Date) => getParkEventMeets(p, { instant: at }));

  const work = (async () => {
    const lifecycle = await getLifecycle(parkId).catch(() => undefined);
    const [all, meets] = await Promise.all([getAll(parkId, lifecycle, instant), getMeets(parkId, instant).catch(() => null)]);
    return { lifecycle, all, meets };
  })();
  const done = await withDeadline(work, deps.deadlineMs ?? TOM_ENTERTAINMENT_DEADLINE_MS);
  if (!done) {
    // Timeout/rejection: typed unavailable, no entries — never an empty "confirmed none".
    const unavailable = composeTomEntertainment({
      parkId, lifecycle: undefined, meets: null, instant, ...(show.value !== undefined ? { show: show.value } : {}),
      all: {
        parkId, resort: resortOf(parkId), localDate: getResortLocalDate(resortOf(parkId), instant), asOf: instant.toISOString(), fetchedLocalDate: null,
        stale: false, meta: null, error: { kind: "network", message: "timeout" }, inventoryIncomplete: false, entries: [],
      },
    });
    return { ok: true, data: { ...unavailable, error: "unavailable" } };
  }
  return { ok: true, data: composeTomEntertainment({ parkId, ...done, instant, ...(show.value !== undefined ? { show: show.value } : {}) }) };
}

// ---------------------------------------------------------------------------
// 2. Seasonal events
// ---------------------------------------------------------------------------

export interface TomSeasonSummary {
  seasonYear: number;
  startDate: string | null;
  endDate: string | null;
  /** True only when both dates are confirmed; a null date is "not announced/verified", never inferred. */
  datesConfirmed: boolean;
  /** Confirmed individual event nights (select-night events); null = not confirmed (never "no nights"). */
  eventNights: string[] | null;
  status: "upcoming" | "in_progress" | "ended" | "unknown";
  sourceUrl: string;
  sourcePublishedDate?: string;
  verifiedOn: string;
  note?: string;
}

export interface TomSeasonalEvent {
  id: string;
  name: string;
  resort: ResortId;
  parkIds: ParkId[];
  category: string;
  /** continuous = runs every day of its window; select-night = only on confirmed `eventNights`. */
  format: SeasonalEventDefinition["format"];
  admission: SeasonalEventDefinition["admission"];
  admissionRequirement: string;
  officialUrl: string;
  parentEventId: string | null;
  /** Every recorded season (historical, current, upcoming), newest first. */
  seasons: TomSeasonSummary[];
  /** Curated catalog entertainment explicitly associated with the event (maintained associations only). */
  associatedEntertainment: Array<{ name: string; parkId: ParkId; kind: "party" | "season"; absentSeasonYears?: number[]; note?: string }>;
  /** Present when `date` was requested: registry state for that resort-local date (past dates included, labelled). */
  onDate?: { date: string; temporal: "past" | "today" | "future"; state: "scheduled" | "not_scheduled" | "unknown" };
}

export interface TomSeasonalEvents {
  source: "DWP seasonal event registry via Disney Wait Planner";
  filters: { park: ParkId | null; event: string | null; date: string | null; year: number | null };
  /** Resort-local today, per resort of the returned events. */
  localDates: Partial<Record<ResortId, string>>;
  events: TomSeasonalEvent[];
  /** Park + date only: confirmed select-night party state (registry). */
  partyNight?: { park: ParkId; date: string; state: "party" | "not_party" | "unknown"; eventIds: string[] };
  meta: { ok: true; count: number };
  note: string;
}

const SEASONAL_NOTE =
  "Maintained DWP registry (no provider call). A null date or null eventNights means NOT announced/verified — never infer dates, nights or recurrence, and never carry a past season forward. " +
  "format 'select-night' events run only on the listed eventNights; admission 'separate_ticket' means an extra-cost ticket is required beyond park admission. " +
  "Past dates are history, not availability. Cite officialUrl / sourceUrl for dates.";

const ADMISSION_TEXT: Record<SeasonalEventDefinition["admission"], string> = {
  "park-admission": "Included with regular theme park admission.",
  "separate-ticket": "Requires a separately purchased event ticket (not covered by regular park admission).",
};

function summarizeSeason(event: SeasonalEventDefinition, s: SeasonalEventSeasonRecord, instant: Date): TomSeasonSummary {
  return {
    seasonYear: s.seasonYear,
    startDate: s.startDate,
    endDate: s.endDate,
    datesConfirmed: !!s.startDate && !!s.endDate,
    eventNights: s.eventNights ? [...s.eventNights] : null,
    status: getSeasonalEventSeasonStatus(event.resort, s, instant),
    sourceUrl: s.sourceUrl,
    ...(s.sourcePublishedDate ? { sourcePublishedDate: s.sourcePublishedDate } : {}),
    verifiedOn: s.verifiedOn,
    ...(s.note ? { note: s.note } : {}),
  };
}

export function getTomSeasonalEvents(input: { park?: unknown; event?: unknown; date?: unknown; year?: unknown }, deps: { instant?: Date } = {}): TomIntelligenceResult<TomSeasonalEvents> {
  const instant = deps.instant ?? new Date();
  let park: ParkId | null = null;
  if (input.park !== undefined && input.park !== null) {
    park = parsePark(input.park);
    if (!park) return fail(PARK_ERROR);
  }
  let eventId: string | null = null;
  if (input.event !== undefined && input.event !== null) {
    if (typeof input.event !== "string" || !getSeasonalEvent(input.event)) return fail("Unknown event (use an id from the events list)");
    eventId = input.event;
  }
  if (!park && !eventId) return fail("Specify park and/or event");
  const date = parseDate(input.date);
  if (!date.ok) return fail("Invalid date (expected YYYY-MM-DD)");
  let year: number | null = null;
  if (input.year !== undefined && input.year !== null) {
    if (typeof input.year !== "string" || !/^\d{4}$/.test(input.year) || Number(input.year) < 2000 || Number(input.year) > 2100) return fail("Invalid year");
    year = Number(input.year);
  }

  const events: TomSeasonalEvent[] = [];
  const localDates: Partial<Record<ResortId, string>> = {};
  for (const ev of SEASONAL_EVENTS) {
    if (park && !ev.parkIds.includes(park)) continue;
    if (eventId && ev.id !== eventId) continue;
    localDates[ev.resort] = getResortLocalDate(ev.resort, instant);
    const seasons = listSeasonalEventSeasons(ev.id).filter((s) => year === null || s.seasonYear === year).map((s) => summarizeSeason(ev, s, instant));
    const associated: TomSeasonalEvent["associatedEntertainment"] = [];
    for (const [name, list] of Object.entries(SEASONAL_ENTERTAINMENT_EVENTS)) {
      const a = list.find((x) => x.eventId === ev.id);
      if (!a) continue;
      // The catalog entry's own park (names repeat across parks); an association whose show is not at a hosting park is skipped.
      const place = ENTERTAINMENT_PLACES.find((p) => p.name === name && !!p.parkId && ev.parkIds.includes(p.parkId) && (!park || p.parkId === park));
      if (!place?.parkId) continue;
      associated.push({ name, parkId: place.parkId, kind: a.kind, ...(a.absentSeasonYears ? { absentSeasonYears: [...a.absentSeasonYears] } : {}), ...(a.note ? { note: a.note } : {}) });
    }
    const out: TomSeasonalEvent = {
      id: ev.id, name: ev.name, resort: ev.resort, parkIds: [...ev.parkIds], category: ev.category, format: ev.format, admission: ev.admission,
      admissionRequirement: ADMISSION_TEXT[ev.admission], officialUrl: ev.officialUrl, parentEventId: ev.parentEventId ?? null,
      seasons, associatedEntertainment: associated,
    };
    if (date.value) {
      const today = localDates[ev.resort]!;
      // Noon of the requested date is "that day" in every US resort zone, so the registry's past gate is bypassed and
      // history stays answerable; `temporal` carries the past/future distinction explicitly.
      const state = eventStateOnDate(ev, date.value, new Date(`${date.value}T12:00:00Z`));
      out.onDate = {
        date: date.value,
        temporal: date.value < today ? "past" : date.value === today ? "today" : "future",
        state: state === "scheduled" || state === "not_scheduled" ? state : "unknown",
      };
    }
    events.push(out);
  }
  const data: TomSeasonalEvents = {
    source: "DWP seasonal event registry via Disney Wait Planner",
    filters: { park, event: eventId, date: date.value ?? null, year },
    localDates,
    events,
    meta: { ok: true, count: events.length },
    note: SEASONAL_NOTE,
  };
  if (park && date.value) data.partyNight = { park, date: date.value, state: getPartyNightState(park, date.value), eventIds: getPartyNightEventIds(park, date.value) };
  return { ok: true, data };
}

// ---------------------------------------------------------------------------
// 3. Official performances
// ---------------------------------------------------------------------------

export interface TomPublishedDay {
  date: string;
  /** performing | not_performing (complete official schedule omits the date) | unknown (never "not performing"). */
  availability: "performing" | "not_performing" | "unknown";
  /** Resort-local 24h "HH:mm". `[]` with availability performing = confirmed date-only (times NOT published). */
  times: string[];
  timesPublished: boolean;
  performers: string[];
  note?: string;
  sourceUrl?: string;
}

export interface TomPublishedShow {
  name: string;
  parkId: ParkId;
  /** "Narrator" | "Featuring" | "Performer": what `performers` means for this show. */
  performerLabel: string;
  eventId: string;
  eventName: string;
  seasons: Array<{
    seasonYear: number;
    windowStart: string;
    windowEnd: string;
    completeness: "complete" | "partial";
    completenessBasis: string;
    sources: Array<{ title: string; url: string; publishedDate: string; verifiedOn: string }>;
  }>;
  days: TomPublishedDay[];
  /** Next CONFIRMED performance after the last requested date (recorded days only; never extrapolated). */
  next: { date: string; times: string[]; performers: string[] } | null;
  /** In-progress/upcoming seasons grouped by identical performers/times (only with full=1); includes past dates of the current season (Phase 15.5A). */
  fullSchedule?: PublishedFullSeason[] | null;
}

export interface TomPerformances {
  source: "Official Disney schedule via Disney Wait Planner";
  park: ParkId;
  parkName: string;
  localDate: string;
  from: string;
  days: number;
  shows: TomPublishedShow[];
  requested_show?: { input: string; matched: boolean; name: string | null };
  meta: { ok: true; count: number };
  note: string;
}

const PERFORMANCES_NOTE =
  "Official published schedules (Disney-owned sources); no provider call. availability 'unknown' means the schedule does not say — NEVER read it as 'not performing'; only 'not_performing' is confirmed. " +
  "times [] with availability 'performing' = confirmed date-only (say times are not published). Never infer nightly performances from festival dates, never carry a past season forward, never add times/performers the source omits. " +
  "Shows not listed here have no official record: use /api/tom/entertainment (live provider data) or say the schedule is unavailable. Official data takes precedence over provider showtimes for these shows.";

export function getTomPublishedPerformances(input: { park?: unknown; show?: unknown; date?: unknown; days?: unknown; full?: unknown }, deps: { instant?: Date } = {}): TomIntelligenceResult<TomPerformances> {
  const park = parsePark(input.park);
  if (!park) return fail(PARK_ERROR);
  const show = parseName(input.show);
  if (!show.ok) return fail("Invalid show");
  const date = parseDate(input.date);
  if (!date.ok) return fail("Invalid date (expected YYYY-MM-DD)");
  const count = parseCount(input.days, MAX_PERFORMANCE_DAYS);
  if (!count.ok) return fail(`Invalid days (expected 1-${MAX_PERFORMANCE_DAYS})`);
  const instant = deps.instant ?? new Date();
  const resort = resortOf(park);
  const today = getResortLocalDate(resort, instant);
  const from = date.value ?? today;
  const dates: string[] = [];
  for (let d: string | null = from; d && dates.length < count.value; d = addDaysToLocalDate(d, 1)) dates.push(d);

  const names = [...new Set(PUBLISHED_PERFORMANCE_SCHEDULES.filter((r) => r.parkId === park).map((r) => r.name))];
  let chosen = names;
  let requested: TomPerformances["requested_show"];
  if (show.value !== undefined) {
    const key = entertainmentKey(show.value, resort);
    const hit = names.find((n) => entertainmentKey(n, resort) === key);
    chosen = hit ? [hit] : [];
    requested = { input: show.value, matched: !!hit, name: hit ?? null };
  }
  const full = parseFlag(input.full);
  const shows: TomPublishedShow[] = chosen.map((name) => {
    const records = PUBLISHED_PERFORMANCE_SCHEDULES.filter((r) => r.parkId === park && r.name === name).sort((a, b) => (a.windowStart < b.windowStart ? -1 : 1));
    const eventId = records[0].eventId;
    const days: TomPublishedDay[] = dates.map((d) => {
      const r = getPublishedPerformanceDay(park, name, d);
      return {
        date: d,
        availability: r.state === "performance" ? "performing" : r.state === "no_performance" ? "not_performing" : "unknown",
        times: r.times,
        timesPublished: r.state === "performance" && r.times.length > 0,
        performers: r.performers,
        ...(r.note ? { note: r.note } : {}),
        ...(r.record ? { sourceUrl: r.record.sources[0]?.url } : {}),
      };
    });
    const next = getNextPublishedPerformance(park, name, dates[dates.length - 1]);
    return {
      name, parkId: park, performerLabel: records[0].performerLabel, eventId, eventName: getSeasonalEvent(eventId)?.name ?? eventId,
      seasons: records.map((r) => ({
        seasonYear: r.seasonYear, windowStart: r.windowStart, windowEnd: r.windowEnd, completeness: r.completeness, completenessBasis: r.completenessBasis,
        sources: r.sources.map((s) => ({ title: s.title, url: s.url, publishedDate: s.publishedDate, verifiedOn: s.verifiedOn })),
      })),
      days,
      next: next ? { date: next.date, times: next.result.times, performers: next.result.performers } : null,
      ...(full ? { fullSchedule: getPublishedFullSchedule(park, name, instant, undefined, { includePast: true }) } : {}),
    };
  });
  return {
    ok: true,
    data: {
      source: "Official Disney schedule via Disney Wait Planner", park, parkName: PARK_LABELS[park], localDate: today, from, days: dates.length, shows,
      ...(requested ? { requested_show: requested } : {}), meta: { ok: true, count: shows.length }, note: PERFORMANCES_NOTE,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Park hours
// ---------------------------------------------------------------------------

export interface TomHoursWindow {
  /** Provider schedule type, verbatim (OPERATING | TICKETED_EVENT | EXTRA_HOURS | …). */
  type: string;
  /** Provider's own description, verbatim — the ONLY source of labels such as "Early Entry" (never inferred from `type`). */
  description: string | null;
  opens: string;
  closes: string;
  openingTime: string;
  closingTime: string;
  lastUpdated: string | null;
}

export interface TomParkHoursDay {
  date: string;
  /** hours | closed | not_yet_available | unavailable (see unavailableReason). Only 'closed' confirms a closure. */
  status: ParkDateHours["status"];
  unavailableReason: ParkDateHours["unavailableReason"];
  /** Regular park hours (provider OPERATING windows). */
  regular: TomHoursWindow[];
  /** Everything else the provider lists that day (early entry, extended evening, ticketed events …), labelled by its own description. */
  additional: TomHoursWindow[];
  stale: boolean;
  error: string | null;
  /** Select-night party events the maintained registry confirms for this date (context for ticketed-event windows). */
  partyEvents: Array<{ eventId: string; name: string }>;
}

export interface TomParkHours {
  source: "ThemeParks.wiki via Disney Wait Planner";
  attribution: { name: string; url: string };
  park: ParkId;
  parkName: string;
  resort: ResortId;
  localDate: string;
  asOf: string;
  days: TomParkHoursDay[];
  meta: { ok: true; provider_backed: boolean; count: number };
  note: string;
}

const HOURS_NOTE =
  "Exact resort-local dates. status 'hours' = provider-published windows; 'closed' only when provider data brackets the date; 'not_yet_available' = the provider has not published that far (say hours are not yet posted — do not extrapolate); " +
  "'unavailable' = unknown (failure, past date, unverifiable closure) and is NOT a closure. Label additional windows ONLY with their `description`; if it is null, say 'special hours' without naming them. " +
  "Hours can change; cite ThemeParks.wiki when using them.";

const toWindow = (w: ParkHoursWindow): TomHoursWindow => ({
  type: w.type, description: w.description, opens: w.opens, closes: w.closes, openingTime: w.openingTime, closingTime: w.closingTime, lastUpdated: w.lastUpdated,
});

export function summarizeParkDate(d: ParkDateHours): TomParkHoursDay {
  return {
    date: d.date,
    status: d.status,
    unavailableReason: d.unavailableReason,
    regular: d.operating.map(toWindow),
    additional: d.additional.map(toWindow),
    stale: d.stale,
    error: d.error ? d.error.kind : null,
    partyEvents: getPartyNightEventIds(d.parkId, d.date).map((id) => ({ eventId: id, name: getSeasonalEvent(id)?.name ?? id })),
  };
}

export async function getTomParkHours(
  input: { park?: unknown; date?: unknown; days?: unknown },
  deps: { instant?: Date; getHours?: (park: ParkId, date: string, instant: Date) => Promise<ParkDateHours>; deadlineMs?: number } = {},
): Promise<TomIntelligenceResult<TomParkHours>> {
  const park = parsePark(input.park);
  if (!park) return fail(PARK_ERROR);
  const date = parseDate(input.date);
  if (!date.ok) return fail("Invalid date (expected YYYY-MM-DD)");
  const count = parseCount(input.days, MAX_PARK_HOURS_DAYS);
  if (!count.ok) return fail(`Invalid days (expected 1-${MAX_PARK_HOURS_DAYS})`);
  const instant = deps.instant ?? new Date();
  const resort = resortOf(park);
  const today = getResortLocalDate(resort, instant);
  const dates: string[] = [];
  for (let d: string | null = date.value ?? today; d && dates.length < count.value; d = addDaysToLocalDate(d, 1)) dates.push(d);
  const getHours = deps.getHours ?? ((p, d, at) => getParkHoursForDate(p, d, { instant: at }));

  const results = await withDeadline(Promise.all(dates.map((d) => getHours(park, d, instant))), deps.deadlineMs ?? TOM_INTELLIGENCE_DEADLINE_MS);
  const days: TomParkHoursDay[] = results
    ? results.map(summarizeParkDate)
    : dates.map((d) => ({ date: d, status: "unavailable" as const, unavailableReason: "request_failed" as const, regular: [], additional: [], stale: false, error: "unavailable", partyEvents: getPartyNightEventIds(park, d).map((id) => ({ eventId: id, name: getSeasonalEvent(id)?.name ?? id })) }));
  return {
    ok: true,
    data: {
      source: "ThemeParks.wiki via Disney Wait Planner", attribution: THEMEPARKS_ATTRIBUTION, park, parkName: PARK_LABELS[park], resort, localDate: today,
      asOf: instant.toISOString(), days,
      meta: { ok: true, provider_backed: days.some((d) => d.status === "hours" || d.status === "closed"), count: days.length },
      note: HOURS_NOTE,
    },
  };
}
