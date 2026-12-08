/**
 * seasonalAttractionOverlays.ts — Phase 14.3 date-aware seasonal attraction
 * DISPLAY names (dataset + pure resolver).
 *
 * An overlay is a seasonal display name for ONE canonical attraction (e.g.
 * "Haunted Mansion Holiday" for `dl-haunted-mansion`). It is never a separate
 * identity: planner/Lightning/sync/import/export keep resolving the canonical
 * name, the alias maps in liveWaitApi.ts / plansMatching.ts keep folding every
 * provider spelling into that one identity, and nothing here can change a
 * ride's status, wait time or closure handling — the result is a presentation
 * string only (`AttractionWait.displayName`).
 *
 * Kept separate from seasonalEventData.ts (events are metadata, not ride
 * names). Dates are plain resort-local "YYYY-MM-DD" (resortTime.ts); string
 * comparison is correct across year boundaries, and `seasonYear` is the year
 * the season BEGINS (matching seasonalEventData.ts).
 *
 * Data rules
 *   - startDate/endDate only from official Disney sources; unverified is
 *     `null`, never guessed or extrapolated. Each record carries its source
 *     and verification date. Past seasons stay as verified history.
 *   - Shared Queue-Times/DWP alias maps remain the identity authority; this
 *     file only decides which name to SHOW.
 *
 * Display priority (see resolveAttractionDisplayName)
 *   1. today inside confirmed [start, end]            → overlay name
 *   2. confirmed start, no end (today >= start)       → follow the selected
 *      Queue-Times row's name (may switch back and forth)
 *   3. today after confirmed end / before confirmed start → canonical
 *   4. no confirmed dates                             → follow the selected
 *      provider row's name; with no provider evidence → canonical
 *   5. `timeSpecific` variants                        → overlay ONLY when the
 *      selected provider row carries that name; dates never decide
 *   6. "selected row" is whatever freshest-row selection already chose in
 *      liveWaitApi.ts; this module only reads its name
 *
 * Superseded open-ended runs (Dec 2026): an open-ended record (start known, end null) stops
 * applying from Jan 1 of the season year of any LATER record with the same canonical id and
 * overlay name. The newer record's confirmed [start, end] then governs on its own, so a stale
 * provider name can never show the overlay outside the confirmed boundaries (before its start
 * or after its end). Dates before that point keep the open-end behavior unchanged.
 *
 * Limited-run versions (Phase 14.10): a limited-run attraction VERSION of the one
 * physical ride (Hyperspace Mountain over Space Mountain, Soarin' Over California
 * during its 2026 return) is just another overlay record here — never a new
 * identity. A record needs an OFFICIAL start date (Disney-owned source); an end
 * date stays `null` unless a Disney-owned source states it (third-party-reported
 * dates are noted but never used as data). With an open end the name follows the
 * selected provider row, so a finished run reverts on its own. Recurrence is never
 * inferred: a past run is verified history only, and a new run needs a new record.
 * Only when Queue-Times publishes a version as a SEPARATE simultaneous row is the
 * attraction also registered in attractionVariants.ts (provider id required).
 *
 * DEV checks: `runDevSeasonalAttractionOverlayCases()` (run manually).
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { isValidIsoCalendarDate } from "./plannerWarnings";
import { getResortLocalDate } from "./resortTime";

export type SeasonalAttractionOverlay = {
  /** Stable, never-reused identifier. */
  id: string;
  /** `AttractionWait.id` of the ONE canonical attraction this names. */
  canonicalId: string;
  resort: ResortId;
  parkId: ParkId;
  /** Official seasonal display name. */
  overlayName: string;
  /** Year the season begins (a Nov 2026–Jan 2027 overlay is 2026). */
  seasonYear: number;
  /** Confirmed first day (resort-local) or null when not officially confirmed. */
  startDate: string | null;
  /** Confirmed last day (resort-local) or null when not officially confirmed. */
  endDate: string | null;
  /**
   * Time-of-day variant (not a date-range overlay): shown only when the
   * selected provider row confirms it. Dates never trigger it.
   */
  timeSpecific?: true;
  sourceUrl: string;
  /** Publication date of that source (YYYY-MM-DD) when stated by it. */
  sourcePublishedDate?: string;
  /** Date the maintainer verified the record against `sourceUrl`. */
  verifiedOn: string;
  note?: string;
};

