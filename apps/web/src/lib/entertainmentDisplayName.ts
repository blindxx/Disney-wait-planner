/**
 * entertainmentDisplayName.ts — client/server helper (Phase 15.5A): the name a page shows for a curated entertainment identity at `now`
 * (seasonal display name inside a confirmed run, canonical otherwise). Presentation only; ids, keys and lookups stay canonical.
 */
import type { ParkId } from "@disney-wait-planner/shared";
import { PARK_TO_RESORT } from "./parkMetadata";
import { getResortLocalDate } from "./resortTime";
import { resolveEntertainmentDisplayName } from "./seasonalEntertainmentDisplayNames";

export function getEntertainmentDisplayNameAt(parkId: ParkId | undefined, canonicalName: string, now: Date): string {
  const resort = parkId ? PARK_TO_RESORT[parkId] : undefined;
  return parkId && resort ? resolveEntertainmentDisplayName(parkId, canonicalName, getResortLocalDate(resort, now)) : canonicalName;
}
