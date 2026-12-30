/**
 * tomParkIntelligenceDev.ts — DEV checks for Phase 15.1 (run manually from Node/Bun; return failing labels, [] = pass).
 * Offline: provider calls are injected; registry/published data are read from the shipped maintained sources.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import {
  composeTomEntertainment,
  getTomEntertainment,
  getTomParkHours,
  getTomPublishedPerformances,
  getTomSeasonalEvents,
  MAX_PARK_HOURS_DAYS,
  MAX_PERFORMANCE_DAYS,
  type TomEntertainment,
} from "./tomParkIntelligence";
import { checkTomCatalogKey } from "./tomApiAuth";
import { buildParkAllEntertainment, type ParkAllEntertainment } from "./entertainmentAll";
import { THEMEPARKS_ENTERTAINMENT_MAPPING } from "./themeParksEntertainmentMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ThemeParksLive, ThemeParksResult, ThemeParksShowtime } from "./themeParksApi";
import type { LifecycleVisibilityState } from "./entertainmentLifecycleStore";
import type { ParkEventMeets } from "./eventExclusiveMeets";
import type { ParkDateHours } from "./parkHours";
import { PUBLISHED_PERFORMANCE_SCHEDULES } from "./publishedPerformanceSchedule";
import { SEASONAL_EVENT_SEASONS } from "./seasonalEventData";
import { addDaysToLocalDate } from "./resortTime";
import { applyAllEntertainmentSeasonalVisibility } from "./seasonalVisibility";
import { getLifecycleHiddenNames, getRegistryHiddenNames, performingNamesFromAllEntries } from "./entertainmentLifecycleVisibility";
import { isLifecycleEligible } from "./entertainmentLifecycleDetector";

const NOW = new Date("2026-12-09T17:00:00Z"); // WDW 12:00 PM EST, DLR 9:00 AM PST; Candlelight 2026 is in progress

const mappedEntry = (parkId: ParkId, name?: string) => {
  for (const m of THEMEPARKS_ENTERTAINMENT_MAPPING) if (m.parkId === parkId && m.disposition === "mapped" && (name === undefined || m.dwpName === name)) return m;
  return undefined;
};
const mapped = (parkId: ParkId, name: string): string => {
  const m = mappedEntry(parkId, name);
  if (!m) throw new Error(`no mapping: ${parkId}/${name}`);
  return m.provider[0].entityId;
};
const perf = (startTime: string): ThemeParksShowtime => ({ type: "Performance Time", startTime, endTime: null });
const liveEntry = (parkId: ParkId, entityId: string, name: string, showtimes: ThemeParksShowtime[] = [], status = "OPERATING"): ThemeParksLive["entries"][number] => ({
  entityId, name, entityType: "SHOW", parkId: THEMEPARKS_PARKS[parkId].entityId, externalId: null, status, lastUpdated: null, showtimes, droppedShowtimes: 0,
});
const liveResult = (parkId: ParkId, entries: ThemeParksLive["entries"], at: Date): ThemeParksResult<ThemeParksLive> => ({
  ok: true,
  data: { entityId: THEMEPARKS_PARKS[parkId].entityId, name: parkId, timeZone: null, entries, droppedEntries: 0, droppedShowtimes: 0 },
  meta: { origin: "network", fetchedAt: at.getTime(), etag: null },
});
const allFor = (parkId: ParkId, entries: ThemeParksLive["entries"], at: Date): ParkAllEntertainment => buildParkAllEntertainment(parkId, liveResult(parkId, entries, at), at);
const lc = (over: Partial<LifecycleVisibilityState> = {}): LifecycleVisibilityState => ({ autoHidden: [], registryRestored: [], legacyComebacks: [], legacyIdentities: [], provisionalAssociations: [], providerOnlyHidden: [], ...over });
const names = (t: TomEntertainment) => t.entries.map((e) => e.name);
const hiddenOf = (t: TomEntertainment, name: string) => t.hidden.find((h) => h.name === name);
const compose = (parkId: ParkId, all: ParkAllEntertainment, lifecycle: LifecycleVisibilityState | undefined, at: Date, extra: { meets?: ParkEventMeets | null; show?: string } = {}) =>
  composeTomEntertainment({ parkId, all, lifecycle, meets: extra.meets ?? null, instant: at, ...(extra.show ? { show: extra.show } : {}) });

export async function runDevTomParkIntelligenceCases(): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };

  // ── Auth ────────────────────────────────────────────────────────────────
  check("auth: unset key → 500", (() => { const r = checkTomCatalogKey("x", undefined); return !r.ok && r.status === 500; })());
  check("auth: blank key → 500 (never a credential)", (() => { const r = checkTomCatalogKey("", ""); return !r.ok && r.status === 500; })());
  check("auth: missing header → 401", (() => { const r = checkTomCatalogKey(null, "k"); return !r.ok && r.status === 401; })());
  check("auth: wrong key → 401", (() => { const r = checkTomCatalogKey("kk", "k"); return !r.ok && r.status === 401; })());
  check("auth: right key → ok", checkTomCatalogKey("k", "k").ok);

  // ── Entertainment ───────────────────────────────────────────────────────
  const bad = await getTomEntertainment("nope", undefined);
  check("ent: invalid park → 400", !bad.ok && bad.status === 400);
  check("ent: missing park → 400", !(await getTomEntertainment(undefined, undefined)).ok);
  check("ent: invalid show → 400", !(await getTomEntertainment("mk", "x".repeat(121))).ok && !(await getTomEntertainment("mk", "  ")).ok);

  // Provider failure → typed error, nothing fabricated, no attribution.
  const failedAll = buildParkAllEntertainment("mk", { ok: false, error: { kind: "network", message: "down" } }, NOW);
  const failed = compose("mk", failedAll, lc(), NOW);
  check("ent: provider failure → error set, no entries, not provider-backed", failed.error === "network" && failed.entries.length === 0 && !failed.meta.provider_backed && failed.attributions.length === 0);
  check("ent: provider failure never claims lifecycle hides as live records", failed.hidden.every((h) => !h.liveRecord));
  check("ent: scope/date are resort-local today", failed.scope === "today_only" && failed.localDate === "2026-12-09" && failed.park === "mk");

  // Attribution follows the shared page rule: any successful provider response (even valid-empty) is provider data.
  const emptyT = compose("epcot", allFor("epcot", [], NOW), lc(), NOW);
  check("ent: valid-empty successful response still carries ThemeParks attribution (provider_backed stays false)", emptyT.error === null && emptyT.attributions.some((a) => a.name === "ThemeParks.wiki") && !emptyT.meta.provider_backed);

  // Out-of-season party show on a non-party date (MNSSHP 2026 ended) → hidden with reason, never listed.
  const HOCUS = "Hocus Pocus Villain Spelltacular";
  const mkAll = allFor("mk", [liveEntry("mk", mapped("mk", HOCUS), HOCUS, [], "CLOSED")], NOW);
  const mkT = compose("mk", mkAll, lc(), NOW);
  const mkPerforming = compose("mk", allFor("mk", [liveEntry("mk", mapped("mk", HOCUS), HOCUS, [perf("2026-12-09T20:00:00-05:00")])], NOW), lc(), NOW);
  check("ent: verified same-day performance overrides the out-of-season hide (shared page rule)", names(mkPerforming).includes(HOCUS) && mkPerforming.entries.find((e) => e.name === HOCUS)?.seasonal.rankToday === "off-season");
  check("ent: confirmed out-of-season party show is hidden (reason out_of_season)", !names(mkT).includes(HOCUS) && hiddenOf(mkT, HOCUS)?.reason === "out_of_season");
  check("ent: lifecycleKnown reflects persisted state", mkT.freshness.lifecycleKnown && !compose("mk", mkAll, undefined, NOW).freshness.lifecycleKnown);

  // liveRecord reflects actual provider presence: an unmapped registry-hidden show is in the inventory but has no provider record.
  const muppets = "The Muppets Take Carthay Circle";
  const dcaT = compose("dca", allFor("dca", [], NOW), lc(), NOW);
  check("ent: unmapped registry-hidden catalog show reports liveRecord=false", hiddenOf(dcaT, muppets)?.reason === "lifecycle_hidden" && hiddenOf(dcaT, muppets)?.liveRecord === false);
  check("ent: hidden show present in the provider payload reports liveRecord=true", hiddenOf(mkT, HOCUS)?.liveRecord === true);

  // Registry hide + verified-performance restore (same rule as the pages).
  const reg = [...getRegistryHiddenNames("disneyland").restorable][0];
  const dlAll = allFor("disneyland", [], NOW);
  const dlT = compose("disneyland", dlAll, lc(), NOW);
  check("ent: registry-hidden show is reported hidden (lifecycle_hidden)", !!reg && hiddenOf(dlT, reg)?.reason === "lifecycle_hidden" && !names(dlT).includes(reg));
  const regMapped = mappedEntry("disneyland", reg);
  if (regMapped) {
    const restored = compose("disneyland", allFor("disneyland", [liveEntry("disneyland", regMapped.provider[0].entityId, reg, [perf("2026-12-09T20:00:00-08:00")])], NOW), lc(), NOW);
    check("ent: registry hide is overridden by a verified performance in the same response", names(restored).includes(reg) && !hiddenOf(restored, reg));
  }

  // Auto-hidden (persisted) name hides unless it performs in the same response; unknown lifecycle hides nothing automatic.
  const CP = "Candlelight Processional";
  const eligible = THEMEPARKS_ENTERTAINMENT_MAPPING.flatMap((m) => (m.parkId === "mk" && m.disposition === "mapped" && isLifecycleEligible("mk", m.dwpName) ? [m] : []))[0];
  if (eligible) {
    const id = eligible.provider[0].entityId;
    const quiet = allFor("mk", [liveEntry("mk", id, eligible.dwpName, [], "CLOSED")], NOW);
    const busy = allFor("mk", [liveEntry("mk", id, eligible.dwpName, [perf("2026-12-09T20:00:00-05:00")])], NOW);
    check("ent: persisted auto-hidden show is reported hidden (lifecycle_hidden)", hiddenOf(compose("mk", quiet, lc({ autoHidden: [eligible.dwpName] }), NOW), eligible.dwpName)?.reason === "lifecycle_hidden");
    check("ent: unknown lifecycle state hides nothing automatic", !hiddenOf(compose("mk", quiet, undefined, NOW), eligible.dwpName)?.reason?.startsWith("lifecycle"));
    check("ent: auto-hide is overridden by a verified performance in the same response", names(compose("mk", busy, lc({ autoHidden: [eligible.dwpName] }), NOW)).includes(eligible.dwpName));
  } else check("ent: found an eligible mapped MK show for lifecycle cases", false);

  // Official schedule precedence: Candlelight Processional 2026 (complete record, in progress on NOW).
  const cp = PUBLISHED_PERFORMANCE_SCHEDULES.find((r) => r.name === CP && r.parkId === "epcot")!;
  const cpListed = cp.days.find((d) => d.date >= "2026-12-09")!;
  const cpAt = new Date(`${cpListed.date}T17:00:00Z`);
  const cpT = compose("epcot", allFor("epcot", [], cpAt), lc(), cpAt);
  const cpEntry = cpT.entries.find((e) => e.name === CP);
  check("ent: official performance day keeps a covered show visible with official data", !!cpEntry && cpEntry.official?.state === "performance" && (cpEntry.official?.performers ?? []).length > 0);
  check("ent: official block carries performerLabel + source", !!cpEntry?.official?.performerLabel && !!cpEntry?.official?.sourceUrl);
  const cpUnlisted = (() => { for (let d = cp.windowStart; d <= cp.windowEnd; d = addDaysToLocalDate(d, 1)!) if (d >= "2026-12-09" && !cp.days.some((x) => x.date === d)) return d; return null; })();
  if (cpUnlisted) {
    const at = new Date(`${cpUnlisted}T17:00:00Z`);
    const t = compose("epcot", allFor("epcot", [], at), lc(), at);
    check("ent: official confirmed non-performance day → hidden (official_no_performance), not listed", !names(t).includes(CP) && hiddenOf(t, CP)?.reason === "official_no_performance");
  }

  // Phase 15.3 identity parity: the provider's festival-named Candlelight SHOW is the ONE curated "Candlelight Processional" identity
  // everywhere (All Entertainment, showtimes entry, Tom) — never a second provider-only card. Official precedence is unchanged.
  const CP_PROVIDER_ID = "15041177-f4eb-4a2f-ba20-a143134e9694", CP_PROVIDER_NAME = "Candlelight Processional at EPCOT International Festival of the Holidays";
  {
    const live = [liveEntry("epcot", CP_PROVIDER_ID, CP_PROVIDER_NAME, [perf(`${cpListed.date}T19:00:00-05:00`)])];
    const all = allFor("epcot", live, cpAt);
    const cands = all.entries.filter((e) => /candlelight/i.test(e.name));
    check("15.3 parity: All Entertainment lists Candlelight exactly once, curated, under the canonical name",
      cands.length === 1 && cands[0].source === "curated" && cands[0].name === CP && all.entries.every((e) => e.source !== "provider_only" || !/candlelight/i.test(e.name)));
    const t = compose("epcot", all, lc(), cpAt);
    const tc = t.entries.filter((e) => /candlelight/i.test(e.name));
    check("15.3 parity: Tom entertainment lists the same single curated entry, with the official block still attached",
      tc.length === 1 && tc[0].name === CP && tc[0].source === "curated" && tc[0].official?.state === "performance");
    check("15.3 parity: Tom entries equal the page entries for Candlelight (same names, no provider-only twin in hidden either)",
      !t.hidden.some((h) => /candlelight at epcot/i.test(h.name)) && tc[0].name === cands[0].name);
    const onlyOfficial = compose("epcot", allFor("epcot", [], cpAt), lc(), cpAt).entries.filter((e) => /candlelight/i.test(e.name));
    check("15.3 parity: the same single identity appears whether or not the provider record is present", onlyOfficial.length === 1 && onlyOfficial[0].name === CP);
  }

  // Phase 15.7B identity parity: the plain-named twin SHOW of "Disney Holidays in Hollywood" is the SAME curated identity, so
  // no consumer sees it twice; the distinct Jollywood Nights shows keep their own identities.
  {
    const HDH = "Disney Holidays in Hollywood";
    const at = new Date("2026-12-30T17:00:00Z");
    const all = allFor("hs", [
      liveEntry("hs", "f13be6e2-40fd-46d2-895f-eef97bf65d3b", "Disney Holidays in Hollywood at Disney Jollywood Nights", [], "CLOSED"),
      liveEntry("hs", "e7ace92d-8b4a-41e2-b865-cee1ed883b6b", HDH, [], "CLOSED"),
      liveEntry("hs", "078e80f0-8569-45c9-a324-a767ef46ea98", "Glisten! at Disney Jollywood Nights", [], "CLOSED"),
    ], at);
    const listed = all.entries.filter((e) => e.name === HDH);
    check("15.7B parity: All Entertainment lists Disney Holidays in Hollywood once, curated", listed.length === 1 && listed[0].source === "curated");
    const t = compose("hs", all, lc(), at);
    check("15.7B parity: Tom entertainment reports it exactly once across listed + hidden",
      [...t.entries, ...t.hidden].filter((e) => e.name === HDH).length === 1);
    check("15.7B parity: a distinct Jollywood Nights show keeps its own identity", all.entries.filter((e) => e.name === "Glisten!").length === 1);
  }

  // Party night: MVMCP confirmed night → party section + partyNight confirmed.
  const mvmcp = SEASONAL_EVENT_SEASONS.find((s) => s.eventId === "mvmcp" && s.seasonYear === 2026)!;
  const night = mvmcp.eventNights!.find((n) => n >= "2026-12-09")!;
  const nightAt = new Date(`${night}T17:00:00Z`);
  const PARADE = "Mickey's Once Upon a Christmastime Parade";
  const partyAll = allFor("mk", [liveEntry("mk", mapped("mk", PARADE), PARADE, [perf(`${night}T15:00:00-05:00`)])], nightAt);
  const partyT = compose("mk", partyAll, lc(), nightAt);
  const paradeEntry = partyT.entries.find((e) => e.name === PARADE);
  check("ent: confirmed party night → party-only show listed in the party section", !!paradeEntry && paradeEntry.section === "party" && paradeEntry.seasonal.rankToday === "party-night");
  check("ent: party night is reported from the registry", partyT.partyNight.confirmed && partyT.partyNight.eventIds.includes("mvmcp"));
  check("ent: seasonal associations come from the maintained registry", !!paradeEntry?.seasonal.events.some((e) => e.eventId === "mvmcp" && e.kind === "party" && e.eventName.includes("Christmas")));
  check("ent: provider-backed data → ThemeParks attribution", partyT.meta.provider_backed && partyT.attributions.some((a) => a.name === "ThemeParks.wiki"));

  // Parity: the visible set is exactly the All Entertainment page pipeline's (toggle OFF) for the same payload + lifecycle.
  const pageVisible = applyAllEntertainmentSeasonalVisibility(partyAll.entries, "mk", "WDW", night, false, nightAt, getLifecycleHiddenNames("mk", [], performingNamesFromAllEntries(partyAll.entries))).map((e) => e.name).sort().join("|");
  check("ent: visible entries equal the All Entertainment page pipeline (no second visibility system)", names(partyT).slice().sort().join("|") === pageVisible);

  // Event meets failure on a party date is "unavailable", not absence.
  const meetsFail: ParkEventMeets = { parkId: "mk", resort: "WDW", localDate: night, partyDate: true, error: { kind: "network", message: "x" }, stale: false, entries: [], offerings: [], confirmedMeets: 2, confirmedOfferings: 1 };
  const meetsT = compose("mk", partyAll, lc(), nightAt, { meets: meetsFail });
  check("ent: party-meet provider failure → available=false with confirmed counts (not absence)", meetsT.eventMeets?.available === false && meetsT.eventMeets.error === "network" && meetsT.eventMeets.confirmedMeets === 2 && meetsT.eventMeets.meets.length === 0);
  check("ent: no meets payload → eventMeets null", mkT.eventMeets === null);

  // show filter (canonical resolver; hidden matches reported; unmatched is matched:false, never a guess).
  const shown = compose("mk", partyAll, lc(), nightAt, { show: PARADE });
  check("ent: show filter narrows to the canonical show", shown.requested_show?.matched === true && shown.entries.length === 1 && shown.entries[0].name === PARADE);
  const hiddenShow = compose("mk", mkAll, lc(), NOW, { show: HOCUS });
  check("ent: show filter reports a hidden match with its reason", hiddenShow.requested_show?.matched === true && hiddenShow.entries.length === 0 && hiddenShow.hidden[0]?.reason === "out_of_season");
  const none = compose("mk", mkAll, lc(), NOW, { show: "Totally Unknown Spectacular" });
  check("ent: unmatched show → matched:false, nothing returned", none.requested_show?.matched === false && none.entries.length === 0 && none.hidden.length === 0);

  // Service: dependency order + deadline → typed unavailable.
  const order: string[] = [];
  const svc = await getTomEntertainment("mk", HOCUS, {
    instant: NOW,
    getLifecycle: async () => { order.push("lifecycle"); return lc(); },
    getAll: async (_p, l) => { order.push(l ? "all-after-lifecycle" : "all-no-lifecycle"); return mkAll; },
    getMeets: async () => { order.push("meets"); return { parkId: "mk", resort: "WDW", localDate: "2026-12-09", partyDate: false, error: null, stale: false, entries: [], offerings: [], confirmedMeets: 0, confirmedOfferings: 0 }; },
  });
  check("ent: service reads lifecycle before the inventory (legacy identities feed it)", order[0] === "lifecycle" && order.includes("all-after-lifecycle"));
  check("ent: service result is ok", svc.ok && svc.data.requested_show?.matched === true);
  const slow = await getTomEntertainment("mk", undefined, { instant: NOW, deadlineMs: 20, getLifecycle: async () => lc(), getAll: () => new Promise(() => {}), getMeets: async () => { throw new Error("x"); } });
  check("ent: deadline → error 'unavailable', no entries (never confirmed-none)", slow.ok && slow.data.error === "unavailable" && slow.data.entries.length === 0 && !slow.data.meta.provider_backed);
  const lcFail = await getTomEntertainment("mk", undefined, { instant: NOW, getLifecycle: async () => { throw new Error("db"); }, getAll: async () => mkAll, getMeets: async () => { throw new Error("x"); } });
  check("ent: lifecycle read failure fails open (unknown, still answers); meets failure → null", lcFail.ok && !lcFail.data.freshness.lifecycleKnown && lcFail.data.eventMeets === null);

  // ── Seasonal events ─────────────────────────────────────────────────────
  check("seasonal: no park/event → 400", !getTomSeasonalEvents({}).ok);
  check("seasonal: invalid park/event/date/year → 400", !getTomSeasonalEvents({ park: "zz" }).ok && !getTomSeasonalEvents({ event: "nope" }).ok && !getTomSeasonalEvents({ park: "mk", date: "2026-02-30" }).ok && !getTomSeasonalEvents({ park: "mk", year: "26" }).ok);
  const mkEvents = getTomSeasonalEvents({ park: "mk" }, { instant: NOW });
  check("seasonal: park filter returns events hosting the park", mkEvents.ok && mkEvents.data.events.some((e) => e.id === "mvmcp") && mkEvents.data.events.every((e) => e.parkIds.includes("mk")));
  if (mkEvents.ok) {
    const ev = mkEvents.data.events.find((e) => e.id === "mvmcp")!;
    check("seasonal: separate-ticket admission is explicit", ev.admission === "separate-ticket" && /separately purchased/.test(ev.admissionRequirement));
    check("seasonal: history is retained (past season listed with status ended/in_progress)", ev.seasons.length > 0 && ev.seasons.every((s) => ["upcoming", "in_progress", "ended", "unknown"].includes(s.status)));
    check("seasonal: confirmed nights are returned for select-night events", ev.format === "select-night" && (ev.seasons[0].eventNights?.length ?? 0) > 0);
    check("seasonal: associated curated entertainment comes from the maintained associations", ev.associatedEntertainment.some((a) => a.name === PARADE && a.kind === "party" && a.parkId === "mk"));
    const hol = mkEvents.data.events.find((e) => e.id === "holidays-wdw")!;
    check("seasonal: park-admission event says included with admission", hol.admission === "park-admission" && /Included/.test(hol.admissionRequirement));
  }
  const pastNight = getTomSeasonalEvents({ park: "mk", event: "mnsshp", date: "2026-08-07" }, { instant: NOW });
  check("seasonal: a past confirmed night stays answerable, labelled past/scheduled", pastNight.ok && pastNight.data.events[0].onDate?.temporal === "past" && pastNight.data.events[0].onDate?.state === "scheduled");
  const pastOff = getTomSeasonalEvents({ park: "mk", event: "mnsshp", date: "2026-08-08" }, { instant: NOW });
  check("seasonal: a past non-night is not_scheduled (history, not availability)", pastOff.ok && pastOff.data.events[0].onDate?.state === "not_scheduled" && pastOff.data.events[0].onDate?.temporal === "past");
  const futureNight = getTomSeasonalEvents({ park: "mk", event: "mvmcp", date: night }, { instant: NOW });
  check("seasonal: confirmed future/today night → scheduled + party state", futureNight.ok && futureNight.data.events[0].onDate?.state === "scheduled" && futureNight.data.partyNight?.state === "party" && futureNight.data.partyNight.eventIds.includes("mvmcp"));
  const unannounced = getTomSeasonalEvents({ park: "mk", event: "mnsshp", date: "2031-09-01" }, { instant: NOW });
  check("seasonal: an unannounced season is unknown (never inferred from a prior year)", unannounced.ok && unannounced.data.events[0].onDate?.state === "unknown" && unannounced.data.events[0].onDate?.temporal === "future");
  const y = getTomSeasonalEvents({ park: "mk", event: "mvmcp", year: "2026" }, { instant: NOW });
  const y2 = getTomSeasonalEvents({ park: "mk", event: "mvmcp", year: "2099" }, { instant: NOW });
  check("seasonal: year filter", y.ok && y.data.events[0].seasons.every((s) => s.seasonYear === 2026) && y2.ok && y2.data.events[0].seasons.length === 0);
  const all = getTomSeasonalEvents({ event: "epcot-food-and-wine" }, { instant: NOW });
  check("seasonal: nulls stay null (datesConfirmed mirrors the record)", all.ok && all.data.events[0].seasons.every((s) => s.datesConfirmed === (!!s.startDate && !!s.endDate)));
  const dlr = getTomSeasonalEvents({ park: "dca", date: "2026-12-09" }, { instant: NOW });
  check("seasonal: per-resort local dates are reported", dlr.ok && dlr.data.localDates.DLR === "2026-12-09" && dlr.data.localDates.WDW === undefined);

  // ── Official performances ───────────────────────────────────────────────
  check("perf: invalid park/date/days/show → 400", !getTomPublishedPerformances({ park: "x" }).ok && !getTomPublishedPerformances({ park: "epcot", date: "nope" }).ok && !getTomPublishedPerformances({ park: "epcot", days: "0" }).ok && !getTomPublishedPerformances({ park: "epcot", days: String(MAX_PERFORMANCE_DAYS + 1) }).ok && !getTomPublishedPerformances({ park: "epcot", show: "" }).ok);
  const perfAll = getTomPublishedPerformances({ park: "epcot" }, { instant: NOW });
  check("perf: park lists every covered show", perfAll.ok && perfAll.data.shows.length === 4 && perfAll.data.shows.some((s) => s.name === CP));
  const perfNone = getTomPublishedPerformances({ park: "mk" }, { instant: NOW });
  check("perf: a park without official records returns an empty list (not an error)", perfNone.ok && perfNone.data.shows.length === 0);
  const p1 = getTomPublishedPerformances({ park: "epcot", show: "candlelight processional", date: cpListed.date, days: "3" }, { instant: NOW });
  if (p1.ok) {
    const s = p1.data.shows[0];
    check("perf: alias/case-insensitive show resolves canonically", p1.data.requested_show?.matched === true && s.name === CP);
    check("perf: listed day is performing with performers + label + source", s.days[0].availability === "performing" && s.days[0].performers.length > 0 && s.performerLabel.length > 0 && !!s.days[0].sourceUrl);
    check("perf: multi-day range is resort-local consecutive dates", s.days.length === 3 && s.days[1].date === addDaysToLocalDate(s.days[0].date, 1) && p1.data.days === 3);
    check("perf: season metadata carries completeness basis + official sources", s.seasons[0].completenessBasis.length > 0 && s.seasons[0].sources.length > 0);
  } else check("perf: candlelight lookup ok", false);
  if (cpUnlisted) {
    const p2 = getTomPublishedPerformances({ park: "epcot", show: CP, date: cpUnlisted }, { instant: NOW });
    check("perf: complete record + unlisted date → not_performing", p2.ok && p2.data.shows[0].days[0].availability === "not_performing" && p2.data.shows[0].days[0].times.length === 0);
  }
  const outside = getTomPublishedPerformances({ park: "epcot", show: CP, date: "2027-12-09" }, { instant: NOW });
  check("perf: a date outside every record is unknown, never not_performing (no carry-forward)", outside.ok && outside.data.shows[0].days[0].availability === "unknown" && !outside.data.shows[0].days[0].timesPublished);
  const missing = getTomPublishedPerformances({ park: "epcot", show: "Spaceship Earth" }, { instant: NOW });
  check("perf: unmatched show → matched:false, empty", missing.ok && missing.data.requested_show?.matched === false && missing.data.shows.length === 0);
  const wrongPark = getTomPublishedPerformances({ park: "mk", show: CP }, { instant: NOW });
  check("perf: park-qualified (Candlelight is EPCOT only)", wrongPark.ok && wrongPark.data.shows.length === 0);
  const fullOn = getTomPublishedPerformances({ park: "epcot", show: "Disney on Broadway Concert Series", full: "1" }, { instant: NOW });
  const fullOff = getTomPublishedPerformances({ park: "epcot", show: "Disney on Broadway Concert Series" }, { instant: NOW });
  check("perf: full=1 adds the grouped schedule; default omits it", fullOn.ok && fullOn.data.shows[0].fullSchedule !== undefined && (fullOn.data.shows[0].fullSchedule?.length ?? 0) > 0 && fullOff.ok && fullOff.data.shows[0].fullSchedule === undefined);
  // Phase 15.5A: full=1 includes the current season's past dates (All Entertainment's remaining-date default is unchanged: see publishedPerformanceSchedule cases).
  const mid = getTomPublishedPerformances({ park: "epcot", show: "Candlelight Processional", full: "1" }, { instant: NOW });
  const midSeason = mid.ok ? mid.data.shows[0].fullSchedule?.[0] : undefined;
  check("perf 15.5A: full=1 for an in-progress season lists past AND upcoming dates (Candlelight Dec 9: 34 dates, 12 past, 22 upcoming, none omitted)",
    !!midSeason && midSeason.status === "in_progress" && midSeason.omittedPastDates === 0 && midSeason.groups.reduce((n, g) => n + g.count, 0) === 34 &&
    midSeason.groups.reduce((n, g) => n + (g.pastCount ?? 0), 0) === 12 && midSeason.groups.reduce((n, g) => n + (g.upcomingCount ?? 0), 0) === 22 &&
    midSeason.groups[0].dates === "Nov 27–28" && midSeason.groups[0].pastDates === "Nov 27–28" && midSeason.groups[0].upcomingDates === "");
  const upc = getTomPublishedPerformances({ park: "epcot", show: "Disney on Broadway Concert Series", full: "1" }, { instant: NOW });
  check("perf 15.5A: full=1 for an upcoming season is unchanged in substance (all 46 dates upcoming)", upc.ok && (upc.data.shows[0].fullSchedule?.[0]?.groups.reduce((n, g) => n + (g.upcomingCount ?? 0), 0) ?? 0) === 46);
  check("perf: next confirmed performance is recorded-days only", fullOff.ok && fullOff.data.shows[0].next?.date === "2027-01-15");
  const dateOnly = PUBLISHED_PERFORMANCE_SCHEDULES.find((r) => r.name === "Eat to the Beat Concert Series")!;
  const dateOnlyDay = getTomPublishedPerformances({ park: "epcot", show: dateOnly.name, date: dateOnly.days[0].date }, { instant: NOW });
  check("perf: date-only days are performing with timesPublished=false", dateOnlyDay.ok && dateOnlyDay.data.shows[0].days[0].availability === "performing" && dateOnlyDay.data.shows[0].days[0].timesPublished === false);

  // ── Park hours ──────────────────────────────────────────────────────────
  const hoursFor = (park: ParkId, date: string, over: Partial<ParkDateHours> = {}): ParkDateHours => ({
    parkId: park, resort: "WDW", date, localDate: "2026-12-09", asOf: NOW.toISOString(), status: "hours", unavailableReason: null,
    operating: [{ date, type: "OPERATING", description: null, openingTime: `${date}T09:00:00-05:00`, closingTime: `${date}T22:00:00-05:00`, opens: "9:00 AM", closes: "10:00 PM", lastUpdated: null }],
    additional: [{ date, type: "TICKETED_EVENT", description: "Special Ticketed Event", openingTime: `${date}T19:00:00-05:00`, closingTime: `${date}T23:59:00-05:00`, opens: "7:00 PM", closes: "11:59 PM", lastUpdated: null }],
    stale: false, meta: null, error: null, droppedEntries: 0, ...over,
  });
  check("hours: invalid park/date/days → 400", !(await getTomParkHours({ park: "q" })).ok && !(await getTomParkHours({ park: "mk", date: "12/09/2026" })).ok && !(await getTomParkHours({ park: "mk", days: "0" })).ok && !(await getTomParkHours({ park: "mk", days: String(MAX_PARK_HOURS_DAYS + 1) })).ok);
  const seen: string[] = [];
  const h = await getTomParkHours({ park: "mk", date: night, days: "2" }, { instant: NOW, getHours: async (p, d) => { seen.push(d); return hoursFor(p, d); } });
  check("hours: consecutive resort-local dates requested", h.ok && seen.join() === `${night},${addDaysToLocalDate(night, 1)}`);
  if (h.ok) {
    const d0 = h.data.days[0];
    check("hours: regular vs additional windows pass through verbatim", d0.regular[0].type === "OPERATING" && d0.regular[0].opens === "9:00 AM" && d0.additional[0].type === "TICKETED_EVENT" && d0.additional[0].description === "Special Ticketed Event");
    check("hours: a null provider description stays null (labels never inferred from type)", d0.regular[0].description === null);
    check("hours: registry party context is attached to the confirmed party date", d0.partyEvents.some((p) => p.eventId === "mvmcp"));
    check("hours: provider-backed + attribution", h.data.meta.provider_backed && h.data.attribution.name === "ThemeParks.wiki");
  }
  const notYet = await getTomParkHours({ park: "mk", date: "2028-01-01" }, { instant: NOW, getHours: async (p, d) => hoursFor(p, d, { status: "not_yet_available", operating: [], additional: [] }) });
  check("hours: not_yet_available is preserved (not closed, not hours)", notYet.ok && notYet.data.days[0].status === "not_yet_available" && !notYet.data.meta.provider_backed);
  const closed = await getTomParkHours({ park: "mk", date: "2026-12-10" }, { instant: NOW, getHours: async (p, d) => hoursFor(p, d, { status: "closed", operating: [], additional: [] }) });
  check("hours: closed is preserved", closed.ok && closed.data.days[0].status === "closed" && closed.data.days[0].regular.length === 0);
  const unavailable = await getTomParkHours({ park: "mk", date: "2026-12-10" }, { instant: NOW, getHours: async (p, d) => hoursFor(p, d, { status: "unavailable", unavailableReason: "request_failed", operating: [], additional: [], error: { kind: "network", message: "x" }, stale: true }) });
  check("hours: unavailable keeps reason, error and stale flag (not closed)", unavailable.ok && unavailable.data.days[0].status === "unavailable" && unavailable.data.days[0].unavailableReason === "request_failed" && unavailable.data.days[0].error === "network" && unavailable.data.days[0].stale);
  const hung = await getTomParkHours({ park: "mk", date: "2026-12-10", days: "2" }, { instant: NOW, deadlineMs: 20, getHours: () => new Promise(() => {}) });
  check("hours: deadline → every day unavailable/request_failed, never a closure", hung.ok && hung.data.days.length === 2 && hung.data.days.every((d) => d.status === "unavailable" && d.unavailableReason === "request_failed") && !hung.data.meta.provider_backed);
  const defaultDay = await getTomParkHours({ park: "dca" }, { instant: NOW, getHours: async (p, d) => hoursFor(p, d) });
  check("hours: default date is resort-local today", defaultDay.ok && defaultDay.data.days[0].date === "2026-12-09" && defaultDay.data.resort === "DLR");

  return failures;
}