const DL = "https://disneyland.disney.go.com/attractions";
const PRESS = "https://disneyexperiences.com/disneyland-press/release";
const V = "2026-10-30";

export const SEASONAL_ATTRACTION_OVERLAYS: SeasonalAttractionOverlay[] = [
  {
    id: "dl-haunted-mansion-holiday-2026", canonicalId: "dl-haunted-mansion", resort: "DLR", parkId: "disneyland",
    overlayName: "Haunted Mansion Holiday", seasonYear: 2026, startDate: "2026-08-21", endDate: null,
    sourceUrl: `${DL}/disneyland/haunted-mansion-holiday/`, verifiedOn: V,
    note: 'Official page: "scheduled to return August 21, 2026". Runs into the holidays but no official per-attraction end date was found (resort holidays end 2027-01-06); end left null.',
  },
  {
    id: "dl-small-world-holiday-2026", canonicalId: "dl-its-a-small-world", resort: "DLR", parkId: "disneyland",
    overlayName: "\"it's a small world\" Holiday", seasonYear: 2026, startDate: "2026-11-13", endDate: null,
    sourceUrl: `${DL}/disneyland/its-a-small-world-holiday/`, verifiedOn: V,
    note: 'Official page: "returning November 13, 2026"; no end date given. Magic Kingdom\'s small world has no overlay.',
  },
  {
    id: "dca-luigis-haul-o-ween-2026", canonicalId: "dca-luigis", resort: "DLR", parkId: "dca",
    overlayName: "Luigi's Honkin' Haul-O-Ween", seasonYear: 2026, startDate: "2026-08-21", endDate: "2026-10-31",
    sourceUrl: `${PRESS}/haul-o-ween-at-cars-land-fun-facts/`, sourcePublishedDate: "2026-08-21", verifiedOn: V,
    note: "Press release describes the overlay as part of Halloween Time, Aug. 21–Oct. 31, 2026; the attraction page itself lists no dates.",
  },
  {
    id: "dca-luigis-joy-to-the-whirl-2026", canonicalId: "dca-luigis", resort: "DLR", parkId: "dca",
    overlayName: "Luigi's Joy to the Whirl", seasonYear: 2026, startDate: "2026-11-13", endDate: null,
    sourceUrl: `${DL}/disney-california-adventure/luigis-joy-whirl/`, verifiedOn: V,
    note: 'Official page: "returning November 13, 2026"; no end date given. (A search snippet showed Nov 18 — the fetched page says Nov 13, matching Holidays at the Disneyland Resort.)',
  },
  {
    id: "dca-maters-graveyard-jamboree-2026", canonicalId: "dca-maters", resort: "DLR", parkId: "dca",
    overlayName: "Mater's Graveyard JamBOOree", seasonYear: 2026, startDate: "2026-08-21", endDate: "2026-10-31",
    sourceUrl: `${PRESS}/haul-o-ween-at-cars-land-fun-facts/`, sourcePublishedDate: "2026-08-21", verifiedOn: V,
    note: "Same press release as Luigi's Haul-O-Ween (Halloween Time, Aug. 21–Oct. 31, 2026).",
  },
  {
    id: "dca-maters-jingle-jamboree-2026", canonicalId: "dca-maters", resort: "DLR", parkId: "dca",
    overlayName: "Mater's Jingle Jamboree", seasonYear: 2026, startDate: "2026-11-13", endDate: null,
    sourceUrl: `${DL}/disney-california-adventure/maters-jingle-jamboree/`, verifiedOn: V,
    note: 'Official page: "returning November 13, 2026"; no end date given.',
  },
  {
    id: "epcot-glimmering-greenhouses-2026", canonicalId: "epcot-living-with-the-land", resort: "WDW", parkId: "epcot",
    overlayName: "Living with the Land – Glimmering Greenhouses", seasonYear: 2026, startDate: "2026-11-27", endDate: "2026-12-30",
    sourceUrl: "https://disneyworld.disney.go.com/attractions/epcot/glimmering-greenhouses/", verifiedOn: V,
    note: "Dates are the 2026 EPCOT International Festival of the Holidays window (2026-11-27–12-30), provided by the maintainer for this slice; the overlay appeared early in 2025, so outside this window display now reverts to canonical even if Queue-Times still sends the overlay name.",
  },
  {
    id: "mk-jingle-cruise-2026", canonicalId: "mk-jungle-cruise", resort: "WDW", parkId: "mk",
    overlayName: "Jingle Cruise", seasonYear: 2026, startDate: "2026-11-03", endDate: "2027-01-04",
    sourceUrl: "https://disneyworld.disney.go.com/attractions/magic-kingdom/jingle-cruise/", verifiedOn: "2026-11-09",
    note: "Seasonal identity: Disney's official Jingle Cruise page (sourceUrl; regular page https://disneyworld.disney.go.com/attractions/magic-kingdom/jungle-cruise/) is the Disney-confirmed source for the Jingle Cruise seasonal name of Jungle Cruise. Dates: 2026-11-03 through 2027-01-04 are maintainer-provided and third-party-reported (blogmickey.com 2026/10, 2026/11); Disney is not claimed to explicitly confirm them. Queue-Times rows: Jungle Cruise 134, Jingle Cruise 17950.",
  },
  {
    id: "dca-guardians-monsters-after-dark-2026", canonicalId: "dca-guardians", resort: "DLR", parkId: "dca",
    overlayName: "Guardians of the Galaxy – Monsters After Dark", seasonYear: 2026, startDate: null, endDate: null, timeSpecific: true,
    sourceUrl: `${PRESS}/guardians-of-the-galaxy-monsters-after-dark/`, sourcePublishedDate: "2026-08-21", verifiedOn: V,
    note: 'Halloween Time (Aug. 21–Oct. 31, 2026) overlay that begins "in the late afternoon each day" — no fixed time, so provider-confirmed only. Queue-Times publishes it as a SEPARATE simultaneous row (id 5146), registered in attractionVariants.ts (Phase 14.3.1): that registry selects which row supplies the card and keeps each variant\'s own wait for planners. Deliberately NOT aliased in liveWaitApi.ts, so its row can never be freshest-deduped against Mission: BREAKOUT! (329).',
  },
  {
    id: "dl-hyperspace-mountain-2026", canonicalId: "dl-space-mountain", resort: "DLR", parkId: "disneyland",
    overlayName: "Hyperspace Mountain", seasonYear: 2026, startDate: "2026-04-28", endDate: null,
    sourceUrl: "https://disneyexperiences.com/disneyland-press/asset/disneyland-resort-2026-calendar/", verifiedOn: "2026-12-02",
    note: 'Disneyland Press Room (2026 calendar): "For a limited time beginning April 28, 2026, the high-speed Space Mountain overlay, Hyperspace Mountain, will return to Tomorrowland at Disneyland park." No end date on any Disney-owned page found (the attraction page still carries 2023 dates); third-party outlets report the run ended 2026-06-01 — NOT used, end left null, so the name follows the provider row and reverts to Space Mountain when Queue-Times does. Provider identity: no Hyperspace row exists in the 2026-12-02 Queue-Times feed (Space Mountain is id 284), so no provider id is registered; the name alias is name-based (liveWaitApi.ts / plansMatching.ts). Recurrence is not assumed.',
  },
  {
    id: "dl-hyperspace-mountain-2027", canonicalId: "dl-space-mountain", resort: "DLR", parkId: "disneyland",
    overlayName: "Hyperspace Mountain", seasonYear: 2027, startDate: "2027-04-01", endDate: "2027-05-23",
    sourceUrl: "https://disneyparksblog.com/dlr/disneyland-2027-calendar-events-and-offers/", sourcePublishedDate: "2026-12-01", verifiedOn: "2026-12-07",
    note: 'Disney Parks Blog (Disneyland Resort 2027 calendar, Star Wars at Disneyland Park): "Hyperspace Mountain returns for a limited time, April 1 through May 23, 2027." A NEW run with its own record (recurrence is never inferred); the 2026 record and its unknown end are unchanged. Same canonical id (dl-space-mountain).',
  },
  {
    id: "dca-soarin-over-california-2026", canonicalId: "dca-soarin", resort: "DLR", parkId: "dca",
    overlayName: "Soarin\u2019 Over California", seasonYear: 2026, startDate: "2026-02-06", endDate: null,
    sourceUrl: "https://disneyexperiences.com/disneyland-press/release/disney-california-adventure-food-wine-festival-returns-to-disneyland-resort-march-6-april-27-2026/", sourcePublishedDate: "2026-03-06", verifiedOn: "2026-12-02",
    note: "Disneyland Press Room (Food & Wine release, 2026-03-06): Soarin\u2019 Over California \"returned on Feb. 6\" for the park's 25th anniversary. The Disney attraction page now reads \"currently unavailable\" with Soarin\u2019 Across America (the canonical identity since July 2026) available; no Disney-owned end date was retrievable (third-party outlets report June 30/July 1 — NOT used), so end stays null and the name follows the provider row. Same physical attraction and canonical id (dca-soarin): the pre-existing alias maps already fold Over California into Across America. EPCOT's Soarin\u2019 is a different identity and has no overlay.",
  },
];

