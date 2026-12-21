/**
 * seasonalEntertainmentDisplayNamesDev.ts — DEV checks for Phase 15.5A (Canada Mill Stage identity / seasonal display name).
 * Run manually from Node; returns failing labels ([] = pass). Offline: provider payloads are injected.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import { ENTERTAINMENT_PLACES, resolveEntertainmentKey } from "./entertainmentSuggestions";
import { buildParkAllEntertainment, type ParkAllEntertainment } from "./entertainmentAll";
import { composeTomEntertainment } from "./tomParkIntelligence";
import { THEMEPARKS_ENTERTAINMENT_MAPPING, resolveDwpEntertainmentFromThemeParksId } from "./themeParksEntertainmentMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import { SEASONAL_ENTERTAINMENT_EVENTS } from "./seasonalEntertainment";
import { isLifecycleEligible } from "./entertainmentLifecycleDetector";
import { getEntertainmentDisplayNameAt } from "./entertainmentDisplayName";
import type { ThemeParksLive, ThemeParksResult, ThemeParksShowtime } from "./themeParksApi";
import {
  isSeasonalProviderRefOutOfRun,
  resolveEntertainmentDisplayName,
  validateSeasonalEntertainmentDisplayNames,
  SEASONAL_ENTERTAINMENT_DISPLAY_NAMES,
} from "./seasonalEntertainmentDisplayNames";

const EP: ParkId = "epcot";
const STAGE = "Entertainment at Canada Mill Stage";
const MILL = "6e70f3fb-faab-41b1-8d26-b85d1c5cfa26";
const VOY = "ec3e507a-86a4-4a87-9fff-457893613ed7";

const perf = (startTime: string): ThemeParksShowtime => ({ type: "Performance Time", startTime, endTime: null });
const rec = (entityId: string, name: string, showtimes: ThemeParksShowtime[]): ThemeParksLive["entries"][number] =>
  ({ entityId, name, entityType: "SHOW", parkId: THEMEPARKS_PARKS[EP].entityId, externalId: null, status: "OPERATING", lastUpdated: null, showtimes, droppedShowtimes: 0 });
const allFor = (entries: ThemeParksLive["entries"], at: Date): ParkAllEntertainment => {
  const live: ThemeParksResult<ThemeParksLive> = {
    ok: true,
    data: { entityId: THEMEPARKS_PARKS[EP].entityId, name: "epcot", timeZone: null, entries, droppedEntries: 0, droppedShowtimes: 0 },
    meta: { origin: "network", fetchedAt: at.getTime(), etag: null },
  };
  return buildParkAllEntertainment(EP, live, at);
};

export async function runDevSeasonalEntertainmentDisplayNameCases(): Promise<string[]> {
  const fails: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) fails.push(label); };

  // ── Dataset + resolver ──────────────────────────────────────────────────
  check("dataset validates (Disney-owned source, valid window)", validateSeasonalEntertainmentDisplayNames().length === 0);
  check("every record points at an exact active catalog identity with no festival association (year-round stage stays lifecycle-tracked)",
    SEASONAL_ENTERTAINMENT_DISPLAY_NAMES.every((r) => ENTERTAINMENT_PLACES.some((p) => p.parkId === r.parkId && p.name === r.canonicalName && p.availabilityType === "regular") &&
      !SEASONAL_ENTERTAINMENT_EVENTS[r.canonicalName]));
  const at = (d: string) => resolveEntertainmentDisplayName(EP, STAGE, d);
  check("display: canonical before the run (Nov 26), seasonal name Nov 27 – Dec 30 inclusive, canonical after (Dec 31, 2027 dates)",
    at("2026-11-26") === STAGE && at("2026-11-27") === "Canadian Holiday Voyageurs" && at("2026-12-30") === "Canadian Holiday Voyageurs" && at("2026-12-31") === STAGE && at("2027-12-10") === STAGE);
  check("display: other shows/parks are never renamed", resolveEntertainmentDisplayName(EP, "Luminous The Symphony of Us", "2026-12-10") === "Luminous The Symphony of Us" && resolveEntertainmentDisplayName("mk", STAGE, "2026-12-10") === STAGE);
  check("display helper is resort-local (Dec 31 00:30 UTC is still Dec 30 in EPCOT; Dec 31 06:00 UTC is Dec 31)",
    getEntertainmentDisplayNameAt(EP, STAGE, new Date("2026-12-31T00:30:00Z")) === "Canadian Holiday Voyageurs" && getEntertainmentDisplayNameAt(EP, STAGE, new Date("2026-12-31T06:00:00Z")) === STAGE &&
    getEntertainmentDisplayNameAt(undefined, STAGE, new Date("2026-12-10T17:00:00Z")) === STAGE);

  // ── One identity: aliases, catalog, mapping ─────────────────────────────
  const key = resolveEntertainmentKey(STAGE, "WDW");
  check("catalog: the stage is an active regular EPCOT entry in World Showcase", ENTERTAINMENT_PLACES.some((p) => p.parkId === EP && p.name === STAGE && p.land === "World Showcase"));
  check("aliases: stage, Voyageurs and the provider spelling all resolve to the one identity",
    !!key && ["Canadian Holiday Voyageurs", "Canada Pavilion – Canadian Holiday Voyageurs", "Canada Mill Stage", "canadian holiday voyageurs"].every((n) => resolveEntertainmentKey(n, "WDW") === key));
  check("aliases: the announced Gabie Country Band is NOT folded into the stage (future/other acts are never inferred)", resolveEntertainmentKey("The Gabie Country Band", "WDW") === null && resolveEntertainmentKey("Gabie Country Band", "WDW") === null);
  const m = THEMEPARKS_ENTERTAINMENT_MAPPING.find((x) => x.parkId === EP && x.dwpName === STAGE);
  check("mapping: both verified provider SHOWs belong to the one entry", !!m && m.disposition === "mapped" && m.provider.map((r) => r.entityId).join() === `${MILL},${VOY}`);
  check("mapping: either provider id resolves back to the stage", resolveDwpEntertainmentFromThemeParksId(MILL)?.dwpName === STAGE && resolveDwpEntertainmentFromThemeParksId(VOY)?.dwpName === STAGE);
  check("lifecycle: the stage is eligible for the lifecycle monitor", isLifecycleEligible(EP, STAGE));

  // ── Showtimes / All Entertainment: one card, no duplicates ──────────────
  const run = new Date("2026-12-21T17:00:00Z"); // EPCOT 12:00 PM EST, inside the run
  const times = [perf("2026-12-21T15:25:00-05:00"), perf("2026-12-21T16:35:00-05:00"), perf("2026-12-21T17:35:00-05:00")];
  const dup = allFor([rec(MILL, "Entertainment at Canada Mill Stage", times), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", times)], run);
  const stageEntries = dup.entries.filter((e) => e.name === STAGE);
  check("all: during the run the stage is ONE curated card (no second provider-only Voyageurs card, no Mill Stage twin)",
    stageEntries.length === 1 && stageEntries[0].source === "curated" && !dup.entries.some((e) => e.source === "provider_only" && (e.id.includes(MILL) || e.id.includes(VOY))));
  check("all: land comes from the catalog, status is complete", stageEntries[0]?.land === "World Showcase" && stageEntries[0]?.showtime.incomplete === false);
  check("all: the three official times appear once each (identical twin records are not doubled)", (stageEntries[0]?.showtime.performances ?? []).length === 3);
  const after = new Date("2027-01-20T17:00:00Z"); // out of run: only the year-round stage record is published
  const out = allFor([rec(MILL, "Entertainment at Canada Mill Stage", [perf("2027-01-20T15:25:00-05:00")])], after);
  const outStage = out.entries.find((e) => e.name === STAGE);
  check("all: outside the run the absent run-only Voyageurs record is not incompleteness", !!outStage && outStage.showtime.incomplete === false && outStage.showtime.status !== "unavailable");
  const inRunAbsent = allFor([rec(MILL, "Entertainment at Canada Mill Stage", times)], run).entries.find((e) => e.name === STAGE);
  check("all: during the run a missing Voyageurs record still counts as incomplete", inRunAbsent?.showtime.incomplete === true);
  check("run-only ref rule: only the Voyageurs id, only outside the run", isSeasonalProviderRefOutOfRun(EP, STAGE, VOY, "2027-01-20") && !isSeasonalProviderRefOutOfRun(EP, STAGE, VOY, "2026-12-21") && !isSeasonalProviderRefOutOfRun(EP, STAGE, MILL, "2027-01-20"));

  // ── Tom parity ──────────────────────────────────────────────────────────
  const tomIn = composeTomEntertainment({ parkId: EP, all: dup, lifecycle: undefined, meets: null, instant: run, show: "Canadian Holiday Voyageurs" });
  const e1 = tomIn.entries.find((e) => e.name === STAGE);
  check("tom: a named-act lookup (Voyageurs) matches the one stage entry; canonical name stable, displayName is the seasonal name",
    tomIn.requested_show?.matched === true && tomIn.entries.length === 1 && e1?.displayName === "Canadian Holiday Voyageurs" && e1.performances.length === 3);
  const tomOut = composeTomEntertainment({ parkId: EP, all: out, lifecycle: undefined, meets: null, instant: after });
  check("tom: outside the run displayName is the regular stage identity", tomOut.entries.find((e) => e.name === STAGE)?.displayName === STAGE);
  const gabie = composeTomEntertainment({ parkId: EP, all: out, lifecycle: undefined, meets: null, instant: after, show: "Gabie Country Band" });
  check("tom: an act with no verified identity is reported unmatched, never mapped to the stage", gabie.requested_show?.matched === false && gabie.entries.length === 0);
  return fails;
}
