/**
 * seasonalEntertainmentDisplayNamesDev.ts — DEV checks for Phase 15.5A (Canada Mill Stage identity / seasonal display name).
 * Run manually from Node; returns failing labels ([] = pass). Offline: provider payloads are injected.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import { ENTERTAINMENT_PLACES, resolveEntertainmentKey } from "./entertainmentSuggestions";
import { buildParkAllEntertainment, type ParkAllEntertainment } from "./entertainmentAll";
import { composeTomEntertainment } from "./tomParkIntelligence";
import { lookupTomParkShowtimes } from "./tomScheduleContext";
import { entryFromMapping, normalizeParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { historyBackfillObservations, observeShowDay } from "./entertainmentLifecycleDetector";
import { buildParkHistoryEvidence, devHistoryFixture } from "./entertainmentHistory";
import { THEMEPARKS_ENTERTAINMENT_MAPPING, resolveDwpEntertainmentFromThemeParksId } from "./themeParksEntertainmentMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import { SEASONAL_ENTERTAINMENT_EVENTS } from "./seasonalEntertainment";
import { isLifecycleEligible } from "./entertainmentLifecycleDetector";
import { getEntertainmentDisplayNameAt } from "./entertainmentDisplayName";
import type { ThemeParksLive, ThemeParksResult, ThemeParksShowtime } from "./themeParksApi";
import {
  filterEligibleProviderRefs,
  isSeasonalProviderRefOutOfRun,
  resolveSeasonalNameLookup,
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

  // ── Phase 15.5A review fixes: one eligibility rule across showtimes, hours, evidence, backfill ───────────
  const op = (a: string, b: string): ThemeParksShowtime => ({ type: "Operating", startTime: a, endTime: b });
  const liveOf = (entries: ThemeParksLive["entries"]): ThemeParksLive => ({ entityId: THEMEPARKS_PARKS[EP].entityId, name: "epcot", timeZone: null, entries, droppedEntries: 0, droppedShowtimes: 0 });
  const mapping = m!;
  const jan = new Date("2027-01-20T17:00:00Z"); // EPCOT 12:00 PM EST, outside the 2026 run
  const entryAt = (entries: ThemeParksLive["entries"], at: Date, localDate: string) => entryFromMapping(mapping, liveOf(entries), "WDW", localDate, at.getTime(), true);
  const healthy = { healthy: true, absenceReliable: true, limitations: [] as string[] };

  // eligibility helper
  const refs = mapping.disposition === "mapped" ? mapping.provider : [];
  check("eligibility: shared filter keeps both refs in the run, only the stage ref outside it (before and after)",
    filterEligibleProviderRefs(EP, STAGE, refs, "2026-12-01").length === 2 && filterEligibleProviderRefs(EP, STAGE, refs, "2026-11-26").map((r) => r.entityId).join() === MILL &&
    filterEligibleProviderRefs(EP, STAGE, refs, "2026-12-31").map((r) => r.entityId).join() === MILL && filterEligibleProviderRefs("mk", STAGE, refs, "2027-01-20").length === 2);

  // in season: both refs contribute
  const bothIn = entryAt([rec(MILL, "Entertainment at Canada Mill Stage", [perf("2026-12-21T15:25:00-05:00")]), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", [perf("2026-12-21T16:35:00-05:00")])], run, "2026-12-21");
  check("in season: showtimes of BOTH refs are merged (the Voyageurs record counts inside its run)", bothIn.performances.map((p) => p.localTime).join() === "3:25 PM,4:35 PM" && bothIn.provider.length === 2);

  // out of season: a still-published Voyageurs record contributes nothing
  const stale = entryAt([rec(MILL, "Entertainment at Canada Mill Stage", [perf("2027-01-20T15:25:00-05:00")]), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", [perf("2027-01-20T16:35:00-05:00")])], jan, "2027-01-20");
  check("out of season: a still-published Voyageurs record adds no showtimes and is not part of the entry's provider refs",
    stale.performances.map((p) => p.localTime).join() === "3:25 PM" && stale.provider.map((r) => r.entityId).join() === MILL && !stale.incomplete);
  const hrs = (at: Date, entries: ThemeParksLive["entries"]) => allFor(entries, at).entries.find((e) => e.name === STAGE)?.operatingHours ?? [];
  check("hours: the Voyageurs record's operating window counts in the run and is ignored outside it",
    hrs(run, [rec(MILL, "Entertainment at Canada Mill Stage", times), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", [op("2026-12-21T11:00:00-05:00", "2026-12-21T18:00:00-05:00")])]).length === 1 &&
    hrs(jan, [rec(MILL, "Entertainment at Canada Mill Stage", [perf("2027-01-20T15:25:00-05:00")]), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", [op("2027-01-20T11:00:00-05:00", "2027-01-20T18:00:00-05:00")])]).length === 0);

  // inactivity evidence
  const closedStage = rec(MILL, "Entertainment at Canada Mill Stage", []); closedStage.status = "CLOSED";
  const staleActive = entryAt([closedStage, rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", [perf("2027-01-20T16:35:00-05:00")])], jan, "2027-01-20");
  const oActive = observeShowDay(staleActive, "2027-01-20", healthy, true);
  check("evidence: an expired Voyageurs record's stale performance is NOT activity for the stage (stage CLOSED, no performance → dormant)", !!oActive && oActive.dayClass === "dormant");
  const tomorrowOnly = rec(MILL, "Entertainment at Canada Mill Stage", [perf("2027-01-21T15:25:00-05:00")]); tomorrowOnly.status = "CLOSED";
  const noActivity = entryAt([tomorrowOnly], jan, "2027-01-20");
  check("evidence: an absent expired ref no longer blocks clean no-activity evidence (stage empty today, forward horizon) — confirmedNoActivityToday",
    noActivity.confirmedNoActivityToday === true && noActivity.inactivityBasis === "forward_horizon" && noActivity.provider.length === 1);
  const noActivityIn = entryAt([tomorrowOnly], run, "2026-12-21");
  check("evidence: in the run the same absent ref still withholds that evidence (incomplete, never confirmed)", noActivityIn.confirmedNoActivityToday !== true && noActivityIn.incomplete);
  check("evidence: Voyageurs ref OPERATING-with-no-times outside the run is not ambiguity for the stage", (() => {
    const v = rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", []);
    const e = entryAt([tomorrowOnly, v], jan, "2027-01-20");
    return e.confirmedNoActivityToday === true;
  })());

  // historical backfill
  const today = "2027-01-21";
  const histAt = new Date("2027-01-21T20:00:00Z");
  const dateIdx = (n: number) => n; // generator index
  const mk = (stage: (d: string) => number, voy: ((d: string) => number) | null) =>
    devHistoryFixture(today, { [MILL]: (d) => stage(d), ...(voy ? { [VOY]: (d: string) => voy(d) } : {}) }, { days: 30 });
  const inRun = (d: string) => d >= "2026-11-27" && d <= "2026-12-30";
  const eligibleOn = (id: string, d: string) => !isSeasonalProviderRefOutOfRun(EP, STAGE, id, d);
  const args = (hist: ReturnType<typeof mk>) => ({ parkId: EP, showKey: "epcot:stage", showName: STAGE, refIds: [MILL, VOY], evidence: buildParkHistoryEvidence(EP, "WDW", hist, histAt), history: hist });
  void dateIdx;
  const noVoyHist = mk(() => 0, null); // the run-only entity has no history rows at all
  const legacyStyle = historyBackfillObservations(args(noVoyHist));
  const eligibleStyle = historyBackfillObservations({ ...args(noVoyHist), refEligibleOn: eligibleOn });
  check("backfill: without eligibility a missing run-only history entity blocks everything (the defect)", legacyStyle.length === 0);
  check("backfill: with eligibility the stage's dark days OUTSIDE the run are valid evidence; in-run days (which need the missing ref) are skipped",
    eligibleStyle.length > 0 && eligibleStyle.every((o) => o.dayClass === "inactive" && !inRun(o.localDate)));
  const voyActive = historyBackfillObservations({ ...args(mk(() => 0, () => 2)), refEligibleOn: eligibleOn });
  check("backfill: the run-only entity's activity counts inside the run (active) and never outside it (inactive)",
    voyActive.some((o) => inRun(o.localDate) && o.dayClass === "active") && voyActive.some((o) => !inRun(o.localDate) && o.dayClass === "inactive") &&
    voyActive.every((o) => (inRun(o.localDate) ? o.dayClass === "active" : o.dayClass === "inactive")));
  const stageActiveOut = historyBackfillObservations({ ...args(mk((d) => (inRun(d) ? 0 : 2), () => 0)), refEligibleOn: eligibleOn });
  check("backfill: stage activity outside the run is active; a dark Voyageurs ref outside the run cannot make it dark", stageActiveOut.filter((o) => !inRun(o.localDate)).every((o) => o.dayClass === "active"));
  const plain = historyBackfillObservations({ parkId: "disneyland", showKey: "k", showName: "Plain", refIds: [MILL], evidence: buildParkHistoryEvidence(EP, "WDW", noVoyHist, histAt), history: noVoyHist });
  check("backfill: non-seasonal behavior is unchanged (default eligibility = every ref on every date)", plain.length > 0 && plain.every((o) => o.dayClass === "inactive"));

  // ── Tom: explicit seasonal-name lookups ────────────────────────────────
  const outShow = (show: string, at: Date, entries: ThemeParksLive["entries"]) => {
    const a = allFor(entries, at);
    return composeTomEntertainment({ parkId: EP, all: a, lifecycle: undefined, meets: null, instant: at, show });
  };
  const janEntries = [rec(MILL, "Entertainment at Canada Mill Stage", [perf("2027-01-20T15:25:00-05:00")])];
  const lookupOut = outShow("Canadian Holiday Voyageurs", jan, janEntries);
  check("tom: Voyageurs lookup after the run → no entries (never the stage's other act), seasonal status outside_confirmed_run with the last run window",
    lookupOut.entries.length === 0 && lookupOut.hidden.length === 0 && lookupOut.requested_show?.matched === true && lookupOut.requested_show.seasonal?.status === "outside_confirmed_run" &&
    lookupOut.requested_show.seasonal.runEnd === "2026-12-30" && lookupOut.requested_show.names.join() === STAGE && /not performing today/.test(lookupOut.requested_show.seasonal.message));
  const early = new Date("2026-11-10T17:00:00Z");
  const lookupBefore = outShow("Canada Pavilion – Canadian Holiday Voyageurs", early, [rec(MILL, "Entertainment at Canada Mill Stage", [perf("2026-11-10T15:25:00-05:00")])]);
  check("tom: provider-spelling lookup before the run → before_run with the confirmed start, no entries", lookupBefore.entries.length === 0 && lookupBefore.requested_show?.seasonal?.status === "before_run" && lookupBefore.requested_show.seasonal.runStart === "2026-11-27");
  const lookupIn = outShow("Canadian Holiday Voyageurs", run, [rec(MILL, "Entertainment at Canada Mill Stage", times)]);
  check("tom: Voyageurs lookup in the run → the stage entry (in_run)", lookupIn.entries.length === 1 && lookupIn.requested_show?.seasonal?.status === "in_run" && lookupIn.entries[0].displayName === "Canadian Holiday Voyageurs");
  const stageOut = outShow("Entertainment at Canada Mill Stage", jan, janEntries);
  const aliasOut = outShow("Canada Mill Stage", jan, janEntries);
  check("tom: the canonical stage name / its alias outside the run still returns the stage (regular identity preserved), with no seasonal marker",
    stageOut.entries.length === 1 && stageOut.requested_show?.seasonal === undefined && aliasOut.entries.length === 1 && aliasOut.requested_show?.seasonal === undefined && stageOut.entries[0].displayName === STAGE);
  check("seasonal lookup: only seasonal act names match (canonical stage and unrelated names do not); other parks never match",
    resolveSeasonalNameLookup(EP, STAGE, "2027-01-20") === null && resolveSeasonalNameLookup(EP, "Gabie Country Band", "2027-01-20") === null && resolveSeasonalNameLookup("mk", "Canadian Holiday Voyageurs", "2026-12-01") === null &&
    resolveSeasonalNameLookup(EP, "canadian  holiday voyageurs!", "2026-12-01")?.status === "in_run");

  // ── Tom showtimes lookup ───────────────────────────────────────────────
  let fetches = 0;
  const showtimesAt = (at: Date, entries: ThemeParksLive["entries"]) => async () => { fetches++; return normalizeParkEntertainmentShowtimes(EP, { ok: true, data: liveOf(entries), meta: { origin: "network", fetchedAt: at.getTime(), etag: null } }, at); };
  const lkOut = await lookupTomParkShowtimes("epcot", "Canadian Holiday Voyageurs", { instant: jan, getShowtimes: showtimesAt(jan, janEntries) });
  check("showtimes lookup: Voyageurs outside the run → seasonal status, no entries, no provider fetch",
    lkOut.ok && lkOut.data.entries.length === 0 && lkOut.data.error === null && lkOut.data.requested_show?.seasonal?.status === "outside_confirmed_run" && lkOut.data.requested_show.matched === true && fetches === 0);
  const lkIn = await lookupTomParkShowtimes("epcot", "Canadian Holiday Voyageurs", { instant: run, getShowtimes: showtimesAt(run, [rec(MILL, "Entertainment at Canada Mill Stage", times), rec(VOY, "Canada Pavilion – Canadian Holiday Voyageurs", times)]) });
  check("showtimes lookup: Voyageurs in the run → the stage's showtimes", lkIn.ok && lkIn.data.entries.length === 1 && lkIn.data.entries[0].times.length === 3 && lkIn.data.requested_show?.seasonal?.status === "in_run");
  const lkStage = await lookupTomParkShowtimes("epcot", "Canada Mill Stage", { instant: jan, getShowtimes: showtimesAt(jan, janEntries) });
  check("showtimes lookup: the stage alias outside the run still returns the stage", lkStage.ok && lkStage.data.entries.length === 1 && lkStage.data.requested_show?.seasonal === undefined && lkStage.data.requested_show?.name === STAGE);
  return fails;
}
