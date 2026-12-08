/**
 * liveWaitApi.ts — Live Wait Times API (Queue-Times.com integration)
 *
 * Single entry point: getWaitDataset({ resortId, parkId })
 * Returns normalized AttractionWait[] with metadata about the data source.
 *
 * Data source: Queue-Times.com via the local proxy at /api/waits/queue-times
 * Attribution: "Powered by Queue-Times.com" must be shown when live mode is on.
 *
 * Config (env vars):
 *   NEXT_PUBLIC_WAIT_API_ENABLED   "true" | "false"  (default: false)
 *   NEXT_PUBLIC_WAIT_API_BASE_URL  string (optional; defaults to same-origin "")
 *
 * Behavior:
 *   - Live disabled                → returns mock data, no fetch
 *   - Park has no mapping          → returns mock data, no fetch
 *   - Cache valid (< 60 s)         → returns cached data immediately, no fetch
 *   - Cache stale                  → fetches via proxy, caches, returns live data
 *   - Any fetch failure            → silently falls back to mock, never throws
 *   - In-flight deduplication      → one request per resortId:parkId at a time
 */

import {
  mockAttractionWaits,
  type AttractionWait,
  type ParkId,
  type ResortId,
  type WaitStatus,
} from "@disney-wait-planner/shared";
import {
  PLANNED_CLOSURES,
  isClosureStatusEnforced,
  normalizeAttractionName,
} from "./plannedClosures";
import { resolveClosureDisplay } from "./refurbishmentIntelligence";
import { resolveAttractionDisplayNameAt } from "./seasonalAttractionOverlays";
import {
  buildVariantWaits,
  findVariantByProviderId,
  findVariantGroup,
  selectVariantRow,
  type AttractionVariantGroup,
} from "./attractionVariants";

// ============================================
// CONFIG
// ============================================

const API_ENABLED = process.env.NEXT_PUBLIC_WAIT_API_ENABLED === "true";

/**
 * Optional base URL override for the proxy (default: same origin "").
 * Trailing slash is stripped to allow consistent path joining.
 */
const API_BASE_URL = (process.env.NEXT_PUBLIC_WAIT_API_BASE_URL ?? "").replace(
  /\/$/,
  "",
);

/** Live mode active when explicitly enabled. Base URL is optional (defaults to same origin). */
export const LIVE_ENABLED = API_ENABLED;

/** Fetch abort timeout in milliseconds (5 seconds). */
const REQUEST_TIMEOUT_MS = 5_000;

/** Cache TTL in milliseconds (60 seconds). */
const CACHE_TTL_MS = 60_000;

// ============================================
// QUEUE-TIMES PARK MAPPING
// ============================================

/**
 * Maps app (resortId, parkId) pairs to Queue-Times.com park IDs.
 * IDs verified from https://queue-times.com/parks.json on 2026-02-16.
 */
export const QUEUE_TIMES_PARK_MAP: Partial<Record<string, number>> = {
  "DLR:disneyland": 16, // Queue-Times: Disneyland
  "DLR:dca": 17,        // Queue-Times: Disney California Adventure
  "WDW:mk": 6,          // Queue-Times: Disney Magic Kingdom
  "WDW:epcot": 5,       // Queue-Times: Epcot
  "WDW:hs": 7,          // Queue-Times: Disney Hollywood Studios
  "WDW:ak": 8,          // Queue-Times: Animal Kingdom
};

// PLANNED_CLOSURES is imported from ./plannedClosures (enforcement itself: isClosureStatusEnforced).

// ============================================
// PUBLIC RETURN TYPE
// ============================================

export type WaitDataset = {
  /** Normalized attraction wait data — same shape as mock. */
  data: AttractionWait[];
  /** Indicates whether data came from the live API or mock. */
  dataSource: "live" | "mock";
  /** Epoch ms timestamp of when live data was fetched; null for mock. */
  lastUpdated: number | null;
};

// ============================================
// IN-MEMORY CACHE + IN-FLIGHT DEDUPE
// ============================================

type CacheEntry = WaitDataset & {
  /** Epoch ms at which this entry expires. */
  expiresAt: number;
};

/** Cache keyed by `${resortId}:${parkId}`. */
const cache = new Map<string, CacheEntry>();

/** In-flight Promises keyed by `${resortId}:${parkId}` for deduplication. */
const inFlight = new Map<string, Promise<WaitDataset>>();

function cacheKey(resortId: ResortId, parkId: ParkId): string {
  return `${resortId}:${parkId}`;
}

// ============================================
// SESSION STORAGE PERSISTENCE
// ============================================

/**
 * Namespace prefix for all sessionStorage/localStorage keys.
 * Scoped per-tab (sessionStorage) / per-browser (localStorage); the
 * `v2` segment bumps whenever the normalization/dedup logic changes, so a
 * previously persisted entry computed by an older version of
 * normalizeQueueTimesResponse is never read back — it simply misses under
 * the new key and a fresh fetch is triggered instead.
 */
const SS_PREFIX = "dwp:wt:v2:";

/** Shape of the value stored in sessionStorage — kept minimal. */
type StoredEntry = {
  data: AttractionWait[];
  dataSource: "live" | "mock";
  lastUpdated: number | null;
  expiresAt: number;
};

/**
 * Read a cache entry from sessionStorage.
 * Returns null on any error, missing key, or type mismatch.
 * Safe to call during SSR (typeof window guard).
 */
