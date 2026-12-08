/**
 * entertainmentShowtimesService.ts — server-side fetch for Phase 12.3
 * Entertainment showtimes. Calls the shared ThemeParks client and hands the
 * result to the pure normalizer in entertainmentShowtimes.ts. Server-only
 * (the ThemeParks client is); the browser reaches it via
 * /api/entertainment/showtimes.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import {
  normalizeParkEntertainmentShowtimes,
  type ParkEntertainmentShowtimes,
} from "./entertainmentShowtimes";
import { HISTORY_ENRICHMENT_DEADLINE_MS, fetchParkHistoryWithin, type GetHistory, type GetHistoryAccess } from "./entertainmentHistoryService";
import { themeParks, type ThemeParksLive, type ThemeParksResult } from "./themeParksApi";
import type { EntertainmentProviderMapping } from "./themeParksEntertainmentMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ProvisionalAssociation } from "./providerDiscovery";

/** Fetch the park's live payload via the shared ThemeParks client and normalize it. */
export async function getParkEntertainmentShowtimes(
  parkId: ParkId,
  opts: { instant?: Date; getLive?: (id: string) => Promise<ThemeParksResult<ThemeParksLive>>; getHistory?: GetHistory; getHistoryAccess?: GetHistoryAccess; skipHistory?: boolean; historyDeadlineMs?: number;
    /** Phase 14.5D: effective legacy registry (manual + persisted discovered identities). */ legacyMapping?: EntertainmentProviderMapping[];
    /** Phase 14.8D: provisional discovered associations (maintained mapping wins). */ provisional?: ReadonlyArray<ProvisionalAssociation> | null;
    /** Phase 14.5D: receives the raw live result (the lifecycle monitor's identity discovery); never serialized. */ captureLive?: (r: ThemeParksResult<ThemeParksLive>) => void } = {},
): Promise<ParkEntertainmentShowtimes> {
  const getLive = opts.getLive ?? ((id: string) => themeParks.getLive(id));
  const result = await getLive(THEMEPARKS_PARKS[parkId].entityId);
  opts.captureLive?.(result);
  // `now` is taken after the fetch so passed/upcoming reflects delivery time.
  const first = normalizeParkEntertainmentShowtimes(parkId, result, opts.instant ?? new Date(), null, opts.legacyMapping, opts.provisional);
  // Phase 14.4.2: history only when it could decide an entry (bounded provider usage); failure → first pass stands.
  // Callers with their own tight deadlines (Tom) pass skipHistory: they never consume the inactivity flag.
  if (opts.skipHistory || !first.entries.some((e) => e.historyCandidate)) return first;
  const instant = opts.instant ?? new Date();
  const history = await fetchParkHistoryWithin(opts.historyDeadlineMs ?? HISTORY_ENRICHMENT_DEADLINE_MS, parkId, instant, opts.getHistory, opts.getHistoryAccess);
  return normalizeParkEntertainmentShowtimes(parkId, result, opts.instant ?? new Date(), history, opts.legacyMapping, opts.provisional);
}

/** DEV check (run manually; returns failing labels): service uses the park's provider UUID + injected clock. */
export async function runDevEntertainmentShowtimeServiceCases(): Promise<string[]> {
  const failures: string[] = [];
  let asked = "";
  const r = await getParkEntertainmentShowtimes("mk", {
    instant: new Date("2026-10-01T19:00:00Z"),
    getLive: async (id) => { asked = id; return { ok: false, error: { kind: "timeout", message: "t" } }; },
  });
  if (asked !== THEMEPARKS_PARKS.mk.entityId) failures.push("service: queries the park's ThemeParks UUID");
  if (r.error?.kind !== "timeout" || r.localDate !== "2026-10-01") failures.push("service: normalizes failure with injected clock");
  // Phase 14.4.2: no history call unless a candidate exists (provider failure → no history asked).
  let historyCalls = 0;
  await getParkEntertainmentShowtimes("mk", {
    instant: new Date("2026-10-01T19:00:00Z"),
    getLive: async () => ({ ok: false, error: { kind: "timeout", message: "t" } }),
    getHistory: async () => { historyCalls++; return { ok: false, error: { kind: "network", message: "h" } }; },
  });
  if (historyCalls !== 0) failures.push("service: live failure never requests history");
  return failures;
}