// ── Lookup ──────────────────────────────────────────────────────────────

export function getOverlaysForAttraction(canonicalId: string): SeasonalAttractionOverlay[] {
  return SEASONAL_ATTRACTION_OVERLAYS.filter((o) => o.canonicalId === canonicalId);
}

/** Verified history: every recorded season for an attraction, newest first. */
export function listOverlaySeasons(canonicalId: string): SeasonalAttractionOverlay[] {
  return getOverlaysForAttraction(canonicalId).sort((a, b) => b.seasonYear - a.seasonYear);
}

/**
 * Comparison key for a provider/overlay name: lowercased, dashes folded,
 * quotes/apostrophes and spacing ignored — so Queue-Times' quoted vs unquoted
 * `"it's a small world" Holiday` and en-dash vs hyphen both match. Used only
 * to compare names for DISPLAY; identity still goes through the alias maps.
 */
export function overlayNameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

type OverlayWindow = "inside" | "open" | "outside";

/**
 * Where `today` sits relative to the CONFIRMED dates only.
 *   inside  — both dates known and today within [start, end]
 *   open    — an unknown boundary leaves the overlay possible (start known and
 *             reached with no end, or no start and not past a known end)
 *   outside — before a confirmed start, or after a confirmed end
 */
function windowFor(o: SeasonalAttractionOverlay, today: string): OverlayWindow {
  if (o.startDate && today < o.startDate) return "outside";
  if (o.endDate && today > o.endDate) return "outside";
  return o.startDate && o.endDate ? "inside" : "open";
}