function readSessionCache(key: string): CacheEntry | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = sessionStorage.getItem(SS_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredEntry>;
    if (!Array.isArray(parsed.data) || typeof parsed.expiresAt !== "number") {
      return null;
    }
    return {
      data: parsed.data as AttractionWait[],
      dataSource: parsed.dataSource === "live" ? "live" : "mock",
      lastUpdated: typeof parsed.lastUpdated === "number" ? parsed.lastUpdated : null,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persist a cache entry to sessionStorage.
 * Silently ignores any error (quota exceeded, restricted environment, SSR).
 */
function writeSessionCache(key: string, entry: CacheEntry): void {
  try {
    if (typeof window === "undefined") return;
    const stored: StoredEntry = {
      data: entry.data,
      dataSource: entry.dataSource,
      lastUpdated: entry.lastUpdated,
      expiresAt: entry.expiresAt,
    };
    sessionStorage.setItem(SS_PREFIX + key, JSON.stringify(stored));
  } catch {
    // sessionStorage unavailable (private browsing, quota, iframe) — in-memory only
  }
}

// ============================================
// LOCAL STORAGE PERSISTENCE (tertiary)
// ============================================

/**
 * Read a cache entry from localStorage.
 * Tertiary fallback: survives full browser close/reopen (mobile Chrome, etc.).
 * Same schema and validation as readSessionCache.
 */
function readLocalCache(key: string): CacheEntry | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = localStorage.getItem(SS_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredEntry>;
    if (!Array.isArray(parsed.data) || typeof parsed.expiresAt !== "number") {
      return null;
    }
    return {
      data: parsed.data as AttractionWait[],
      dataSource: parsed.dataSource === "live" ? "live" : "mock",
      lastUpdated: typeof parsed.lastUpdated === "number" ? parsed.lastUpdated : null,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persist a cache entry to localStorage.
 * Silently ignores any error (quota exceeded, restricted environment, SSR).
 */
function writeLocalCache(key: string, entry: CacheEntry): void {
  try {
    if (typeof window === "undefined") return;
    const stored: StoredEntry = {
      data: entry.data,
      dataSource: entry.dataSource,
      lastUpdated: entry.lastUpdated,
      expiresAt: entry.expiresAt,
    };
    localStorage.setItem(SS_PREFIX + key, JSON.stringify(stored));
  } catch {
    // localStorage unavailable (private browsing, quota, iframe) — continue without
  }
}

// ============================================
// QUEUE-TIMES RESPONSE NORMALIZATION
// ============================================

/**
 * Queue-Times.com queue_times.json shape:
 * { lands: [{ id, name, rides: [{ id, name, is_open, wait_time, last_updated }] }] }
 *
 * Normalization strategy: overlay live data onto the mock attraction list.
 * - Start with all mock rides for this park (preserves id, land, themeParksId).
 * - For each mock ride, match by name (case-insensitive) to a live ride.
 * - If matched: update status, waitMins, updatedAt from live data.
 * - If not matched: keep mock values unchanged.
 *
 * This ensures the UI always sees the full expected set of rides.
 */

type QTRide = {
  id: number;
  name: string;
  is_open: boolean;
  wait_time: number;
  last_updated: string;
};

type QTLand = {
  id: number;
  name: string;
  rides: QTRide[];
};

type QTResponse = {
  lands: QTLand[];
  /**
   * Queue-Times also returns a top-level `rides` array for rides not yet
   * assigned to a land (e.g. newly added/renamed rides). These must be
   * merged into the same freshness resolution as `lands[].rides`, or a
   * fresher top-level row can be silently invisible to the app while a
   * stale land-nested row for the same attraction continues to be shown.
   */
  rides?: QTRide[];
};

// normalizeAttractionName is defined in and exported from ./plannedClosures
// (imported above) — it anchors that module's closure-key format, so it
// lives there rather than being duplicated here.

/**
 * WDW-only alias map: normalized-alias → canonical-normalized-mock-name.
 *
 * Queue-Times may use a shorter or slightly different name than our mock data.
 * After building liveByName from live data, aliases are resolved so that
 * mock-ride lookups (using the canonical name) still find the live entry.
 *
 * Keys and values must both be in normalizeAttractionName() output form
 * (lowercase, straight punctuation, whitespace collapsed).
 */
const ALIASES_WDW = new Map<string, string>([
  // Expedition Everest (Animal Kingdom) — Queue-Times uses full ride subtitle
  ["expedition everest - legend of the forbidden mountain", "expedition everest"],
  // Rock 'n' Roller Coaster (Hollywood Studios) — supports both Aerosmith (old) and The Muppets (new) naming
  ["rnr",                                           "rock 'n' roller coaster starring the muppets"],
  ["rock n roller",                                 "rock 'n' roller coaster starring the muppets"],
  ["rock n roller coaster",                         "rock 'n' roller coaster starring the muppets"],
  ["rock 'n' roller coaster",                       "rock 'n' roller coaster starring the muppets"],
  ["rockin roller coaster",                         "rock 'n' roller coaster starring the muppets"],
  ["aerosmith",                                     "rock 'n' roller coaster starring the muppets"],
  ["rock n roller coaster starring aerosmith",      "rock 'n' roller coaster starring the muppets"],
  ["rock 'n' roller coaster starring aerosmith",    "rock 'n' roller coaster starring the muppets"],
  ["rock n roller coaster starring the muppets",    "rock 'n' roller coaster starring the muppets"],
  ["muppets",                                       "rock 'n' roller coaster starring the muppets"],
  // Buzz Lightyear's Space Ranger Spin (Magic Kingdom)
  ["buzz",                                       "buzz lightyear's space ranger spin"],
  ["buzz lightyear",                             "buzz lightyear's space ranger spin"],
  ["space ranger spin",                          "buzz lightyear's space ranger spin"],
  ["space ranger",                               "buzz lightyear's space ranger spin"],
  ["blsrs",                                      "buzz lightyear's space ranger spin"],
  ["buzz lightyear space ranger spin",           "buzz lightyear's space ranger spin"],
  ["buzz lightyear's space ranger spin",         "buzz lightyear's space ranger spin"],
  // "it's a small world" (Magic Kingdom) — mock name has surrounding typographic quotes;
  // Queue-Times omits them. Both sides normalized, value retains the literal " chars.
  ["it's a small world",                         "\"it's a small world\""],
  // Pirates of the Caribbean (Magic Kingdom) — common shortening
  ["pirates",                                    "pirates of the caribbean"],
  // The Many Adventures of Winnie the Pooh (Magic Kingdom)
  ["winnie the pooh",                            "the many adventures of winnie the pooh"],
  ["pooh",                                       "the many adventures of winnie the pooh"],
  ["many adventures of winnie the pooh",         "the many adventures of winnie the pooh"],
  // Seven Dwarfs Mine Train (Magic Kingdom)
  ["seven dwarfs",                               "seven dwarfs mine train"],
  ["mine train",                                 "seven dwarfs mine train"],
  // TRON Lightcycle / Run (Magic Kingdom) — Queue-Times may omit slash
  ["tron lightcycle run",                        "tron lightcycle / run"],
  ["tron",                                       "tron lightcycle / run"],
  // Under the Sea – Journey of the Little Mermaid (Magic Kingdom)
  ["little mermaid",                             "under the sea - journey of the little mermaid"],
  ["journey of the little mermaid",              "under the sea - journey of the little mermaid"],
  ["under the sea journey of the little mermaid","under the sea - journey of the little mermaid"],
  // Tomorrowland Transit Authority PeopleMover (Magic Kingdom)
  ["peoplemover",                                "tomorrowland transit authority peoplemover"],
  ["tomorrowland transit",                       "tomorrowland transit authority peoplemover"],
  ["tta",                                        "tomorrowland transit authority peoplemover"],
  // Mission: SPACE (EPCOT) — Queue-Times may omit colon
  ["mission space",                              "mission: space"],
  // Journey Into Imagination With Figment (EPCOT)
  ["figment",                                    "journey into imagination with figment"],
  ["journey into imagination",                   "journey into imagination with figment"],
  // Gran Fiesta Tour Starring The Three Caballeros (EPCOT) — subtitle truncation
  ["gran fiesta tour",                           "gran fiesta tour starring the three caballeros"],
  ["three caballeros",                           "gran fiesta tour starring the three caballeros"],
  ["gran fiesta tour starring three caballeros", "gran fiesta tour starring the three caballeros"],
  // Star Tours – The Adventures Continue (Hollywood Studios) — subtitle truncation
  ["star tours",                                 "star tours - the adventures continue"],
  ["star tours the adventures continue",         "star tours - the adventures continue"],
  // Kali River Rapids (Animal Kingdom) — common shortening
  ["kali river",                                 "kali river rapids"],
  // Magic Carpets of Aladdin (Magic Kingdom) — API includes leading "The"
  ["the magic carpets of aladdin",               "magic carpets of aladdin"],
  // Enchanted Tiki Room — Queue-Times uses the "Walt Disney's" possessive name;
  // DWP canonical identity stays "Enchanted Tiki Room" (Phase 12 reclassification
  // from Entertainment preserves the existing identity saved plans resolve to).
  ["walt disney's enchanted tiki room",          "enchanted tiki room"],
  // Walt Disney's Carousel of Progress (Magic Kingdom) — common shortenings
  ["carousel of progress",                       "walt disney's carousel of progress"],
  ["cop",                                        "walt disney's carousel of progress"],
  // Soarin' Across America (EPCOT) — Phase 8.5.1: canonical renamed; "Around the World"
  // kept as alias so Queue-Times entries with the old name still resolve.
  ["soarin' around the world",                   "soarin' across america"],
  ["soarin around the world",                    "soarin' across america"],
  // Walt Disney World Railroad (Magic Kingdom) — Queue-Times exposes each
  // station as its own ride record rather than one attraction. All
  // stations are the same physical ride and the same canonical DWP
  // attraction/land (Main Street, U.S.A.); resolving them to one key lets
  // MULTI_STATION_IDENTITIES_WDW/aggregateStationRecords() (below) combine
  // the simultaneous station records into one authoritative status/wait
  // instead of the app showing a separate card per station.
  // Confirmed provider strings: Main Street, U.S.A. and Fantasyland
  // (Fantasyland station ID 1181, observed live). Frontierland is a real
  // physical station of this ride but its exact current Queue-Times string
  // is unconfirmed — kept defensively since an unused alias key is a no-op
  // if Queue-Times never sends it, and this needs no separate confirmation
  // for correctness: any string reported for a Railroad station that isn't
  // recognized here would surface as an "Unmatched live attraction" dev
  // warning rather than silently misbehave.
  ["walt disney world railroad - main street, u.s.a.", "walt disney world railroad"],
  ["walt disney world railroad - main street usa",      "walt disney world railroad"],
  ["walt disney world railroad - frontierland",         "walt disney world railroad"],
  ["walt disney world railroad - fantasyland",          "walt disney world railroad"],
  // Living with the Land (EPCOT, World Nature) — Queue-Times renames this to
  // "Living with the Land – Glimmering Greenhouses" during the EPCOT
  // International Festival of the Holidays (confirmed via Queue-Times-derived
  // tracker wdwstats.com's "livingwiththelandglimmeringgreenhouses" page).
  // normalizeAttractionName() folds en/em dash to "-", covering both the
  // en-dash and hyphen forms Disney/Queue-Times may use.
  ["living with the land - glimmering greenhouses", "living with the land"],
  // Jungle Cruise (MK, Adventureland) — Queue-Times publishes the holiday
  // overlay "Jingle Cruise" as its own ride row (id 17950; regular row is 134).
  // Same ride, same canonical identity; freshest-row selection picks one.
  ["jingle cruise", "jungle cruise"],
]);

/**
 * DLR-only alias map: normalized-alias → canonical-normalized-mock-name.
 * Same contract as ALIASES_WDW — keys and values in normalizeAttractionName() form.
 */
const ALIASES_DLR = new Map<string, string>([
  // Haunted Mansion (Disneyland Park) — Queue-Times renames this to "Haunted
  // Mansion Holiday" during the seasonal Nightmare Before Christmas overlay
  // (same ride, same canonical DWP identity — never a separate attraction).
  // Not inferred/time-based: either provider name is recognized whenever
  // Queue-Times actually returns it.
  ["haunted mansion holiday",                    "haunted mansion"],
  // "it's a small world" (Disneyland Park) — Queue-Times renames this to
  // "it's a small world" Holiday during the Nov–Jan seasonal overlay.
  // Confirmed via Queue-Times-derived trackers (dlstats.com/dlpstats.com
  // "itsasmallworldholiday"); DLR-only, MK's small world has no overlay.
  // Both a quoted and unquoted key are covered since it's uncertain which
  // exact punctuation Queue-Times' feed uses.
  ["\"it's a small world\" holiday",             "\"it's a small world\""],
  ["it's a small world holiday",                 "\"it's a small world\""],
  // Luigi's Rollickin' Roadsters (DCA, Cars Land) — Queue-Times renames this
  // for the Halloween and Christmas seasonal overlays (confirmed distinct
  // Queue-Times ride IDs; same physical ride, same canonical identity).
  ["luigi's honkin' haul-o-ween",                "luigi's rollickin' roadsters"],
  ["luigi's joy to the whirl",                   "luigi's rollickin' roadsters"],
  // Mater's Junkyard Jamboree (DCA, Cars Land) — same seasonal-overlay
  // pattern as Luigi's above (confirmed distinct Queue-Times ride IDs).
  ["mater's graveyard jambooree",                "mater's junkyard jamboree"],
  ["mater's jingle jamboree",                    "mater's junkyard jamboree"],
  // Space Mountain (Disneyland Park) — Phase 14.10: the limited-run "Hyperspace
  // Mountain" Star Wars overlay is the same physical ride (Disneyland Press Room,
  // 2026 calendar), never a separate identity. Name-based only: no Queue-Times
  // ride id for it is verified, so nothing is registered in attractionVariants.ts.
  // If Queue-Times ever publishes it as a separate SIMULTANEOUS row, register that
  // id as a variant instead of relying on freshest-row dedupe.
  ["hyperspace mountain",                        "space mountain"],
  // The Many Adventures of Winnie the Pooh (Disneyland Park)
  ["winnie the pooh",                            "the many adventures of winnie the pooh"],
  ["pooh",                                       "the many adventures of winnie the pooh"],
  ["many adventures of winnie the pooh",         "the many adventures of winnie the pooh"],
  // "it's a small world" (Disneyland) — mock name has surrounding typographic quotes;
  // Queue-Times omits them. Both sides normalized, value retains the literal " chars.
  ["it's a small world",                         "\"it's a small world\""],
  // Enchanted Tiki Room — Queue-Times uses the "Walt Disney's" possessive name;
  // DWP canonical identity stays "Enchanted Tiki Room" (Phase 12 reclassification
  // from Entertainment preserves the existing identity saved plans resolve to).
  ["walt disney's enchanted tiki room",          "enchanted tiki room"],
  // Soarin' Across America (DCA) — canonical as of July 2026.
  // Queue-Times may still return old names; alias them all to the new canonical.
  ["soarin' over california",                    "soarin' across america"],
  ["soarin over california",                     "soarin' across america"],
  ["soarin' around the world",                   "soarin' across america"],
  ["soarin around the world",                    "soarin' across america"],
]);

/**
 * Returns true if `candidate` is strictly fresher than `current` based on
 * `last_updated`. Used to resolve duplicate provider rows that normalize to
 * the same attraction identity — the freshest timestamp wins.
 *
 * Unparseable/missing timestamps never beat an existing valid one, so a
 * malformed duplicate can't clobber a good record.
 */
function isFresher(candidate: QTRide, current: QTRide): boolean {
  const candidateTime = Date.parse(candidate.last_updated);
  const currentTime = Date.parse(current.last_updated);
  if (Number.isNaN(candidateTime)) return false;
  if (Number.isNaN(currentTime)) return true;
  return candidateTime > currentTime;
}

/**
 * Canonical identities (post-ALIASES_WDW resolution) whose Queue-Times rows
 * are simultaneous ride *stations*, not sequential revisions of one record.
 *
 * Ordinary duplicate handling (liveByName below: freshest `last_updated`
 * row wins, older rows discarded) assumes every row for a given identity is
 * describing the *same* thing at a different point in time — true for a
 * renamed/aliased attraction (e.g. Rock 'n' Roller Coaster's old/new name),
 * where only one literal name is "current" at once. It is wrong here:
 * Walt Disney World Railroad is a single loop with three boarding stations
 * (Main Street, U.S.A.; Frontierland; Fantasyland), and Queue-Times reports
 * each station as its own ride record. Those records can legitimately have
 * different `last_updated` values while all being simultaneously valid —
 * picking only the freshest would let a station that happens to report a
 * moment later, but is itself closed/boarding-only, discard another
 * station's evidence that the ride is actually running.
 *
 * Rows for these identities never enter the freshest-wins loop below.
 * Instead: each row is first resolved to its own physical station via
 * stationIdentity() and deduped against other rows for that SAME station
 * (Queue-Times can report one station twice — e.g. once in `lands[].rides`,
 * once in the top-level `rides` array — and only the freshest revision of
 * a given station may count as its current state); only then are the
 * surviving, per-station-deduped rows combined by aggregateStationRecords()
 * into the canonical result. Ordinary duplicate/revision handling is
 * completely unaffected for every other identity.
 */
const MULTI_STATION_IDENTITIES_WDW = new Set<string>([
  "walt disney world railroad",
]);

/**
 * Combines simultaneous station records for one multi-station identity
 * (see MULTI_STATION_IDENTITIES_WDW) into a single synthesized live record.
 *
 * Status: the attraction is treated as operating if ANY station reports
 * `is_open`. Queue-Times models each physical boarding platform as its own
 * "ride", but the train itself is a single circuit — one open station means
 * trains are running, so a closed station must never force the whole
 * attraction DOWN while another station shows it operating.
 *
 * Wait: the `wait_time` of the freshest OPERATING station (freshest by
 * `last_updated`, via the same isFresher() rule the rest of this module
 * uses for tie-breaking). This is deliberately not min/max/a fixed
 * station's priority — a boarding wait is a live, single-queue number tied
 * to whichever station a rider actually queues at, and the freshest report
 * among the currently-running stations is the most recently observed truth
 * for that queue. When no station is operating, wait is 0/not applicable
 * (the downstream overlay maps `is_open: false` to waitMins: null
 * regardless of this value).
 *
 * last_updated: the freshest OPERATING station's timestamp when the
 * attraction is operating; otherwise the freshest station's timestamp
 * overall, so a fully-down attraction still carries a sensible "last
 * checked" time instead of an arbitrary one.
 *
 * Ties (equal/unparseable timestamps) resolve deterministically to the
 * first station encountered in provider response order — the same
 * first-seen-wins behavior isFresher() already produces for ordinary
 * duplicates.
 */
/**
 * Identifies which physical station a Queue-Times row is reporting on,
 * within one multi-station canonical identity (see
 * MULTI_STATION_IDENTITIES_WDW) — distinct from identifying a *duplicate
 * revision* of that same station. Queue-Times can report the same
 * physical station twice in one payload (e.g. once in `lands[].rides`,
 * once in the top-level `rides` array — see QTResponse's own doc comment
 * on why that top-level array exists), and those duplicate rows must be
 * resolved to one freshest revision *before* aggregateStationRecords()
 * ever treats a row as evidence of a distinct, simultaneously-valid
 * station.
 *
 * Prefers Queue-Times' own stable per-ride `id` — the same identifier
 * `isFresher`'s ordinary duplicate-revision resolution effectively relies
 * on elsewhere in this module (rows for one ride sharing an id/name should
 * collapse to their freshest `last_updated`). Falls back to the row's own
 * normalized station name only when `id` isn't a usable number at
 * runtime (the QTResponse body is `unknown` cast, so a malformed payload
 * can't be ruled out) — deliberately the row's *own* name, never the
 * canonical alias-resolved identity, so two genuinely distinct stations
 * (different ids and different names) are never collapsed together.
 */
function stationIdentity(ride: QTRide): string {
  if (typeof ride.id === "number" && Number.isFinite(ride.id)) {
    return `id:${ride.id}`;
  }
  return `name:${normalizeAttractionName(ride.name)}`;
}

function aggregateStationRecords(stations: QTRide[]): QTRide {
  const operatingStations = stations.filter((s) => s.is_open);
  const pool = operatingStations.length > 0 ? operatingStations : stations;

  let freshest = pool[0];
  for (const candidate of pool.slice(1)) {
    if (isFresher(candidate, freshest)) {
      freshest = candidate;
    }
  }

  return {
    id: freshest.id,
    name: freshest.name,
    is_open: operatingStations.length > 0,
    wait_time: operatingStations.length > 0 ? freshest.wait_time : 0,
    last_updated: freshest.last_updated,
  };
}

function normalizeQueueTimesResponse(
  body: unknown,
  resortId: ResortId,
  parkId: ParkId,
  nowOverride?: Date,
): AttractionWait[] {
  const mockPark = mockAttractionWaits.filter(
    (a) => a.resortId === resortId && a.parkId === parkId,
  );

  // Guard: must be an object with a lands array
  if (
    body === null ||
    typeof body !== "object" ||
    !Array.isArray((body as QTResponse).lands)
  ) {
    return withFallbackDisplayNames(mockPark, resortId, nowOverride);
  }

  const qt = body as QTResponse;

  // Build canonical attraction identity → live ride lookup.
  //
  // Queue-Times can return multiple rows that resolve to the same effective
  // attraction identity — either literal name duplicates, or an old/new
  // alias pair (e.g. a stale row under the old name alongside a fresh row
  // under the current name). Resolving each ride to its canonical identity
  // *before* comparing freshness ensures the freshest row always wins,
  // regardless of which literal name it was published under.
  const aliasMap =
    resortId === "WDW" ? ALIASES_WDW : resortId === "DLR" ? ALIASES_DLR : null;

  const allRides: QTRide[] = qt.lands.flatMap((land) => land.rides ?? []);
  allRides.push(...(qt.rides ?? []));

  const multiStationIdentities = resortId === "WDW" ? MULTI_STATION_IDENTITIES_WDW : null;
  const now = nowOverride ?? new Date();

  // Phase 14.3.1: rows registered as attraction VARIANTS (attractionVariants.ts,
  // keyed by Queue-Times id) are held apart here — per group, per variant, with
  // only same-variant revisions freshness-deduped — and never enter the
  // freshest-wins loop below, so it cannot pick one variant over another.
  // Selection happens after the loop; unregistered rides are unaffected.
  const variantRows = new Map<string, Map<string, QTRide>>();

  // Rides resolving to a multi-station identity are collected separately,
  // keyed first by canonical identity and then by stationIdentity() — the
  // inner map resolves duplicate revisions of the SAME physical station
  // (e.g. a row from `lands[].rides` and a row from the top-level `rides`
  // array both describing Fantasyland) to their freshest revision via the
  // same isFresher() rule used for ordinary duplicates below, so a stale
  // revision can never smuggle a station's outdated state into
  // aggregateStationRecords(). Only after that per-station dedupe does
  // aggregateStationRecords() treat the surviving rows as distinct,
  // simultaneously-valid stations — it never sees raw, unresolved
  // duplicate revisions.
  const stationGroups = new Map<string, Map<string, QTRide>>();

  const liveByName = new Map<string, QTRide>();
  for (const ride of allRides) {
    const registered = findVariantByProviderId(resortId, parkId, ride.id);
    if (registered) {
      let byVariant = variantRows.get(registered.group.canonicalId);
      if (!byVariant) {
        byVariant = new Map<string, QTRide>();
        variantRows.set(registered.group.canonicalId, byVariant);
      }
      const existingVariantRow = byVariant.get(registered.variant.id);
      if (!existingVariantRow || isFresher(ride, existingVariantRow)) {
        byVariant.set(registered.variant.id, ride);
      }
      continue;
    }

    const normName = normalizeAttractionName(ride.name);
    const key = aliasMap?.get(normName) ?? normName;

    if (multiStationIdentities?.has(key)) {
      let stations = stationGroups.get(key);
      if (!stations) {
        stations = new Map<string, QTRide>();
        stationGroups.set(key, stations);
      }
      const stationKey = stationIdentity(ride);
      const existingStation = stations.get(stationKey);
      if (!existingStation || isFresher(ride, existingStation)) {
        stations.set(stationKey, ride);
      }
      continue;
    }

    const existing = liveByName.get(key);
    if (existing && !isFresher(ride, existing)) {
      continue;
    }
    liveByName.set(key, ride);
  }
  for (const [key, stations] of stationGroups) {
    liveByName.set(key, aggregateStationRecords(Array.from(stations.values())));
  }

  // Phase 14.3.1: choose ONE variant row per registered attraction and place
  // it where the canonical row would be, so name/status/wait/timestamp all
  // come from that single record. No usable open variant → the regular row
  // exactly as before (an unregistered same-name row, or nothing → mock fallback).
  const variantMeta = new Map<string, { selectedVariantId?: string; variantWaits: ReturnType<typeof buildVariantWaits> }>();
  for (const [canonicalId, byVariant] of variantRows) {
    const group = findVariantGroup(canonicalId) as AttractionVariantGroup;
    const mockRide = mockPark.find((m) => m.id === canonicalId);
    if (!mockRide) continue;
    const canonicalKey = normalizeAttractionName(mockRide.name);
    const regularVariant = group.variants.find((v) => v.role === "regular")!;
    if (!byVariant.has(regularVariant.id)) {
      const unregisteredRegular = liveByName.get(canonicalKey);
      if (unregisteredRegular) byVariant.set(regularVariant.id, unregisteredRegular);
    }
    const choice = selectVariantRow(group, byVariant, now);
    const chosen = choice?.row ?? byVariant.get(regularVariant.id);
    if (chosen) liveByName.set(canonicalKey, chosen);
    variantMeta.set(canonicalId, {
      selectedVariantId: choice?.variantId ?? (byVariant.has(regularVariant.id) ? regularVariant.id : undefined),
      variantWaits: buildVariantWaits(group, mockRide.name, byVariant, now),
    });
  }

  // Dev-only: warn about live rides that have no mock counterpart.
  // Helps identify attractions we should add or rename in mock.ts.
  if (process.env.NODE_ENV !== "production") {
    const mockNames = new Set(mockPark.map((a) => normalizeAttractionName(a.name)));
    for (const [normLiveName, ride] of liveByName) {
      if (!mockNames.has(normLiveName) && (ride.is_open || ride.wait_time > 0)) {
        console.warn("[LiveWaitApi] Unmatched live attraction:", ride.name);
      }
    }
  }

  // Overlay live values onto mock rides; keep mock where no match exists.
  // Status priority:
  //   1. Planned closure (status enforced) → "CLOSED"; TEMPORARY is labelled `refurbishment` and yields only to
  //      FRESH verified operating evidence; PERMANENT never yields (Phase 14.8B, refurbishmentIntelligence.ts)
  //   2. Planned closure (not enforced)    → fall through to live
  //   3. Live says not open                → "DOWN"   (temporary outage)
  //   4. Live says open                    → "OPERATING" with live wait time
  //
  // "Status enforced" (isClosureStatusEnforced) is deliberately NOT the same
  // check as the Planned Closures UI's active-list presentation
  // (getClosureTiming): a PERMANENT closure ages out of that presentation
  // ~1 year after its closure date, but must keep forcing CLOSED forever —
  // it is never expected to reopen, so it must never fall through to
  // Queue-Times as DOWN/OPERATING just because it's no longer shown in the
  // Planned Closures list.
  const resolved = mockPark.map((mockRide): AttractionWait => {
    const normName = normalizeAttractionName(mockRide.name);
    const closureKey = `${parkId}:${normName}`;
    const live = liveByName.get(normName);

    if (PLANNED_CLOSURES.has(closureKey)) {
      const entry = PLANNED_CLOSURES.get(closureKey);

      // Phase 14.8B: enforcement is unchanged (isClosureStatusEnforced); only the DISPLAY of an enforced
      // closure is refined (refurbishmentIntelligence.ts). PERMANENT is never overridden. A TEMPORARY
      // refurbishment is labelled and yields to FRESH verified operating evidence (early reopening); stale,
      // timestamp-less, wait-0 or missing live rows never override. The maintained record is never modified.
      const display = resolveClosureDisplay(entry, now, live);
      if (display.kind === "permanent_closed") {
        return { ...mockRide, status: "CLOSED", waitMins: null };
      }
      if (display.kind === "refurbishment") {
        return { ...mockRide, status: "CLOSED", waitMins: null, refurbishment: true };
      }
      if (display.kind === "early_reopening" && process.env.NODE_ENV !== "production") {
        console.debug("[closure] early reopening: fresh live operating evidence", { key: closureKey, wait: live?.wait_time });
      }
      // early_reopening / not enforced (UPCOMING, or TEMPORARY past its end date): fall through to live status.
    }

    if (!live) return mockRide; // no match: keep mock values (waitSource "fallback")

    // Ride not operating: explicitly clear wait time so no stale/mock minutes leak.
    // Still a live match (waitSource "live") even though no numeric wait is shown —
    // provenance reflects the match, not the resulting status/wait value.
    if (!live.is_open) {
      return {
        ...mockRide,
        status: "DOWN",
        waitMins: null,
        updatedAt: live.last_updated,
        waitSource: "live",
      };
    }

    // Ride operating: apply live wait time (including a live 0-minute wait).
    return {
      ...mockRide,
      status: "OPERATING",
      waitMins: live.wait_time,
      updatedAt: live.last_updated,
      waitSource: "live",
    };
  });

  // Final safeguard: collapse any resolved attractions that share the same
  // canonical identity (alias-equivalent names) into a single record, keeping
  // whichever has the freshest `updatedAt`. This guarantees the array the UI
  // actually renders and sorts can never contain a stale duplicate, even if
  // some other path were to introduce one upstream of this point.
  const deduped = dedupeByCanonicalIdentity(resolved, aliasMap);

  // Phase 14.3: seasonal DISPLAY name only. Reads the already-selected
  // (freshest) provider row's raw name; never alters status/wait/updatedAt/
  // waitSource or which row was selected, and `name` stays canonical.
  return deduped.map((a) => {
    const named = withSeasonalDisplayName(
      a,
      resortId,
      liveByName.get(normalizeAttractionName(a.name))?.name,
      now,
    );
    const meta = variantMeta.get(a.id);
    return meta && meta.variantWaits.length > 0
      ? { ...named, selectedVariantId: meta.selectedVariantId, variantWaits: meta.variantWaits }
      : named;
  });
}

/**
 * Presentation-only seasonal display name (see seasonalAttractionOverlays.ts).
 * Returns the same object when no overlay applies; otherwise a copy with only
 * `displayName` added — status/wait/updatedAt/waitSource are never touched.
 */
function withSeasonalDisplayName(
  attraction: AttractionWait,
  resortId: ResortId,
  selectedProviderName: string | undefined,
  now: Date,
): AttractionWait {
  const displayName = resolveAttractionDisplayNameAt(
    resortId,
    { canonicalId: attraction.id, selectedProviderName },
    now,
  );
  return displayName ? { ...attraction, displayName } : attraction;
}

/**
 * Mock/fallback rides carry no provider evidence, so only CONFIRMED date
 * windows can name an overlay; unknown/open-ended records stay canonical.
 */
function withFallbackDisplayNames(
  rides: AttractionWait[],
  resortId: ResortId,
  now: Date = new Date(),
): AttractionWait[] {
  return rides.map((a) => withSeasonalDisplayName(a, resortId, undefined, now));
}

/**
 * Collapses attractions that resolve to the same canonical identity
 * (via the resort's alias map, falling back to the normalized name),
 * keeping only the entry with the freshest `updatedAt`. Order of first
 * occurrence is preserved for ties/no-duplicates so existing sort/filter
 * behavior is unaffected.
 */
function dedupeByCanonicalIdentity(
  attractions: AttractionWait[],
  aliasMap: Map<string, string> | null,
): AttractionWait[] {
  const byKey = new Map<string, AttractionWait>();
  const keyOrder: string[] = [];

  for (const attraction of attractions) {
    const normName = normalizeAttractionName(attraction.name);
    const key = aliasMap?.get(normName) ?? normName;
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, attraction);
      keyOrder.push(key);
      continue;
    }

    const existingTime = Date.parse(existing.updatedAt);
    const candidateTime = Date.parse(attraction.updatedAt);
    const candidateIsFresher =
      !Number.isNaN(candidateTime) &&
      (Number.isNaN(existingTime) || candidateTime > existingTime);

    if (candidateIsFresher) {
      byKey.set(key, attraction);
    }
  }

  return keyOrder.map((key) => byKey.get(key)!);
}

/**
 * Phase 14.8D: resolve a Queue-Times ride NAME to its canonical attraction through the SAME maintained path
 * `normalizeQueueTimesResponse` uses (normalizeAttractionName + the resort alias map → mock identity). Null = no
 * canonical match. Pure; used only by the discovery monitor — it adds no aliases and changes no runtime behavior.
 */
export function resolveQueueTimesAttractionIdentity(rawName: string, resortId: ResortId, parkId: ParkId): { canonicalId: string; canonicalName: string } | null {
  const aliasMap = resortId === "WDW" ? ALIASES_WDW : resortId === "DLR" ? ALIASES_DLR : null;
  const norm = normalizeAttractionName(rawName);
  const key = aliasMap?.get(norm) ?? norm;
  const ride = mockAttractionWaits.find((a) => a.resortId === resortId && a.parkId === parkId && normalizeAttractionName(a.name) === key);
  return ride ? { canonicalId: ride.id, canonicalName: ride.name } : null;
}

// ============================================
// FETCH HELPER
// ============================================

async function fetchLiveData(
  resortId: ResortId,
  parkId: ParkId,
): Promise<WaitDataset> {
  const qtParkId = QUEUE_TIMES_PARK_MAP[`${resortId}:${parkId}`];
  if (qtParkId === undefined) {
    throw new Error(`No Queue-Times mapping for ${resortId}:${parkId}`);
  }

  const url = `${API_BASE_URL}/api/waits/queue-times?qtParkId=${qtParkId}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("JSON parse failure");
    }

    const data = normalizeQueueTimesResponse(body, resortId, parkId);
    const lastUpdated = Date.now();
    return { data, dataSource: "live", lastUpdated };
  } finally {
    clearTimeout(timeoutId);
  }
}

// ============================================
// MOCK FALLBACK
// ============================================

/**
 * Phase 14.8B: the maintained-closure presentation for rows that have NO live match (mock/fallback path), so a
 * provider outage or live-disabled mode keeps "Refurbishment" (and forced CLOSED for PERMANENT) instead of
 * a generic mock "Closed". No live evidence exists here, so nothing can override. Same resolver as the live path.
 */
export function applyMaintainedClosureDisplay(rows: AttractionWait[], now: Date = new Date()): AttractionWait[] {
  return rows.map((a) => {
    const entry = PLANNED_CLOSURES.get(`${a.parkId}:${normalizeAttractionName(a.name)}`);
    const display = resolveClosureDisplay(entry, now, undefined);
    if (display.kind === "permanent_closed") return { ...a, status: "CLOSED", waitMins: null };
    if (display.kind === "refurbishment") return { ...a, status: "CLOSED", waitMins: null, refurbishment: true };
    return a;
  });
}

function getMockDataset(resortId: ResortId, parkId: ParkId): WaitDataset {
  return {
    data: applyMaintainedClosureDisplay(withFallbackDisplayNames(
      mockAttractionWaits.filter(
        (a) => a.resortId === resortId && a.parkId === parkId,
      ),
      resortId,
    )),
    dataSource: "mock",
    lastUpdated: null,
  };
}

// ============================================
// PUBLIC API
// ============================================

/**
 * Returns wait time data for the given resort + park.
 *
 * - LIVE_ENABLED = false  → returns mock data immediately (no fetch)
 * - No park mapping       → returns mock data immediately (no fetch)
 * - Cache valid           → returns cached data immediately (no fetch)
 * - Cache stale           → fetches via proxy; on success caches + returns live
 * - Fetch fails           → returns mock data (never throws to caller)
 * - Concurrent calls      → in-flight deduplication (one Promise per key)
 */
export async function getWaitDataset({
  resortId,
  parkId,
}: {
  resortId: ResortId;
  parkId: ParkId;
}): Promise<WaitDataset> {
  // Short-circuit: live API disabled
  if (!LIVE_ENABLED) {
    return getMockDataset(resortId, parkId);
  }

  // Short-circuit: no mapping for this park (returns mock silently)
  if (QUEUE_TIMES_PARK_MAP[`${resortId}:${parkId}`] === undefined) {
    return getMockDataset(resortId, parkId);
  }

  const key = cacheKey(resortId, parkId);
  const now = Date.now();

  // 1. Return valid in-memory cached entry immediately (no fetch)
  const cached = cache.get(key);
  if (cached && now < cached.expiresAt) {
    return {
      data: cached.data,
      dataSource: cached.dataSource,
      lastUpdated: cached.lastUpdated,
    };
  }

  // 2. Deduplicate: return the in-flight Promise if a request is already running
  const existing = inFlight.get(key);
  if (existing) {
    return existing;
  }

  // 3. In-memory miss — try sessionStorage (survives F5 within same tab session).
  const session = readSessionCache(key);
  if (session && now < session.expiresAt) {
    cache.set(key, session); // re-warm in-memory for subsequent calls this session
    return {
      data: session.data,
      dataSource: session.dataSource,
      lastUpdated: session.lastUpdated,
    };
  }

  // 4. sessionStorage miss — try localStorage (survives full browser close/reopen).
  const local = readLocalCache(key);
  if (local && now < local.expiresAt) {
    cache.set(key, local); // re-warm in-memory for subsequent calls this session
    return {
      data: local.data,
      dataSource: local.dataSource,
      lastUpdated: local.lastUpdated,
    };
  }

  // 5. Start a new fetch, register as in-flight
  const request = fetchLiveData(resortId, parkId)
    .then((result) => {
      const entry: CacheEntry = { ...result, expiresAt: now + CACHE_TTL_MS };
      cache.set(key, entry);
      writeSessionCache(key, entry); // survives F5
      writeLocalCache(key, entry);   // survives browser restart
      return result;
    })
    .catch((): WaitDataset => {
      // Any fetch error (network, timeout, non-2xx, parse, no mapping) → mock fallback.
      // Not persisted to sessionStorage: a failed fetch should be retried next page load.
      return getMockDataset(resortId, parkId);
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, request);
  return request;
}

// ============================================
// RESORT-LEVEL HELPERS (used by My Plans)
// ============================================

/**
 * All parks per resort, in display order.
 * Exported so consumers (e.g. My Plans) can iterate parks without
 * duplicating the list.
 */
export const RESORT_PARKS: Record<ResortId, ParkId[]> = {
  DLR: ["disneyland", "dca"],
  WDW: ["mk", "epcot", "hs", "ak"],
};

/**
 * Fetch and merge live wait data for EVERY park in a resort.
 *
 * Uses the same per-park TTL cache as getWaitDataset so concurrent calls
 * (e.g. Wait Times page already loaded one park) share cached results.
 *
 * dataSource is "live" if at least one park returned live data.
 * lastUpdated is the earliest (oldest) timestamp across parks.
 * Falls back transparently to mock if live is disabled or a park fails.
 */
export async function getWaitDatasetForResort(
  resortId: ResortId,
): Promise<WaitDataset> {
  const parks = RESORT_PARKS[resortId];
  const results = await Promise.all(
    parks.map((parkId) => getWaitDataset({ resortId, parkId })),
  );
  const data = results.flatMap((r) => r.data);
  const isLive = results.some((r) => r.dataSource === "live");
  const lastUpdated = results.reduce<number | null>((acc, r) => {
    if (r.lastUpdated == null) return acc;
    return acc == null ? r.lastUpdated : Math.min(acc, r.lastUpdated);
  }, null);
  return { data, dataSource: isLive ? "live" : "mock", lastUpdated };
}

// ============================================
// DEV-ONLY REGRESSION CASES (Queue-Times canonical identity / dedupe)
// ============================================

/**
 * Dev-only wrapper exposing normalizeQueueTimesResponse for manual
 * regression checks (see DEV_QUEUE_TIMES_DEDUPE_CASES below). Not used by
 * any production code path.
 */
export function devNormalizeQueueTimesResponse(
  body: unknown,
  resortId: ResortId,
  parkId: ParkId,
  now?: Date,
): AttractionWait[] {
  return normalizeQueueTimesResponse(body, resortId, parkId, now);
}

/** Dev-only: the mock/fallback dataset exactly as getWaitDataset() falls back to it. */
export function devGetMockDataset(
  resortId: ResortId,
  parkId: ParkId,
  now?: Date,
): AttractionWait[] {
  return now
    ? applyMaintainedClosureDisplay(withFallbackDisplayNames(
        mockAttractionWaits.filter((a) => a.resortId === resortId && a.parkId === parkId),
        resortId,
        now,
      ), now)
    : getMockDataset(resortId, parkId).data;
}

/** Builds a minimal Queue-Times ride record for DEV case construction. */
function devQTRide(
  id: number,
  name: string,
  isOpen: boolean,
  waitTime: number,
  lastUpdated: string,
): QTRide {
  return { id, name, is_open: isOpen, wait_time: waitTime, last_updated: lastUpdated };
}

/**
 * Regression cases for Queue-Times canonical identity / dedupe / station
 * aggregation handling — in particular Walt Disney World Railroad, which
 * Queue-Times exposes as one ride record per station (Main Street, U.S.A.;
 * Frontierland; Fantasyland) instead of one attraction — plus wait-value
 * provenance (`waitSource`), so a card can be told apart from the ground
 * truth it actually came from rather than inferred from its status/wait.
 * Mirrors the DEV_PLAN_ALIAS_CASES / DEV_CLOSURE_TIMING_CASES convention
 * (plansMatching.ts, plannedClosures.ts) — not wired into CI (no test
 * runner in this repo), run manually from Node:
 *
 *   import { DEV_QUEUE_TIMES_DEDUPE_CASES, devNormalizeQueueTimesResponse } from "@/lib/liveWaitApi";
 *   for (const c of DEV_QUEUE_TIMES_DEDUPE_CASES) {
 *     const result = devNormalizeQueueTimesResponse(c.body, c.resortId, c.parkId, c.now);
 *     const failure = c.check(result);
 *     console.log(failure ? `✗ FAIL ${c.description}: ${failure}` : `✓ ${c.description}`);
 *   }
 */
export const DEV_QUEUE_TIMES_DEDUPE_CASES: Array<{
  description: string;
  resortId: ResortId;
  parkId: ParkId;
  body: unknown;
  /** Fixed "now" for date-dependent cases (pass to devNormalizeQueueTimesResponse). */
  now?: Date;
  /** Returns null on pass, or a failure message. */
  check: (result: AttractionWait[]) => string | null;
}> = [
  {
    description: "Main Street, U.S.A. Railroad variant resolves to canonical attraction (live, positive wait)",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 1,
          name: "Main Street, U.S.A.",
          rides: [
            devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", true, 10, "2026-01-01T12:00:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      const railroad = matches[0];
      if (railroad.status !== "OPERATING" || railroad.waitMins !== 10) {
        return `expected OPERATING/10, got ${railroad.status}/${railroad.waitMins}`;
      }
      if (railroad.land !== "Main Street, U.S.A.") return `expected canonical land, got ${railroad.land}`;
      if (railroad.waitSource !== "live") return `expected waitSource "live", got ${railroad.waitSource}`;
      return null;
    },
  },
  {
    description: "Fantasyland Railroad variant (provider ID 1181) resolves to same canonical attraction (live, DOWN)",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 2,
          name: "Fantasyland",
          rides: [
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:00:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      const railroad = matches[0];
      if (railroad.land !== "Main Street, U.S.A.") return `expected canonical land, got ${railroad.land}`;
      // Closed live station: no numeric wait shown, but still a live match —
      // status/waitMins must never make a live record look like fallback.
      if (railroad.status !== "DOWN" || railroad.waitMins !== null) {
        return `expected DOWN/null, got ${railroad.status}/${railroad.waitMins}`;
      }
      if (railroad.waitSource !== "live") return `expected waitSource "live", got ${railroad.waitSource}`;
      return null;
    },
  },
  {
    description: "Frontierland Railroad variant resolves to same canonical attraction",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 3,
          name: "Frontierland",
          rides: [
            devQTRide(1182, "Walt Disney World Railroad - Frontierland", false, 0, "2026-01-01T12:00:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      if (matches[0].land !== "Main Street, U.S.A.") return `expected canonical land, got ${matches[0].land}`;
      if (matches[0].waitSource !== "live") return `expected waitSource "live", got ${matches[0].waitSource}`;
      return null;
    },
  },
  {
    description:
      "Codex P2: an OLDER operating station must not be discarded by a NEWER closed station (station aggregation, not freshest-wins)",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        // Main Street: operating, 10 min, OLDER timestamp.
        { id: 1, name: "Main Street, U.S.A.", rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", true, 10, "2026-01-01T12:00:00Z")] },
        // Fantasyland: closed, NEWER timestamp — must not win outright.
        { id: 2, name: "Fantasyland", rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:05:00Z")] },
        // Frontierland: also closed, timestamp in between.
        { id: 3, name: "Frontierland", rides: [devQTRide(1182, "Walt Disney World Railroad - Frontierland", false, 0, "2026-01-01T12:02:00Z")] },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      // Any station open → the ride is running. Wait comes from the (only)
      // operating station, not from whichever station reported last.
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 10) {
        return `expected OPERATING/10 (Main Street, the only open station) to win, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      if (matches[0].waitSource !== "live") return `expected waitSource "live", got ${matches[0].waitSource}`;
      return null;
    },
  },
  {
    description: "All Railroad stations closed → aggregate DOWN, not OPERATING",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        { id: 1, name: "Main Street, U.S.A.", rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", false, 0, "2026-01-01T12:00:00Z")] },
        { id: 2, name: "Fantasyland", rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:05:00Z")] },
        { id: 3, name: "Frontierland", rides: [devQTRide(1182, "Walt Disney World Railroad - Frontierland", false, 0, "2026-01-01T12:02:00Z")] },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      if (matches[0].status !== "DOWN" || matches[0].waitMins !== null) {
        return `expected DOWN/null, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      if (matches[0].waitSource !== "live") return `expected waitSource "live", got ${matches[0].waitSource}`;
      return null;
    },
  },
  {
    description:
      "Multiple operating Railroad stations with differing waits/timestamps → freshest OPERATING station's wait wins",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        // Main Street: operating, older timestamp.
        { id: 1, name: "Main Street, U.S.A.", rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", true, 10, "2026-01-01T12:00:00Z")] },
        // Fantasyland: also operating, NEWER timestamp, different wait — this should win.
        { id: 2, name: "Fantasyland", rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 25, "2026-01-01T12:07:00Z")] },
        // Frontierland: closed — excluded from the operating-station pool entirely.
        { id: 3, name: "Frontierland", rides: [devQTRide(1182, "Walt Disney World Railroad - Frontierland", false, 0, "2026-01-01T12:09:00Z")] },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 25) {
        return `expected OPERATING/25 (freshest operating station, Fantasyland) to win, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description: "Equal/unparseable timestamps across station variants stay deterministic (first-seen wins)",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        { id: 1, name: "Main Street, U.S.A.", rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", true, 10, "not-a-timestamp")] },
        { id: 2, name: "Fantasyland", rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 25, "not-a-timestamp")] },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      // Neither timestamp parses, so isFresher() never lets the second
      // operating station displace the first — Main Street (seen first,
      // and itself operating) must win, deterministically.
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 10) {
        return `expected first-seen (Main Street, OPERATING/10) to win, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description:
      "Codex P2 follow-up: same station (Fantasyland, id 1181) OLDER revision OPEN + NEWER revision CLOSED → freshest revision (CLOSED) wins before aggregation",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 2,
          name: "Fantasyland",
          rides: [
            // Older revision: OPEN. Must not survive station-revision dedupe.
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 15, "2026-01-01T12:00:00Z"),
            // Newer revision of the SAME station (same id): CLOSED.
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:05:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      // Only one physical station present (Fantasyland). If the stale OPEN
      // revision incorrectly survived alongside the fresh CLOSED one,
      // aggregateStationRecords() would see 2 "stations" and wrongly report
      // OPERATING from the stale row.
      if (matches[0].status !== "DOWN" || matches[0].waitMins !== null) {
        return `expected DOWN/null (freshest CLOSED revision), got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description:
      "Codex P2 follow-up: same station (Fantasyland, id 1181) OLDER revision CLOSED + NEWER revision OPEN → freshest revision (OPEN) wins",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 2,
          name: "Fantasyland",
          rides: [
            // Older revision: CLOSED.
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:00:00Z"),
            // Newer revision of the SAME station (same id): OPEN.
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 20, "2026-01-01T12:05:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 20) {
        return `expected OPERATING/20 (freshest OPEN revision), got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description:
      "Codex P2 follow-up: duplicate revisions of one station plus a distinct operating station — the distinct station still participates",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 2,
          name: "Fantasyland",
          rides: [
            // Two revisions of the SAME station (id 1181) — both resolve
            // CLOSED after dedupe (freshest of the two wins).
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 15, "2026-01-01T12:00:00Z"),
            devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:05:00Z"),
          ],
        },
        {
          id: 1,
          name: "Main Street, U.S.A.",
          // A genuinely DISTINCT station (different id, different name) —
          // must still be counted in the aggregation pool despite
          // Fantasyland contributing 2 raw rows for 1 station.
          rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", true, 8, "2026-01-01T12:02:00Z")],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      // Fantasyland resolves CLOSED; Main Street is the only operating
      // station and must win — proving it wasn't lost/miscounted just
      // because Fantasyland supplied 2 raw rows for what is still 1 station.
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 8) {
        return `expected OPERATING/8 (Main Street, the only operating station) to win, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description:
      "Codex P2 follow-up: same station duplicated across lands[].rides AND the top-level rides array → freshest revision wins",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        {
          id: 2,
          name: "Fantasyland",
          // Older revision of Fantasyland (id 1181), nested under its land — OPEN.
          rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 12, "2026-01-01T12:00:00Z")],
        },
      ],
      // Newer revision of the SAME station (same id 1181), reported at the
      // top level instead (QTResponse's own doc comment: Queue-Times uses
      // this for rides not yet assigned to a land) — CLOSED. This is the
      // exact shape Codex P2 flagged: both rows could previously reach
      // aggregateStationRecords() as if they were 2 different stations.
      rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", false, 0, "2026-01-01T12:06:00Z")],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      if (matches[0].status !== "DOWN" || matches[0].waitMins !== null) {
        return `expected DOWN/null (top-level revision is freshest and CLOSED), got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description: "Codex P2 follow-up: distinct Railroad stations are never deduped together into one station",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        // Main Street: CLOSED, and reported LAST/newest — if station
        // identity were mistakenly based on the shared canonical key
        // rather than each row's own station, this closed row would
        // overwrite Fantasyland's entry entirely (same fake "station"),
        // leaving no evidence the ride is actually running.
        { id: 2, name: "Fantasyland", rides: [devQTRide(1181, "Walt Disney World Railroad - Fantasyland", true, 18, "2026-01-01T12:00:00Z")] },
        { id: 1, name: "Main Street, U.S.A.", rides: [devQTRide(1180, "Walt Disney World Railroad - Main Street, U.S.A.", false, 0, "2026-01-01T12:10:00Z")] },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "mk-wdw-railroad");
      if (matches.length !== 1) return `expected exactly 1 railroad card, got ${matches.length}`;
      // Fantasyland (id 1181) and Main Street (id 1180) are distinct
      // stations and must both remain visible to aggregation — Fantasyland
      // operating must still win even though Main Street's closed row is
      // both different-id AND chronologically last.
      if (matches[0].status !== "OPERATING" || matches[0].waitMins !== 18) {
        return `expected OPERATING/18 (Fantasyland, still a distinct operating station) to win, got ${matches[0].status}/${matches[0].waitMins}`;
      }
      return null;
    },
  },
  {
    description: "Unrelated existing alias dedupe (Rock 'n' Roller Coaster old/new name) is unchanged — freshest wins, not aggregated",
    resortId: "WDW",
    parkId: "hs",
    body: {
      lands: [
        {
          id: 1,
          name: "Sunset Boulevard",
          rides: [
            devQTRide(200, "Rock 'n' Roller Coaster Starring Aerosmith", true, 20, "2026-01-01T12:00:00Z"),
            devQTRide(201, "Rock 'n' Roller Coaster Starring The Muppets", true, 35, "2026-01-01T12:10:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const matches = result.filter((a) => a.id === "hs-rock-n-roller-coaster");
      if (matches.length !== 1) return `expected exactly 1 Rock 'n' Roller card, got ${matches.length}`;
      if (matches[0].waitMins !== 35) return `expected freshest (Muppets, 35) to win, got ${matches[0].waitMins}`;
      if (matches[0].waitSource !== "live") return `expected waitSource "live", got ${matches[0].waitSource}`;
      return null;
    },
  },
  // ---- Wait provenance (waitSource) cases ----
  {
    description: "Provenance: unmatched attraction with no live row keeps mock wait, marked fallback",
    resortId: "WDW",
    parkId: "mk",
    // No ride in this payload matches any mock MK attraction by name/alias.
    body: { lands: [{ id: 1, name: "Main Street, U.S.A.", rides: [] }] },
    check: (result) => {
      const junglecruise = result.find((a) => a.id === "mk-jungle-cruise");
      if (!junglecruise) return "expected mk-jungle-cruise in mock MK park data";
      if (junglecruise.waitSource !== "fallback") {
        return `expected waitSource "fallback" for an unmatched attraction, got ${junglecruise.waitSource}`;
      }
      if (junglecruise.waitMins == null) return "expected a numeric mock fallback wait to be displayed";
      return null;
    },
  },
  {
    description: "Provenance: live 0-minute wait is NOT marked fallback",
    resortId: "WDW",
    parkId: "mk",
    body: {
      lands: [
        { id: 1, name: "Adventureland", rides: [devQTRide(300, "Jungle Cruise", true, 0, "2026-01-01T12:00:00Z")] },
      ],
    },
    check: (result) => {
      const junglecruise = result.find((a) => a.id === "mk-jungle-cruise");
      if (!junglecruise) return "expected mk-jungle-cruise in mock MK park data";
      if (junglecruise.status !== "OPERATING" || junglecruise.waitMins !== 0) {
        return `expected OPERATING/0, got ${junglecruise.status}/${junglecruise.waitMins}`;
      }
      if (junglecruise.waitSource !== "live") {
        return `expected waitSource "live" for a live 0-minute wait, got ${junglecruise.waitSource}`;
      }
      return null;
    },
  },
  {
    description: "Provenance: aliased live record (Expedition Everest subtitle) remains live, not fallback",
    resortId: "WDW",
    parkId: "ak",
    body: {
      lands: [
        {
          id: 1,
          name: "Discovery Island",
          rides: [
            devQTRide(400, "Expedition Everest - Legend of the Forbidden Mountain", true, 45, "2026-01-01T12:00:00Z"),
          ],
        },
      ],
    },
    check: (result) => {
      const everest = result.find((a) => a.id === "ak-expedition-everest");
      if (!everest) return "expected ak-expedition-everest in mock AK park data";
      if (everest.waitMins !== 45) return `expected live wait 45, got ${everest.waitMins}`;
      if (everest.waitSource !== "live") return `expected waitSource "live", got ${everest.waitSource}`;
      return null;
    },
  },
];

const DEV_PHASE12_ATTRACTIONS: Array<{ resortId: ResortId; parkId: ParkId; id: string; qtName: string; land: string }> = [
  { resortId: "WDW", parkId: "mk", id: "mk-hall-of-presidents", qtName: "The Hall of Presidents", land: "Liberty Square" },
  { resortId: "WDW", parkId: "mk", id: "mk-enchanted-tales-with-belle", qtName: "Enchanted Tales with Belle", land: "Fantasyland" },
  { resortId: "WDW", parkId: "mk", id: "mk-enchanted-tiki-room", qtName: "Walt Disney's Enchanted Tiki Room", land: "Adventureland" },
  { resortId: "DLR", parkId: "disneyland", id: "dl-enchanted-tiki-room", qtName: "Walt Disney's Enchanted Tiki Room", land: "Adventureland" },
  { resortId: "WDW", parkId: "mk", id: "mk-country-bear-musical-jamboree", qtName: "Country Bear Musical Jamboree", land: "Frontierland" },
  { resortId: "WDW", parkId: "mk", id: "mk-mickeys-philharmagic", qtName: "Mickey's PhilharMagic", land: "Fantasyland" },
  { resortId: "WDW", parkId: "epcot", id: "epcot-turtle-talk-with-crush", qtName: "Turtle Talk With Crush", land: "World Nature" },
  { resortId: "DLR", parkId: "dca", id: "dca-turtle-talk-with-crush", qtName: "Turtle Talk with Crush", land: "Hollywood Land" },
  // Dec 2026: Queue-Times park 8 ride 14943 (observed 2026-12-07, open, wait 15, Discovery Island).
  { resortId: "WDW", parkId: "ak", id: "ak-zootopia-better-zoogether", qtName: "Zootopia: Better Zoogether!", land: "Discovery Island" },
];

// Phase 12 taxonomy cleanup: each reclassified/added attraction resolves to
// exactly one canonical card as a live Queue-Times match (provider names as
// observed 2026-09-30).
DEV_QUEUE_TIMES_DEDUPE_CASES.push(
  ...DEV_PHASE12_ATTRACTIONS.map((c) => ({
    description: `Phase 12 attraction ${c.id} resolves live from Queue-Times "${c.qtName}"`,
    resortId: c.resortId,
    parkId: c.parkId,
    body: { lands: [{ id: 1, name: c.land, rides: [devQTRide(9000, c.qtName, true, 25, "2026-01-01T12:00:00Z")] }] },
    check: (result: AttractionWait[]): string | null => {
      const matches = result.filter((a) => a.id === c.id);
      if (matches.length !== 1) return `expected exactly 1 card, got ${matches.length}`;
      if (matches[0].waitSource !== "live") return `expected waitSource "live", got ${matches[0].waitSource}`;
      if (matches[0].waitMins !== 25) return `expected live wait 25, got ${matches[0].waitMins}`;
      if (matches[0].land !== c.land) return `expected land ${c.land}, got ${matches[0].land}`;
      return null;
    },
  })),
);

// Phase 14.3: seasonal overlay DISPLAY names. Each case pins `now` and checks
// the display name AND that status/wait/updatedAt/waitSource and card count
// are exactly what the canonical (non-overlay) path produces.
const DEV_OVERLAY_T0 = "2026-11-20T12:00:00Z";
const DEV_OVERLAY_T1 = "2026-11-20T12:05:00Z";
const devOverlayBody = (land: string, ...rides: QTRide[]) => ({ lands: [{ id: 1, name: land, rides }] });
const devOverlayCheck = (
  id: string,
  expect: { displayName: string | undefined; status: AttractionWait["status"]; waitMins: number | null; updatedAt: string },
) => (result: AttractionWait[]): string | null => {
  const matches = result.filter((a) => a.id === id);
  if (matches.length !== 1) return `expected exactly 1 card, got ${matches.length}`;
  const a = matches[0];
  if (a.displayName !== expect.displayName) return `expected displayName ${expect.displayName}, got ${a.displayName}`;
  if (a.status !== expect.status || a.waitMins !== expect.waitMins) return `expected ${expect.status}/${expect.waitMins}, got ${a.status}/${a.waitMins}`;
  if (a.updatedAt !== expect.updatedAt) return `expected updatedAt ${expect.updatedAt}, got ${a.updatedAt}`;
  if (a.waitSource !== "live") return `expected waitSource "live", got ${a.waitSource}`;
  if (a.name !== mockAttractionWaits.find((m) => m.id === id)?.name) return `canonical name changed: ${a.name}`;
  return null;
};

DEV_QUEUE_TIMES_DEDUPE_CASES.push(
  {
    description: "Overlay: small world Holiday provider row after confirmed start shows overlay name; canonical name and live wait unchanged",
    resortId: "DLR", parkId: "disneyland", now: new Date(DEV_OVERLAY_T0),
    body: devOverlayBody("Fantasyland", devQTRide(307, "\"it's a small world\" Holiday", true, 35, DEV_OVERLAY_T0)),
    check: devOverlayCheck("dl-its-a-small-world", { displayName: "\"it's a small world\" Holiday", status: "OPERATING", waitMins: 35, updatedAt: DEV_OVERLAY_T0 }),
  },
  {
    description: "Overlay: provider switches back to canonical small world name after start (unknown end) → canonical display",
    resortId: "DLR", parkId: "disneyland", now: new Date(DEV_OVERLAY_T0),
    body: devOverlayBody("Fantasyland", devQTRide(307, "\"it's a small world\"", true, 35, DEV_OVERLAY_T0)),
    check: devOverlayCheck("dl-its-a-small-world", { displayName: undefined, status: "OPERATING", waitMins: 35, updatedAt: DEV_OVERLAY_T0 }),
  },
  {
    description: "Overlay: small world Holiday provider row BEFORE confirmed start → canonical display, status still live",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-11-12T20:00:00Z"),
    body: devOverlayBody("Fantasyland", devQTRide(307, "\"it's a small world\" Holiday", false, 0, "2026-11-12T20:00:00Z")),
    check: devOverlayCheck("dl-its-a-small-world", { displayName: undefined, status: "DOWN", waitMins: null, updatedAt: "2026-11-12T20:00:00Z" }),
  },
  {
    description: "Overlay: Luigi's Haul-O-Ween row after confirmed end (2026-11-01) → canonical display; one card; live closed status preserved",
    resortId: "DLR", parkId: "dca", now: new Date("2026-11-01T20:00:00Z"),
    body: devOverlayBody("Cars Land", devQTRide(2608, "Luigi's Honkin' Haul-O-Ween", false, 0, "2026-11-01T20:00:00Z")),
    check: devOverlayCheck("dca-luigis", { displayName: undefined, status: "DOWN", waitMins: null, updatedAt: "2026-11-01T20:00:00Z" }),
  },
  {
    description: "Overlay: inside confirmed window the overlay name shows even when Queue-Times still sends the regular name",
    resortId: "DLR", parkId: "dca", now: new Date("2026-09-15T20:00:00Z"),
    body: devOverlayBody("Cars Land", devQTRide(295, "Luigi's Rollickin' Roadsters", true, 20, "2026-09-15T20:00:00Z")),
    check: devOverlayCheck("dca-luigis", { displayName: "Luigi's Honkin' Haul-O-Ween", status: "OPERATING", waitMins: 20, updatedAt: "2026-09-15T20:00:00Z" }),
  },
  {
    description: "Overlay: regular + overlay rows both present — freshest row still supplies wait/status; display name per rules; no duplicate card",
    resortId: "DLR", parkId: "dca", now: new Date("2026-09-15T20:00:00Z"),
    body: {
      lands: [{ id: 1, name: "Cars Land", rides: [
        devQTRide(295, "Luigi's Rollickin' Roadsters", true, 45, "2026-09-15T19:00:00Z"),
        devQTRide(2608, "Luigi's Honkin' Haul-O-Ween", true, 10, "2026-09-15T20:00:00Z"),
      ] }],
    },
    check: devOverlayCheck("dca-luigis", { displayName: "Luigi's Honkin' Haul-O-Ween", status: "OPERATING", waitMins: 10, updatedAt: "2026-09-15T20:00:00Z" }),
  },
  {
    description: "Overlay: both rows, stale overlay row + fresher regular row → fresher row's wait/status kept (selection unchanged); open-ended Mater's Jingle follows that row",
    resortId: "DLR", parkId: "dca", now: new Date(DEV_OVERLAY_T1),
    body: {
      lands: [{ id: 1, name: "Cars Land", rides: [
        devQTRide(4724, "Mater's Jingle Jamboree", true, 5, DEV_OVERLAY_T0),
        devQTRide(296, "Mater's Junkyard Jamboree", true, 15, DEV_OVERLAY_T1),
      ] }],
    },
    check: devOverlayCheck("dca-maters", { displayName: undefined, status: "OPERATING", waitMins: 15, updatedAt: DEV_OVERLAY_T1 }),
  },
  {
    description: "Overlay: Living with the Land + Glimmering Greenhouses rows inside confirmed window → one card, overlay name, wait from freshest row",
    resortId: "WDW", parkId: "epcot", now: new Date("2026-12-01T12:05:00Z"),
    body: {
      lands: [{ id: 1, name: "World Nature", rides: [
        devQTRide(156, "Living with the Land", true, 5, "2026-12-01T12:00:00Z"),
        devQTRide(17914, "Living with the Land – Glimmering Greenhouses", true, 12, "2026-12-01T12:05:00Z"),
      ] }],
    },
    check: devOverlayCheck("epcot-living-with-the-land", { displayName: "Living with the Land – Glimmering Greenhouses", status: "OPERATING", waitMins: 12, updatedAt: "2026-12-01T12:05:00Z" }),
  },
  {
    description: "Overlay: Glimmering Greenhouses row after confirmed end (2026-12-31) → canonical display, one card, live wait kept",
    resortId: "WDW", parkId: "epcot", now: new Date("2026-12-31T18:00:00Z"),
    body: devOverlayBody("World Nature", devQTRide(17914, "Living with the Land – Glimmering Greenhouses", true, 12, "2026-12-31T18:00:00Z")),
    check: devOverlayCheck("epcot-living-with-the-land", { displayName: undefined, status: "OPERATING", waitMins: 12, updatedAt: "2026-12-31T18:00:00Z" }),
  },
  {
    description: "Overlay: Jungle Cruise 134 + Jingle Cruise 17950 inside window → one MK card, overlay name, wait/status from freshest row",
    resortId: "WDW", parkId: "mk", now: new Date("2026-11-20T12:05:00Z"),
    body: devOverlayBody("Adventureland",
      devQTRide(134, "Jungle Cruise", true, 5, "2026-11-20T12:00:00Z"),
      devQTRide(17950, "Jingle Cruise", true, 25, "2026-11-20T12:05:00Z")),
    check: devOverlayCheck("mk-jungle-cruise", { displayName: "Jingle Cruise", status: "OPERATING", waitMins: 25, updatedAt: "2026-11-20T12:05:00Z" }),
  },
  {
    description: "Overlay: Jingle Cruise window, stale 17950 + fresher regular 134 → fresher row's wait kept, overlay name still shown",
    resortId: "WDW", parkId: "mk", now: new Date("2026-11-20T12:05:00Z"),
    body: devOverlayBody("Adventureland",
      devQTRide(17950, "Jingle Cruise", true, 25, "2026-11-20T12:00:00Z"),
      devQTRide(134, "Jungle Cruise", true, 10, "2026-11-20T12:05:00Z")),
    check: devOverlayCheck("mk-jungle-cruise", { displayName: "Jingle Cruise", status: "OPERATING", waitMins: 10, updatedAt: "2026-11-20T12:05:00Z" }),
  },
  {
    description: "Overlay: stale Jingle Cruise row after confirmed end (2027-01-05) → canonical display, one card",
    resortId: "WDW", parkId: "mk", now: new Date("2027-01-05T18:00:00Z"),
    body: devOverlayBody("Adventureland", devQTRide(17950, "Jingle Cruise", true, 25, "2027-01-05T18:00:00Z")),
    check: devOverlayCheck("mk-jungle-cruise", { displayName: undefined, status: "OPERATING", waitMins: 25, updatedAt: "2027-01-05T18:00:00Z" }),
  },
  {
    description: "Overlay: Haunted Mansion Holiday provider row after its confirmed start (open end) → overlay (status/wait from the same row)",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-10-30T18:20:39Z"),
    body: devOverlayBody("New Orleans Square", devQTRide(325, "Haunted Mansion Holiday", true, 50, "2026-10-30T18:20:39.000Z")),
    check: devOverlayCheck("dl-haunted-mansion", { displayName: "Haunted Mansion Holiday", status: "OPERATING", waitMins: 50, updatedAt: "2026-10-30T18:20:39.000Z" }),
  },
  {
    description: "Overlay: Guardians Monsters After Dark row is NOT aliased — Mission: BREAKOUT! wait/status unaffected and never date-renamed",
    resortId: "DLR", parkId: "dca", now: new Date("2026-10-30T18:20:39Z"),
    body: devOverlayBody("Avengers Campus",
      devQTRide(329, "Guardians of the Galaxy - Mission: BREAKOUT!", true, 60, "2026-10-30T18:20:39.000Z"),
      devQTRide(5146, "Guardians of the Galaxy - Monsters After Dark", false, 0, "2026-10-31T18:20:39.000Z"),
    ),
    check: devOverlayCheck("dca-guardians", { displayName: undefined, status: "OPERATING", waitMins: 60, updatedAt: "2026-10-30T18:20:39.000Z" }),
  },
);

// Phase 14.3 fallback correction: mock/fallback datasets (live disabled,
// unmapped park, fetch failure, or an unusable response body) still get
// CONFIRMED-window overlay names, and nothing else changes.
export const DEV_OVERLAY_FALLBACK_CASES: Array<{
  description: string;
  check: () => string | null;
}> = [
  {
    description: "Fallback: inside Luigi's confirmed Halloween window → overlay displayName; canonical name/status/wait/source untouched",
    check: () => {
      const result = devGetMockDataset("DLR", "dca", new Date("2026-09-15T20:00:00Z"));
      const base = mockAttractionWaits.find((m) => m.id === "dca-luigis")!;
      const a = result.find((r) => r.id === "dca-luigis");
      if (!a) return "card missing";
      if (a.displayName !== "Luigi's Honkin' Haul-O-Ween") return `displayName ${a.displayName}`;
      if (a.name !== base.name || a.status !== base.status || a.waitMins !== base.waitMins || a.updatedAt !== base.updatedAt || a.waitSource !== "fallback") return "canonical fields changed";
      if (new Set(result.map((r) => r.id)).size !== result.length) return "duplicate ids";
      if (result.length !== mockAttractionWaits.filter((m) => m.resortId === "DLR" && m.parkId === "dca").length) return "card count changed";
      return null;
    },
  },
  {
    description: "Fallback: Mater's too, and both rows are one card each",
    check: () => {
      const result = devGetMockDataset("DLR", "dca", new Date("2026-10-31T20:00:00Z"));
      const m = result.filter((r) => r.id === "dca-maters");
      return m.length === 1 && m[0].displayName === "Mater's Graveyard JamBOOree" ? null : "Mater's overlay missing or duplicated";
    },
  },
  {
    description: "Fallback: before start and after end of confirmed window → canonical (no displayName)",
    check: () => {
      for (const iso of ["2026-08-20T20:00:00Z", "2026-11-01T20:00:00Z"]) {
        const a = devGetMockDataset("DLR", "dca", new Date(iso)).find((r) => r.id === "dca-luigis");
        if (!a || a.displayName !== undefined) return `unexpected displayName at ${iso}`;
      }
      return null;
    },
  },
  {
    description: "Fallback: unknown/open-ended overlays (HMH, small world, Greenhouses, Guardians) stay canonical without provider evidence",
    check: () => {
      const at = new Date("2026-11-20T20:00:00Z");
      const rows = [
        ...devGetMockDataset("DLR", "disneyland", at),
        ...devGetMockDataset("WDW", "epcot", at),
        ...devGetMockDataset("DLR", "dca", at),
      ];
      const withName = rows.filter((r) => r.displayName !== undefined).map((r) => r.id);
      return withName.length === 0 ? null : `unexpected displayName on ${withName.join(",")}`;
    },
  },
  {
    description: "Fallback: unusable Queue-Times body uses the same fallback path (overlay inside window, mock values kept)",
    check: () => {
      const result = devNormalizeQueueTimesResponse({ nope: true }, "DLR", "dca", new Date("2026-09-15T20:00:00Z"));
      const a = result.find((r) => r.id === "dca-luigis");
      const base = mockAttractionWaits.find((m) => m.id === "dca-luigis")!;
      if (!a || a.displayName !== "Luigi's Honkin' Haul-O-Ween") return "overlay missing";
      return a.status === base.status && a.waitMins === base.waitMins && a.waitSource === "fallback" ? null : "mock values changed";
    },
  },
  {
    description: "Fallback: default-clock getMockDataset path returns the same card set as mock (no new/removed identities)",
    check: () => {
      const a = devGetMockDataset("DLR", "dca");
      const b = mockAttractionWaits.filter((m) => m.resortId === "DLR" && m.parkId === "dca");
      return a.map((r) => r.id).join() === b.map((r) => r.id).join() ? null : "identity set changed";
    },
  },
];

// Phase 14.3.1: attraction variant handling (attractionVariants.ts). Pure
// normalization cases — each pins `now` and builds Queue-Times bodies with the
// real provider ids (329 = Mission: BREAKOUT!, 5146 = Monsters After Dark).
// Run via `runDevVariantNormalizationCases()` (returns failing descriptions).
const DEV_VAR_NOW = new Date("2026-10-30T04:00:00Z");
const devVarTs = (minsAgo: number) => new Date(DEV_VAR_NOW.getTime() - minsAgo * 60_000).toISOString();
const DEV_BREAKOUT = "Guardians of the Galaxy - Mission: BREAKOUT!";
const DEV_MONSTERS = "Guardians of the Galaxy - Monsters After Dark";
const DEV_MONSTERS_DISPLAY = "Guardians of the Galaxy – Monsters After Dark";
const DEV_VAR_DEC = new Date("2026-12-02T20:00:00Z"); // outside Halloween Time dates
const devVarDecTs = (minsAgo: number) => new Date(DEV_VAR_DEC.getTime() - minsAgo * 60_000).toISOString();
const devVarBody = (...rides: QTRide[]) => devOverlayBody("Avengers Campus", ...rides);
const devVarCheck = (
  expect: { displayName: string | undefined; status: AttractionWait["status"]; waitMins: number | null; updatedAt: string; selected?: string | undefined },
) => (result: AttractionWait[]): string | null => {
  const g = result.filter((a) => a.id === "dca-guardians");
  if (g.length !== 1) return `expected exactly 1 Guardians card, got ${g.length}`;
  const a = g[0];
  if (a.name !== "Guardians of the Galaxy – Mission: BREAKOUT!") return `canonical name changed: ${a.name}`;
  if (a.displayName !== expect.displayName) return `expected displayName ${expect.displayName}, got ${a.displayName}`;
  if (a.status !== expect.status) return `expected status ${expect.status}, got ${a.status}`;
  if (a.waitMins !== expect.waitMins) return `expected wait ${expect.waitMins}, got ${a.waitMins}`;
  if (a.updatedAt !== expect.updatedAt) return `expected updatedAt ${expect.updatedAt}, got ${a.updatedAt}`;
  if (expect.selected !== undefined && a.selectedVariantId !== expect.selected) return `expected selectedVariantId ${expect.selected}, got ${a.selectedVariantId}`;
  return null;
};

export const DEV_VARIANT_NORMALIZATION_CASES: Array<{
  description: string;
  resortId: ResortId;
  parkId: ParkId;
  now: Date;
  body: unknown;
  check: (result: AttractionWait[]) => string | null;
}> = [
  {
    description: "Variant: regular open, Monsters closed → regular card (canonical name, regular wait/timestamp)",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(2)), devQTRide(5146, DEV_MONSTERS, false, 0, devVarTs(1))),
    check: devVarCheck({ displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: devVarTs(2), selected: "regular" }),
  },
  {
    description: "Variant: regular closed, Monsters open → Monsters name + ITS wait/status/timestamp together; one card",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, false, 0, devVarTs(1)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(2))),
    check: devVarCheck({ displayName: DEV_MONSTERS_DISPLAY, status: "OPERATING", waitMins: 25, updatedAt: devVarTs(2), selected: "monsters-after-dark" }),
  },
  {
    description: "Variant: both open → regular wins even when Monsters row is fresher",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(10)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))),
    check: devVarCheck({ displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: devVarTs(10), selected: "regular" }),
  },
  {
    description: "Variant: both open, regular row stale (provider evidence) → Monsters",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(180)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))),
    check: devVarCheck({ displayName: DEV_MONSTERS_DISPLAY, status: "OPERATING", waitMins: 25, updatedAt: devVarTs(1), selected: "monsters-after-dark" }),
  },
  {
    description: "Variant: neither open → existing regular behavior (DOWN, regular timestamp, canonical name even if Monsters is fresher)",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, false, 0, devVarTs(30)), devQTRide(5146, DEV_MONSTERS, false, 0, devVarTs(1))),
    check: devVarCheck({ displayName: undefined, status: "DOWN", waitMins: null, updatedAt: devVarTs(30), selected: "regular" }),
  },
  {
    description: "Variant: Monsters row missing → exactly the pre-variant regular result",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(2))),
    check: devVarCheck({ displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: devVarTs(2) }),
  },
  {
    description: "Variant: regular row missing, Monsters closed → mock fallback (waitSource fallback), no overlay name",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(5146, DEV_MONSTERS, false, 0, devVarTs(1))),
    check: (result) => {
      const a = result.find((r) => r.id === "dca-guardians");
      const mock = mockAttractionWaits.find((m) => m.id === "dca-guardians")!;
      if (!a) return "card missing";
      return a.waitSource === "fallback" && a.status === mock.status && a.waitMins === mock.waitMins && a.displayName === undefined ? null : "expected mock fallback";
    },
  },
  {
    description: "Variant: stale-only open Monsters + closed regular → existing fallback (regular DOWN), Monsters not trusted",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, false, 0, devVarTs(5)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(240))),
    check: devVarCheck({ displayName: undefined, status: "DOWN", waitMins: null, updatedAt: devVarTs(5), selected: "regular" }),
  },
  {
    description: "Variant: wait isolation — variantWaits carry each variant's OWN record (Monsters 25 vs regular 40)",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(2)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))),
    check: (result) => {
      const w = result.find((r) => r.id === "dca-guardians")?.variantWaits ?? [];
      const reg = w.find((x) => x.variantId === "regular");
      const alt = w.find((x) => x.variantId === "monsters-after-dark");
      return reg?.waitMins === 40 && alt?.waitMins === 25 ? null : `variantWaits ${JSON.stringify(w)}`;
    },
  },
  {
    description: "Variant: duplicate revisions of the SAME variant id resolve to the freshest; different variants never cross-dedupe (land + top-level rides)",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: { lands: [{ id: 1, name: "Avengers Campus", rides: [devQTRide(329, DEV_BREAKOUT, true, 55, devVarTs(20)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))] }], rides: [devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(3))] },
    check: devVarCheck({ displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: devVarTs(3), selected: "regular" }),
  },
  {
    description: "Variant: a different park reusing ids is untouched (registry is park-scoped); other DCA rides unchanged",
    resortId: "DLR", parkId: "disneyland", now: DEV_VAR_NOW,
    body: devOverlayBody("Fantasyland", devQTRide(329, "Peter Pan's Flight", true, 30, devVarTs(1))),
    check: (result) => result.some((a) => a.selectedVariantId || a.variantWaits) ? "variant fields leaked to a non-variant park" : null,
  },
  {
    description: "Variant: unregistered attractions carry no variant fields",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarTs(2)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))),
    check: (result) => result.filter((a) => a.id !== "dca-guardians" && (a.selectedVariantId || a.variantWaits)).length === 0 ? null : "variant fields on a non-registered attraction",
  },
  // ── Phase 14.10: limited-run versions ──────────────────────────────────
  // Hyperspace Mountain has NO verified Queue-Times id: 990001 below is a
  // synthetic test id for a name-aliased row (never registered anywhere);
  // 284 (Space Mountain) and 17129 (Soarin' Across America) are the live ids
  // seen in the 2026-12-02 feed.
  {
    description: "Monsters After Dark: outside Halloween dates (2026-12-02) the open Monsters row still supplies the card (time-specific, date-independent); regular's own record stays in variantWaits",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_DEC,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, false, 0, devVarDecTs(2)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarDecTs(1))),
    check: (result) => {
      const e = devVarCheck({ displayName: DEV_MONSTERS_DISPLAY, status: "OPERATING", waitMins: 25, updatedAt: devVarDecTs(1), selected: "monsters-after-dark" })(result);
      if (e) return e;
      const reg = result.find((r) => r.id === "dca-guardians")?.variantWaits?.find((w) => w.variantId === "regular");
      return reg?.status === "DOWN" && reg.waitMins === null ? null : `regular variantWait ${JSON.stringify(reg)}`;
    },
  },
  {
    description: "Monsters After Dark: duplicate Monsters rows resolve to the freshest within the variant (regular closed) — wait/timestamp from one record",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_NOW,
    body: { lands: [{ id: 1, name: "Avengers Campus", rides: [devQTRide(5146, DEV_MONSTERS, true, 45, devVarTs(20)), devQTRide(329, DEV_BREAKOUT, false, 0, devVarTs(2))] }], rides: [devQTRide(5146, DEV_MONSTERS, true, 25, devVarTs(1))] },
    check: devVarCheck({ displayName: DEV_MONSTERS_DISPLAY, status: "OPERATING", waitMins: 25, updatedAt: devVarTs(1), selected: "monsters-after-dark" }),
  },
  {
    description: "Monsters After Dark: both open → regular card keeps ITS wait (never Monsters'); Monsters wait only in its own variantWait",
    resortId: "DLR", parkId: "dca", now: DEV_VAR_DEC,
    body: devVarBody(devQTRide(329, DEV_BREAKOUT, true, 40, devVarDecTs(3)), devQTRide(5146, DEV_MONSTERS, true, 25, devVarDecTs(1))),
    check: (result) => {
      const e = devVarCheck({ displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: devVarDecTs(3), selected: "regular" })(result);
      if (e) return e;
      const alt = result.find((r) => r.id === "dca-guardians")?.variantWaits?.find((w) => w.variantId === "monsters-after-dark");
      return alt?.waitMins === 25 ? null : `alt variantWait ${JSON.stringify(alt)}`;
    },
  },
  {
    description: "Hyperspace Mountain: official start day (2026-04-28) + aliased row → ONE Space Mountain card, overlay name, that row's wait; canonical name unchanged",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-04-28T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(990001, "Hyperspace Mountain", true, 70, "2026-04-28T19:58:00Z")),
    check: (result) => devOverlayCheck("dl-space-mountain", { displayName: "Hyperspace Mountain", status: "OPERATING", waitMins: 70, updatedAt: "2026-04-28T19:58:00Z" })(result) ?? (result.find((a) => a.id === "dl-space-mountain")?.name === "Space Mountain" && !result.find((a) => a.id === "dl-space-mountain")?.variantWaits ? null : "canonical name changed or variant fields present"),
  },
  {
    description: "Hyperspace Mountain: day BEFORE the official start → canonical display, live status/wait unchanged",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-04-27T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(990001, "Hyperspace Mountain", true, 70, "2026-04-27T19:58:00Z")),
    check: devOverlayCheck("dl-space-mountain", { displayName: undefined, status: "OPERATING", waitMins: 70, updatedAt: "2026-04-27T19:58:00Z" }),
  },
  {
    description: "Hyperspace Mountain: unknown end — provider back to Space Mountain (284) on 2026-12-02 → canonical display",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-12-02T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(284, "Space Mountain", true, 60, "2026-12-02T19:55:00Z")),
    check: devOverlayCheck("dl-space-mountain", { displayName: undefined, status: "OPERATING", waitMins: 60, updatedAt: "2026-12-02T19:55:00Z" }),
  },
  {
    description: "Hyperspace Mountain 2027: official window (2027-04-01..05-23) → overlay name; stale aliased row before the start (2027-03-15) and after the end (2027-06-15) → canonical display, live status/wait unchanged",
    resortId: "DLR", parkId: "disneyland", now: new Date("2027-04-15T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(990001, "Hyperspace Mountain", true, 70, "2027-04-15T19:58:00Z")),
    check: (result) => devOverlayCheck("dl-space-mountain", { displayName: "Hyperspace Mountain", status: "OPERATING", waitMins: 70, updatedAt: "2027-04-15T19:58:00Z" })(result)
      ?? [["2027-03-15", "2027-03-15T19:58:00Z"], ["2027-06-15", "2027-06-15T19:58:00Z"]].map(([d, u]) => devOverlayCheck("dl-space-mountain", { displayName: undefined, status: "OPERATING", waitMins: 70, updatedAt: u })(devNormalizeQueueTimesResponse(devOverlayBody("Tomorrowland", devQTRide(990001, "Hyperspace Mountain", true, 70, u)), "DLR", "disneyland", new Date(`${d}T20:00:00Z`)))).find((x) => x) ?? null,
  },
  {
    description: "Hyperspace Mountain: provider switching with BOTH rows present — fresher open Hyperspace row wins over stale closed Space Mountain row (one card, overlay name)",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-05-10T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(284, "Space Mountain", false, 0, "2026-05-10T18:00:00Z"), devQTRide(990001, "Hyperspace Mountain", true, 70, "2026-05-10T19:58:00Z")),
    check: devOverlayCheck("dl-space-mountain", { displayName: "Hyperspace Mountain", status: "OPERATING", waitMins: 70, updatedAt: "2026-05-10T19:58:00Z" }),
  },
  {
    description: "Hyperspace Mountain: provider switching — fresher Space Mountain row beats stale Hyperspace row (canonical display, its own wait; stale overlay row never supplies the wait)",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-06-02T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(990001, "Hyperspace Mountain", true, 70, "2026-06-02T18:00:00Z"), devQTRide(284, "Space Mountain", true, 55, "2026-06-02T19:58:00Z")),
    check: devOverlayCheck("dl-space-mountain", { displayName: undefined, status: "OPERATING", waitMins: 55, updatedAt: "2026-06-02T19:58:00Z" }),
  },
  {
    description: "Hyperspace Mountain: duplicate rows (land + top-level) of the same name keep the freshest only; Hyperspace never creates a second card or touches other Tomorrowland rides",
    resortId: "DLR", parkId: "disneyland", now: new Date("2026-05-10T20:00:00Z"),
    body: { lands: [{ id: 1, name: "Tomorrowland", rides: [devQTRide(990001, "Hyperspace Mountain", true, 90, "2026-05-10T19:30:00Z"), devQTRide(317, "Autopia", true, 50, "2026-05-10T19:58:00Z")] }], rides: [devQTRide(990001, "Hyperspace Mountain", true, 70, "2026-05-10T19:58:00Z")] },
    check: (result) => devOverlayCheck("dl-space-mountain", { displayName: "Hyperspace Mountain", status: "OPERATING", waitMins: 70, updatedAt: "2026-05-10T19:58:00Z" })(result) ?? (result.find((a) => a.id === "dl-autopia")?.waitMins === 50 ? null : "Autopia changed"),
  },
  {
    description: "Hyperspace Mountain: Magic Kingdom Space Mountain (WDW) is never renamed by the Disneyland alias",
    resortId: "WDW", parkId: "mk", now: new Date("2026-05-10T20:00:00Z"),
    body: devOverlayBody("Tomorrowland", devQTRide(138, "Space Mountain", true, 55, "2026-05-10T19:58:00Z")),
    check: devOverlayCheck("mk-space-mountain", { displayName: undefined, status: "OPERATING", waitMins: 55, updatedAt: "2026-05-10T19:58:00Z" }),
  },
  {
    description: "Soarin' Over California: official start day + provider row → ONE dca-soarin card with overlay name and that row's wait",
    resortId: "DLR", parkId: "dca", now: new Date("2026-02-06T20:00:00Z"),
    body: devOverlayBody("Grizzly Peak", devQTRide(17129, "Soarin\u2019 Over California", true, 40, "2026-02-06T19:58:00Z")),
    check: devOverlayCheck("dca-soarin", { displayName: "Soarin\u2019 Over California", status: "OPERATING", waitMins: 40, updatedAt: "2026-02-06T19:58:00Z" }),
  },
  {
    description: "Soarin' Over California: day before official start → canonical display (status/wait still live)",
    resortId: "DLR", parkId: "dca", now: new Date("2026-02-05T20:00:00Z"),
    body: devOverlayBody("Grizzly Peak", devQTRide(17129, "Soarin\u2019 Over California", true, 40, "2026-02-05T19:58:00Z")),
    check: devOverlayCheck("dca-soarin", { displayName: undefined, status: "OPERATING", waitMins: 40, updatedAt: "2026-02-05T19:58:00Z" }),
  },
  {
    description: "Soarin': current feed (2026-12-02, Across America) → canonical display; unknown end never keeps the overlay",
    resortId: "DLR", parkId: "dca", now: new Date("2026-12-02T20:00:00Z"),
    body: devOverlayBody("Grizzly Peak", devQTRide(17129, "Soarin\u2019 Across America", true, 30, "2026-12-02T19:55:00Z")),
    check: devOverlayCheck("dca-soarin", { displayName: undefined, status: "OPERATING", waitMins: 30, updatedAt: "2026-12-02T19:55:00Z" }),
  },
  {
    description: "Soarin': provider switching/duplicates — stale Over California row + fresher Across America row → fresher wait, canonical display, one card",
    resortId: "DLR", parkId: "dca", now: new Date("2026-07-02T20:00:00Z"),
    body: devOverlayBody("Grizzly Peak", devQTRide(17129, "Soarin\u2019 Over California", true, 20, "2026-07-02T18:00:00Z"), devQTRide(990002, "Soarin\u2019 Across America", true, 35, "2026-07-02T19:58:00Z")),
    check: devOverlayCheck("dca-soarin", { displayName: undefined, status: "OPERATING", waitMins: 35, updatedAt: "2026-07-02T19:58:00Z" }),
  },
  {
    description: "Soarin': EPCOT Soarin' Across America (16467) is a separate identity — unaffected by the DCA overlay record",
    resortId: "WDW", parkId: "epcot", now: new Date("2026-03-10T20:00:00Z"),
    body: devOverlayBody("World Nature", devQTRide(16467, "Soarin' Across America", true, 25, "2026-03-10T19:58:00Z")),
    check: devOverlayCheck("epcot-soarin", { displayName: undefined, status: "OPERATING", waitMins: 25, updatedAt: "2026-03-10T19:58:00Z" }),
  },
];

export function runDevVariantNormalizationCases(): string[] {
  return DEV_VARIANT_NORMALIZATION_CASES.filter((c) => {
    try { return c.check(normalizeQueueTimesResponse(c.body, c.resortId, c.parkId, c.now)) !== null; } catch { return true; }
  }).map((c) => c.description);
}
