/**
 * seasonalEntertainmentDisplayNames.ts — Phase 15.5A date-aware seasonal DISPLAY names for ONE canonical
 * entertainment identity (dataset + pure resolver). The entertainment counterpart of seasonalAttractionOverlays.ts.
 *
 * First record: the EPCOT Canada Mill Stage. The catalog identity is the stage ("Entertainment at Canada Mill Stage",
 * Disney's own venue heading); during the officially confirmed holiday run the act on it is shown as "Canadian Holiday
 * Voyageurs". Rules (same spirit as the attraction overlays):
 *   - A display name is presentation only. Identity, aliases, lifecycle, sync, planner and Tom lookups keep using the
 *     canonical name; every provider spelling folds into that one identity (aliases in entertainmentSuggestions.ts).
 *   - startDate/endDate come from an official Disney-owned source; resort-local "YYYY-MM-DD", inclusive. Outside
 *     the window the canonical name shows. A past run is history; a new run needs a new record (never inferred).
 *   - `providerEntityIds` lists the provider records that exist ONLY for the run. Their absence outside the run is not
 *     incompleteness (see isSeasonalProviderRefOutOfRun, used by entryFromMapping); nothing else about them is special.
 *   - Other acts on the same stage (e.g. the announced Gabie Country Band, Jan 13 – Feb 21, 2027) are different
 *     performances: no alias, no record, never inferred.
 *
 * DEV checks: `runDevSeasonalEntertainmentDisplayNameCases()`.
 */

import type { ParkId } from "@disney-wait-planner/shared";

export type SeasonalEntertainmentDisplayName = {
  id: string;
  parkId: ParkId;
  /** Exact canonical catalog name (ENTERTAINMENT_PLACES). */
  canonicalName: string;
  displayName: string;
  /** Exact act names an explicit lookup may use for this seasonal run (display name + provider spellings); matched by normalized text only. */
  lookupNames: string[];
  /** Provider SHOW ids that exist only for the run (lowercase). */
  providerEntityIds: string[];
  seasonYear: number;
  startDate: string;
  endDate: string;
  sourceUrl: string;
  sourcePublishedDate: string;
  verifiedOn: string;
  note: string;
};

export const SEASONAL_ENTERTAINMENT_DISPLAY_NAMES: SeasonalEntertainmentDisplayName[] = [
  {
    id: "epcot-canada-mill-stage-holiday-voyageurs-2026",
    parkId: "epcot",
    canonicalName: "Entertainment at Canada Mill Stage",
    displayName: "Canadian Holiday Voyageurs",
    lookupNames: ["Canadian Holiday Voyageurs", "Canada Pavilion – Canadian Holiday Voyageurs"],
    providerEntityIds: ["ec3e507a-86a4-4a87-9fff-457893613ed7"],
    seasonYear: 2026,
    startDate: "2026-11-27",
    endDate: "2026-12-30",
    sourceUrl: "https://disneyparksblog.com/wdw/epcot-festival-of-the-holidays-dates-details/",
    sourcePublishedDate: "2026-06-24",
    verifiedOn: "2026-12-21",
    note: 'Disney Parks Blog lists "Canada Pavilion – Canadian Holiday Voyageurs" among the storytellers who perform "Each day of the festival"; the festival runs November 27 – December 30, 2026. Disney\'s Canada Pavilion entertainment page (disneyworld.disney.go.com/entertainment/epcot/canada-pavilion-entertainment/) names the venue "Entertainment at Canada Mill Stage" and lists the act at 3:25, 4:35 and 5:35 PM, matching both provider SHOWs (6e70f3fb-… "Entertainment at Canada Mill Stage", ec3e507a-… "Canada Pavilion – Canadian Holiday Voyageurs", verified identical showtimes 2026-12-21). That page states no run dates for the act; the festival window is the confirmed boundary.',
  },
];

function recordsFor(parkId: ParkId, canonicalName: string): SeasonalEntertainmentDisplayName[] {
  return SEASONAL_ENTERTAINMENT_DISPLAY_NAMES.filter((r) => r.parkId === parkId && r.canonicalName === canonicalName);
}

/** Seasonal display name when `localDate` (resort-local) is inside a confirmed run, otherwise the canonical name. */
export function resolveEntertainmentDisplayName(parkId: ParkId, canonicalName: string, localDate: string): string {
  const hit = recordsFor(parkId, canonicalName).find((r) => localDate >= r.startDate && localDate <= r.endDate);
  return hit ? hit.displayName : canonicalName;
}