/**
 * True when an older open-ended record has been superseded by a later season
 * record for the same attraction + name (see header). Closed records and
 * time-specific variants are never superseded.
 */
export function isSupersededOpenRun(o: SeasonalAttractionOverlay, today: string): boolean {
  if (o.timeSpecific || o.endDate !== null || o.startDate === null) return false;
  const key = overlayNameKey(o.overlayName);
  return SEASONAL_ATTRACTION_OVERLAYS.some(
    (n) =>
      n !== o && n.canonicalId === o.canonicalId && n.seasonYear > o.seasonYear &&
      overlayNameKey(n.overlayName) === key && today >= `${n.seasonYear}-01-01`,
  );
}

export type DisplayNameInput = {
  canonicalId: string;
  /** Resort-local "YYYY-MM-DD" for "today". */
  today: string;
  /**
   * Raw name of the provider row ALREADY selected for this attraction by the
   * existing freshest-row logic, or undefined with no provider evidence.
   */
  selectedProviderName?: string;
};

/**
 * Seasonal display name for the attraction, or null to show the canonical
 * name. Pure; reads nothing but its arguments and the overlay dataset.
 */
export function resolveAttractionDisplayName(input: DisplayNameInput): string | null {
  if (!isValidIsoCalendarDate(input.today)) return null;
  const overlays = getOverlaysForAttraction(input.canonicalId).filter((o) => !isSupersededOpenRun(o, input.today));
  if (overlays.length === 0) return null;
  const providerKey = input.selectedProviderName ? overlayNameKey(input.selectedProviderName) : null;

  // Rule 1 first: a confirmed window beats any provider name.
  for (const o of overlays) {
    if (!o.timeSpecific && windowFor(o, input.today) === "inside") return o.overlayName;
  }
  // Rules 2/4/5: provider-confirmed naming.
  if (providerKey) {
    for (const o of overlays) {
      if (overlayNameKey(o.overlayName) !== providerKey) continue;
      if (o.timeSpecific || windowFor(o, input.today) === "open") return o.overlayName;
    }
  }
  return null; // rules 3/4: canonical
}

/** Convenience for callers holding a resort + instant. */
export function resolveAttractionDisplayNameAt(
  resort: ResortId,
  input: Omit<DisplayNameInput, "today">,
  instant: Date = new Date(),
): string | null {
  return resolveAttractionDisplayName({ ...input, today: getResortLocalDate(resort, instant) });
}

// ── Validation + DEV cases ──────────────────────────────────────────────

export function validateSeasonalAttractionOverlay(o: SeasonalAttractionOverlay): string[] {
  const errs: string[] = [];
  if (!o.id || !o.canonicalId || !o.overlayName) errs.push("missing id/canonicalId/overlayName");
  for (const [k, v] of [["startDate", o.startDate], ["endDate", o.endDate]] as const) {
    if (v !== null && !isValidIsoCalendarDate(v)) errs.push(`${k} invalid`);
  }
  if (o.startDate && o.endDate && o.endDate < o.startDate) errs.push("end before start");
  if (o.startDate && Number(o.startDate.slice(0, 4)) !== o.seasonYear) errs.push("seasonYear != start year");
  if (!/^https:\/\//.test(o.sourceUrl)) errs.push("sourceUrl");
  if (!isValidIsoCalendarDate(o.verifiedOn)) errs.push("verifiedOn");
  return errs;
}

/**
 * DEV checks (not wired into CI; run manually from Node, e.g. via tsx):
 *   import { runDevSeasonalAttractionOverlayCases } from "@/lib/seasonalAttractionOverlays";
 *   console.log(runDevSeasonalAttractionOverlayCases()); // [] when everything passes
 * Wait/status/dedupe preservation cases live next to the Queue-Times cases:
 * `DEV_QUEUE_TIMES_DEDUPE_CASES` in liveWaitApi.ts.
 */
export type DevSeasonalAttractionOverlayCase = { label: string; ok: () => boolean };

const HM = "dl-haunted-mansion";
const SW = "dl-its-a-small-world";
const LUIGI = "dca-luigis";
const GOTG = "dca-guardians";
const LWTL = "epcot-living-with-the-land";
const JC = "mk-jungle-cruise";
const SPACE = "dl-space-mountain";
const SOARIN = "dca-soarin";
const HYPER = "Hyperspace Mountain";
const OVER_CA = "Soarin\u2019 Over California";
const name = (canonicalId: string, today: string, selectedProviderName?: string) =>
  resolveAttractionDisplayName({ canonicalId, today, selectedProviderName });

export const DEV_SEASONAL_ATTRACTION_OVERLAY_CASES: DevSeasonalAttractionOverlayCase[] = [
  { label: "ids unique", ok: () => new Set(SEASONAL_ATTRACTION_OVERLAYS.map((o) => o.id)).size === SEASONAL_ATTRACTION_OVERLAYS.length },
  { label: "all records valid", ok: () => SEASONAL_ATTRACTION_OVERLAYS.every((o) => validateSeasonalAttractionOverlay(o).length === 0) },
  { label: "validator catches bad record", ok: () => validateSeasonalAttractionOverlay({ ...SEASONAL_ATTRACTION_OVERLAYS[0], startDate: "2026-11-02", endDate: "2026-11-01", sourceUrl: "x" }).length >= 2 },
  { label: "every overlay targets an existing canonical attraction (one identity each)", ok: () => SEASONAL_ATTRACTION_OVERLAYS.every((o) => ["dl-haunted-mansion", "dl-its-a-small-world", "dca-luigis", "dca-maters", "dca-guardians", "epcot-living-with-the-land", "mk-jungle-cruise", "dl-space-mountain", "dca-soarin"].includes(o.canonicalId)) },
  // Rule 1 + date boundaries (closed window: Luigi's Halloween 2026-08-21..2026-10-31)
  { label: "day before confirmed start → canonical", ok: () => name(LUIGI, "2026-08-20", "Luigi's Honkin' Haul-O-Ween") === null },
  { label: "confirmed start day → overlay (regardless of provider name)", ok: () => name(LUIGI, "2026-08-21", "Luigi's Rollickin' Roadsters") === "Luigi's Honkin' Haul-O-Ween" },
  { label: "confirmed end day → overlay", ok: () => name(LUIGI, "2026-10-31") === "Luigi's Honkin' Haul-O-Ween" },
  // Rule 3
  { label: "day after confirmed end → canonical even if provider still says overlay", ok: () => name(LUIGI, "2026-11-01", "Luigi's Honkin' Haul-O-Ween") === null },
  { label: "Halloween→Christmas gap → canonical", ok: () => name(LUIGI, "2026-11-12", "Luigi's Rollickin' Roadsters") === null },
  // Rule 2: unknown end
  { label: "unknown end: before start → canonical", ok: () => name(SW, "2026-11-12", '"it\'s a small world" Holiday') === null },
  { label: "unknown end: start day + provider overlay name → overlay", ok: () => name(SW, "2026-11-13", '"it\'s a small world" Holiday') === '"it\'s a small world" Holiday' },
  { label: "unknown end: provider switches back to canonical → canonical", ok: () => name(SW, "2026-12-01", '"it\'s a small world"') === null },
  { label: "unknown end: provider switches to overlay again → overlay", ok: () => name(SW, "2026-12-02", "it's a small world Holiday") === '"it\'s a small world" Holiday' },
  { label: "unknown end: no provider evidence → canonical", ok: () => name(SW, "2026-12-01") === null },
  { label: "unknown end: far-future date with provider overlay → still follows provider", ok: () => name(SW, "2027-03-01", '"it\'s a small world" Holiday') !== null },
  // Cross-year (Luigi's Joy to the Whirl: start 2026-11-13, season year 2026, crosses into 2027)
  { label: "cross-year: December and January dates resolve in the 2026 season", ok: () => name(LUIGI, "2026-12-25", "Luigi's Joy to the Whirl") === "Luigi's Joy to the Whirl" && name(LUIGI, "2027-01-03", "Luigi's Joy to the Whirl") === "Luigi's Joy to the Whirl" },
  { label: "cross-year: synthetic closed window spans New Year", ok: () => { const o = { ...SEASONAL_ATTRACTION_OVERLAYS[1], startDate: "2026-11-13", endDate: "2027-01-06" }; return windowFor(o, "2026-12-31") === "inside" && windowFor(o, "2027-01-06") === "inside" && windowFor(o, "2027-01-07") === "outside"; } },
  // Glimmering Greenhouses (confirmed 2026-11-27..2026-12-30)
  { label: "LWTL: day before start → canonical even if provider overlay", ok: () => name(LWTL, "2026-11-26", "Living with the Land – Glimmering Greenhouses") === null },
  { label: "LWTL: start day → overlay", ok: () => name(LWTL, "2026-11-27", "Living with the Land") === "Living with the Land – Glimmering Greenhouses" },
  { label: "LWTL: end day → overlay", ok: () => name(LWTL, "2026-12-30") === "Living with the Land – Glimmering Greenhouses" },
  { label: "LWTL: day after end → canonical even with stale provider name", ok: () => name(LWTL, "2026-12-31", "Living with the Land - Glimmering Greenhouses") === null },
  // Jingle Cruise (confirmed 2026-11-03..2027-01-04)
  { label: "JC: day before start → canonical", ok: () => name(JC, "2026-11-02", "Jingle Cruise") === null },
  { label: "JC: start day, end day → overlay (cross-year)", ok: () => name(JC, "2026-11-03", "Jungle Cruise") === "Jingle Cruise" && name(JC, "2027-01-04") === "Jingle Cruise" },
  { label: "JC: day after end → canonical even with stale provider name", ok: () => name(JC, "2027-01-05", "Jingle Cruise") === null },
  // Provider switching with open start (Haunted Mansion Holiday, start 2026-08-21)
  { label: "HMH before start → canonical even if provider overlay", ok: () => name(HM, "2026-08-20", "Haunted Mansion Holiday") === null },
  { label: "HMH after start follows provider overlay and switch back", ok: () => name(HM, "2026-11-01", "Haunted Mansion Holiday") === "Haunted Mansion Holiday" && name(HM, "2026-11-01", "Haunted Mansion") === null },
  // Rule 5
  { label: "time-specific: provider-confirmed → overlay on any date", ok: () => name(GOTG, "2026-10-15", "Guardians of the Galaxy - Monsters After Dark") === "Guardians of the Galaxy – Monsters After Dark" },
  { label: "time-specific: never date-only", ok: () => name(GOTG, "2026-10-15") === null && name(GOTG, "2026-10-15", "Guardians of the Galaxy - Mission: BREAKOUT!") === null },
  // Rule 6/7
  { label: "regular provider row selected inside window still shows overlay (rule 1 beats row choice)", ok: () => name(LUIGI, "2026-09-15", "Luigi's Rollickin' Roadsters") === "Luigi's Honkin' Haul-O-Ween" },
  { label: "overlay of one attraction never leaks to another", ok: () => name(HM, "2026-09-15", "Luigi's Honkin' Haul-O-Ween") === null && name("dl-space-mountain", "2026-09-15", "Space Mountain") === null },
  // Phase 14.10: limited-run versions (start-only records; no end date is ever guessed)
  { label: "Hyperspace: day before official start → canonical even if provider already says Hyperspace", ok: () => name(SPACE, "2026-04-27", HYPER) === null },
  { label: "Hyperspace: start day + provider Hyperspace → overlay", ok: () => name(SPACE, "2026-04-28", HYPER) === HYPER },
  { label: "Hyperspace: start day without provider evidence or with Space Mountain → canonical (open end never forces overlay)", ok: () => name(SPACE, "2026-04-28") === null && name(SPACE, "2026-04-28", "Space Mountain") === null },
  { label: "Hyperspace: unknown end — provider switches to Space Mountain → canonical; back to Hyperspace → overlay (no dates inferred)", ok: () => name(SPACE, "2026-06-02", "Space Mountain") === null && name(SPACE, "2026-06-02", HYPER) === HYPER },
  { label: "Hyperspace: today (2026-12-02) with provider Space Mountain → canonical", ok: () => name(SPACE, "2026-12-02", "Space Mountain") === null },
  { label: "Hyperspace: 2026 record unchanged (start 2026-04-28, end still unknown)", ok: () => { const o = SEASONAL_ATTRACTION_OVERLAYS.find((x) => x.id === "dl-hyperspace-mountain-2026")!; return o.startDate === "2026-04-28" && o.endDate === null; } },
  { label: "Hyperspace 2027: boundaries (day before start → canonical even with stale/early provider name; start/end days → overlay; day after end → canonical)", ok: () => name(SPACE, "2027-03-31", HYPER) === null && name(SPACE, "2027-04-01") === HYPER && name(SPACE, "2027-04-01", "Space Mountain") === HYPER && name(SPACE, "2027-05-23") === HYPER && name(SPACE, "2027-05-24", HYPER) === null },
  { label: "Hyperspace: older open-ended 2026 record cannot override 2027 boundaries (Jan–Mar 2027 and after May 23 stale provider name → canonical)", ok: () => name(SPACE, "2027-01-01", HYPER) === null && name(SPACE, "2027-02-15", HYPER) === null && name(SPACE, "2027-06-15", HYPER) === null && name(SPACE, "2027-12-01", HYPER) === null },
  { label: "Hyperspace: 2026 open-end behavior preserved through 2026-12-31 (provider-following, canonical without evidence)", ok: () => name(SPACE, "2026-12-31", HYPER) === HYPER && name(SPACE, "2026-12-31") === null },
  { label: "Hyperspace: both seasons recorded, newest first, one canonical identity", ok: () => listOverlaySeasons(SPACE).map((o) => o.seasonYear).join() === "2027,2026" && listOverlaySeasons(SPACE).every((o) => o.overlayName === HYPER) },
  { label: "supersede rule leaves other overlays untouched (single-season open-ended records still follow provider in 2027)", ok: () => name(SW, "2027-03-01", '"it\'s a small world" Holiday') !== null && name(HM, "2027-01-02", "Haunted Mansion Holiday") === "Haunted Mansion Holiday" },
  { label: "Hyperspace overlay never leaks to MK Space Mountain / other attractions", ok: () => name("mk-space-mountain", "2026-06-01", HYPER) === null && name(HM, "2026-06-01", HYPER) === null },
  { label: "Soarin' Over California: day before official start → canonical", ok: () => name(SOARIN, "2026-02-05", OVER_CA) === null },
  { label: "Soarin' Over California: start day + provider name (either apostrophe) → overlay", ok: () => name(SOARIN, "2026-02-06", OVER_CA) === OVER_CA && name(SOARIN, "2026-02-06", "Soarin' Over California") === OVER_CA },
  { label: "Soarin': provider switches to Across America → canonical (end unknown, never date-reverted by guess)", ok: () => name(SOARIN, "2026-07-02", "Soarin\u2019 Across America") === null && name(SOARIN, "2026-07-02", OVER_CA) === OVER_CA },
  { label: "Soarin': EPCOT Soarin' has no overlay", ok: () => name("epcot-soarin", "2026-03-01", OVER_CA) === null },
  { label: "Monsters After Dark: time-specific overlay is date-independent (no dates, never date-only)", ok: () => { const o = SEASONAL_ATTRACTION_OVERLAYS.find((x) => x.id === "dca-guardians-monsters-after-dark-2026")!; return o.startDate === null && o.endDate === null && name(GOTG, "2026-12-02", "Guardians of the Galaxy - Monsters After Dark") === "Guardians of the Galaxy – Monsters After Dark" && name(GOTG, "2026-12-02") === null; } },
  { label: "limited-run records: every record's end date is null or has a Disney-owned source (no third-party dates as data)", ok: () => SEASONAL_ATTRACTION_OVERLAYS.filter((o) => ["dl-hyperspace-mountain-2026", "dl-hyperspace-mountain-2027", "dca-soarin-over-california-2026"].includes(o.id)).every((o) => (o.endDate === null || /^https:\/\/disneyparksblog\.com\//.test(o.sourceUrl)) && /^https:\/\/(disneyexperiences\.com|disneyland\.disney\.go\.com|disneyparksblog\.com)\//.test(o.sourceUrl)) },
  { label: "invalid date → canonical", ok: () => name(LUIGI, "2026-02-31") === null },
  { label: "verified history lookup newest first", ok: () => listOverlaySeasons(LUIGI).length === 2 && listOverlaySeasons(LUIGI)[0].seasonYear === 2026 },
  { label: "resort-local date: late-evening PT is still that PT date", ok: () => resolveAttractionDisplayNameAt("DLR", { canonicalId: LUIGI }, new Date("2026-11-01T06:30:00Z")) === "Luigi's Honkin' Haul-O-Ween" },
];

export function runDevSeasonalAttractionOverlayCases(): string[] {
  return DEV_SEASONAL_ATTRACTION_OVERLAY_CASES.filter((c) => {
    try { return !c.ok(); } catch { return true; }
  }).map((c) => c.label);
}