/** True when `entityId` is a run-only provider record of this show and `localDate` is outside every run it belongs to. */
export function isSeasonalProviderRefOutOfRun(parkId: ParkId, canonicalName: string, entityId: string, localDate: string): boolean {
  const id = entityId.toLowerCase();
  const own = recordsFor(parkId, canonicalName).filter((r) => r.providerEntityIds.includes(id));
  return own.length > 0 && !own.some((r) => localDate >= r.startDate && localDate <= r.endDate);
}

/** Refs usable on `localDate`: run-only provider refs outside their run are dropped (no activity, no absence, no hours, no evidence). */
export function filterEligibleProviderRefs<T extends { entityId: string }>(parkId: ParkId, canonicalName: string, refs: readonly T[], localDate: string): T[] {
  return refs.filter((r) => !isSeasonalProviderRefOutOfRun(parkId, canonicalName, r.entityId, localDate));
}

const norm = (v: string): string => v.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export type SeasonalLookupStatus = "in_run" | "before_run" | "outside_confirmed_run";
export interface SeasonalNameLookup {
  displayName: string;
  canonicalName: string;
  status: SeasonalLookupStatus;
  /** Window of the current/next/last recorded run (the one that explains `status`); null when none is recorded. */
  runStart: string | null;
  runEnd: string | null;
}

/**
 * Explicit lookup by a seasonal act name (display name or provider spelling), NOT the canonical stage name. Null when `input` is not a
 * seasonal act name of this park. `in_run`: the act is the stage's act today. Otherwise the act is not performing on the stage:
 * `before_run` (a later run is recorded) or `outside_confirmed_run` (every recorded run has ended; nothing is inferred for new ones).
 */
export function resolveSeasonalNameLookup(parkId: ParkId, input: string, localDate: string): SeasonalNameLookup | null {
  const want = norm(input);
  if (!want) return null;
  const recs = SEASONAL_ENTERTAINMENT_DISPLAY_NAMES.filter((r) => r.parkId === parkId && r.lookupNames.some((n) => norm(n) === want));
  if (recs.length === 0) return null;
  const base = { displayName: recs[0].displayName, canonicalName: recs[0].canonicalName };
  const live = recs.find((r) => localDate >= r.startDate && localDate <= r.endDate);
  if (live) return { ...base, status: "in_run", runStart: live.startDate, runEnd: live.endDate };
  const next = recs.filter((r) => r.startDate > localDate).sort((a, b) => (a.startDate < b.startDate ? -1 : 1))[0];
  if (next) return { ...base, status: "before_run", runStart: next.startDate, runEnd: next.endDate };
  const last = recs.filter((r) => r.endDate < localDate).sort((a, b) => (a.endDate < b.endDate ? 1 : -1))[0];
  return { ...base, status: "outside_confirmed_run", runStart: last?.startDate ?? null, runEnd: last?.endDate ?? null };
}

/** Tom-facing sentence for a seasonal act lookup (shared with the showtimes lookup). */
export function seasonalLookupMessage(l: SeasonalNameLookup): string {
  if (l.status === "in_run") return `${l.displayName} is the act on ${l.canonicalName} during its confirmed run (${l.runStart} to ${l.runEnd}).`;
  if (l.status === "before_run") return `${l.displayName} is not performing today: its confirmed run is ${l.runStart} to ${l.runEnd}. Ask for ${l.canonicalName} to see what is on that stage today.`;
  return `${l.displayName} is not performing today: no confirmed run covers today${l.runEnd ? ` (its last recorded run ended ${l.runEnd})` : ""}, and no new run is assumed. Ask for ${l.canonicalName} to see what is on that stage today.`;
}

export function validateSeasonalEntertainmentDisplayNames(records: readonly SeasonalEntertainmentDisplayName[] = SEASONAL_ENTERTAINMENT_DISPLAY_NAMES): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const r of records) {
    if (ids.has(r.id)) out.push(`${r.id}: duplicate id`);
    ids.add(r.id);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(r.endDate) || r.startDate > r.endDate) out.push(`${r.id}: invalid window`);
    let host = "";
    try { host = new URL(r.sourceUrl).hostname; } catch { out.push(`${r.id}: bad source url`); }
    if (host && !(host === "disneyparksblog.com" || host === "disney.go.com" || host.endsWith(".disney.go.com"))) out.push(`${r.id}: source is not Disney-owned`);
    if (r.displayName === r.canonicalName) out.push(`${r.id}: display name equals canonical name`);
  }
  return out;
}
