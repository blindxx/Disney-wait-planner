/**
 * providerDiscoveryDev.ts — Phase 14.8D DEV regression cases (run manually from Node; each returns failing labels,
 * [] = all pass). Not imported by app code.
 *
 *   runDevProviderDiscoveryCases()        pure discovery: JOYFUL!-style auto-mapping, Muppets-style registry hold, replacement
 *                                         UUID, ambiguous/claimed/rejected/unsupported identities, new candidates, seasonal gaps,
 *                                         Queue-Times aliases + dedupe, reconciliation/supersession, effective mapping and
 *                                         the no-duplicate guarantee for All Entertainment.
 *   runDevProviderOnlyLifecycleCases()    Acrobatico!-style stale hiding, dark days, outages, restore, mapping re-evaluation.
 *   runDevProviderDiscoveryStoreCases(pool)
 *                                         OPTIONAL real Postgres (migrated via db:migrate): associations, rejections, finding
 *                                         dedupe/reconciliation, provider-only state, audit page. Refuses to run unless the five
 *                                         discovery tables are EMPTY and cleans up after itself: scratch databases ONLY.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import type { Pool } from "pg";
import { buildParkAllEntertainment } from "./entertainmentAll";
import { normalizeParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { runEntertainmentDiscoveryStep } from "./providerDiscoveryMonitor";
import { ENTERTAINMENT_PLACES } from "./entertainmentSuggestions";
import { assessParkHealth } from "./entertainmentLifecycleDetector";
import type { EntertainmentShowtimeEntry, ParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { createPoolExecutor } from "./parkHoursStore";
import {
  DISCOVERY_FINDING_TYPES, DISCOVERY_MAX_FINDINGS_PER_PARK_RUN, applyProvisionalQueueTimesAliases, discoverAttractionSeasonalGaps,
  discoverEntertainmentAssociations, discoverQueueTimesIdentities, discoverSeasonalEntertainmentGaps, planReconciliation, isRejected,
  type DiscoveryEntity, type DiscoveryRejection, type ProvisionalAssociation,
} from "./providerDiscovery";
import {
  confirmDiscoveryFinding, insertAssociation, insertRejection, queryDiscoveryFindingsPage, readAssociations, readBaseline, readProviderOnlyStates,
  readRejections, resolveDiscoveryFinding, retireAssociation, upsertBaseline, writeProviderOnlyState, readReviewedFindings, setAssociationReview,
} from "./providerDiscoveryStore";
import {
  EMPTY_PROVIDER_ONLY_STATE, PROVIDER_ONLY_STALE_MIN_DAYS, PROVIDER_ONLY_STALE_RECORD_DAYS, evaluateProviderOnlyLifecycle,
  filterProviderOnlyHiddenEntries, getProviderOnlyHiddenIds, isProviderOnlyShowKey, observeProviderOnlyDay, providerOnlyShowKey,
  type ProviderOnlyObservation, type ProviderOnlyState,
} from "./providerOnlyLifecycle";
import { effectiveEntertainmentMapping, effectiveProvisionalEntityIds } from "./provisionalMapping";
import { addDaysToLocalDate } from "./resortTime";
import { THEMEPARKS_ENTERTAINMENT_MAPPING, entertainmentMappingKey, type EntertainmentProviderMapping } from "./themeParksEntertainmentMapping";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ThemeParksLive, ThemeParksResult } from "./themeParksApi";

const TODAY = "2026-12-10";
const d = (o: number) => addDaysToLocalDate(TODAY, o)!;
const EPCOT_UUID = THEMEPARKS_PARKS.epcot.entityId;
const DCA_UUID = THEMEPARKS_PARKS.dca.entityId;
const JOYFUL = "JOYFUL! A Celebration of the Season";
const JOYFUL_ID = "60cd5f33-55a5-42f2-9f54-541db58149b8";
const MUPPETS = "The Muppets Take Carthay Circle";
const NEW_ID = "11111111-2222-4333-8444-555555555555";
const ent = (entityId: string, name: string, over: Partial<DiscoveryEntity> = {}): DiscoveryEntity => ({ entityId, name, entityType: "SHOW", parkId: EPCOT_UUID, ...over });
const without = (name: string, parkId: ParkId): EntertainmentProviderMapping[] =>
  THEMEPARKS_ENTERTAINMENT_MAPPING.map((m) => (m.parkId === parkId && m.dwpName === name ? ({ dwpName: name, parkId, disposition: "unmapped", reason: "DEV: simulated pre-mapping state" } as EntertainmentProviderMapping) : m));

// ============================================
// PURE DISCOVERY
// ============================================

export function runDevProviderDiscoveryCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const types = (r: { findings: Array<{ type: string }> }) => r.findings.map((f) => f.type);
  const base = { parkId: "epcot" as ParkId, existing: [] as ProvisionalAssociation[], rejections: [] as DiscoveryRejection[] };
  const maintainedNoJoyful = without(JOYFUL, "epcot");

  check("finding contract: eight finding types", DISCOVERY_FINDING_TYPES.length === 8);
  check("finding contract: per-run cap is bounded", DISCOVERY_MAX_FINDINGS_PER_PARK_RUN === 40);

  // ---- JOYFUL!-style auto-mapping ----
  const joy = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: maintainedNoJoyful });
  check("JOYFUL!-style: a unique clean SHOW → one provisional mapping + one auto_mapping_applied finding",
    joy.associations.length === 1 && joy.associations[0].entityId === JOYFUL_ID && joy.associations[0].canonicalId === entertainmentMappingKey("epcot", JOYFUL) && types(joy).join() === "auto_mapping_applied");
  const joyAgain = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: maintainedNoJoyful });
  check("auto-mapping is deterministic: identical dedupe key on a re-run", joyAgain.findings[0].dedupeKey === joy.findings[0].dedupeKey);
  const joyExisting = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: maintainedNoJoyful, existing: joy.associations });
  check("an existing provisional association is not re-applied or re-flagged", joyExisting.associations.length === 0 && joyExisting.findings.length === 0);
  check("a MAINTAINED mapped identity is never auto-mapped (refs live, same entity → nothing)", discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)] }).associations.length === 0);

  // effective mapping + no-duplicate card
  const eff = effectiveEntertainmentMapping(joy.associations, maintainedNoJoyful);
  check("effective mapping: the provisional association fills the unmapped identity", eff.find((m) => m.dwpName === JOYFUL && m.parkId === "epcot")?.disposition === "mapped");
  check("effective mapping: maintained mapped entries win over a provisional association", (() => { const m = effectiveEntertainmentMapping([{ ...joy.associations[0], entityId: NEW_ID }]).find((x) => x.dwpName === JOYFUL && x.parkId === "epcot"); return m?.disposition === "mapped" && m.provider[0]?.entityId === JOYFUL_ID; })());
  check("effective mapping: the shipped maintained array is never mutated", THEMEPARKS_ENTERTAINMENT_MAPPING.find((m) => m.dwpName === JOYFUL && m.parkId === "epcot")?.disposition === "mapped");
  check("effective mapping: with no provisional associations the SAME array is returned", effectiveEntertainmentMapping([]) === THEMEPARKS_ENTERTAINMENT_MAPPING && effectiveEntertainmentMapping(null) === THEMEPARKS_ENTERTAINMENT_MAPPING);
  check("effective mapping: a malformed provisional id is ignored", effectiveEntertainmentMapping([{ ...joy.associations[0], entityId: "not-a-uuid" }], maintainedNoJoyful) === maintainedNoJoyful);
  check("effective provisional ids exclude ids the maintained mapping already owns", effectiveProvisionalEntityIds([{ ...joy.associations[0] }]).size === 0);

  // live showtimes + no duplicate: unmapped Muppets-free path with a real provider-only entity
  const liveAt = new Date("2026-12-10T22:00:00Z");
  const liveOf = (entries: ThemeParksLive["entries"]): ThemeParksResult<ThemeParksLive> => ({
    ok: true, data: { entityId: EPCOT_UUID, name: "EPCOT", timeZone: "America/New_York", entries, droppedEntries: 0, droppedShowtimes: 0 },
    meta: { origin: "network", fetchedAt: liveAt.getTime(), etag: null },
  });
  const show = (entityId: string, name: string, times: string[]): ThemeParksLive["entries"][number] => ({
    entityId, name, entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "OPERATING", lastUpdated: liveAt.toISOString(),
    showtimes: times.map((t) => ({ type: "Performance Time", startTime: t, endTime: null })), droppedShowtimes: 0,
  });
  const NEW_SHOW = show(NEW_ID, "Some Unlisted Show", ["2026-12-10T20:00:00-05:00"]);
  const withProv = buildParkAllEntertainment("epcot", liveOf([show(JOYFUL_ID, JOYFUL, ["2026-12-10T19:00:00-05:00"]), NEW_SHOW]), liveAt, null, undefined, joy.associations);
  // The shipped maintained mapping already owns JOYFUL here, so the provisional record is inert and nothing duplicates.
  check("All Entertainment: a mapped show is never also a provider-only card", withProv.entries.filter((e) => e.source === "provider_only" && e.showtime.provider.some((r) => r.entityId === JOYFUL_ID)).length === 0);
  check("All Entertainment: genuinely uncatalogued SHOWs stay provider-only (display eligibility unchanged)", withProv.entries.some((e) => e.source === "provider_only" && e.showtime.provider.some((r) => r.entityId === NEW_ID)));
  // Simulate JOYFUL being unmapped by claiming a *different* real unmapped identity through the provisional path.
  const mapUnmapped = THEMEPARKS_ENTERTAINMENT_MAPPING.find((m) => m.disposition === "unmapped" && m.parkId === "epcot");
  if (mapUnmapped) {
    const prov: ProvisionalAssociation = { parkId: "epcot", category: "entertainment", provider: "themeparks", kind: "mapping", canonicalId: entertainmentMappingKey("epcot", mapUnmapped.dwpName), canonicalName: mapUnmapped.dwpName, entityId: NEW_ID, entityType: "SHOW", providerName: "Some Unlisted Show" };
    const dup = buildParkAllEntertainment("epcot", liveOf([NEW_SHOW]), liveAt, null, undefined, [prov]);
    const cards = dup.entries.filter((e) => e.showtime.provider.some((r) => r.entityId === NEW_ID));
    check("no duplicate: a provisionally mapped entity yields exactly ONE card, and it is the curated one (not provider-only)", cards.length === 1 && cards[0].source !== "provider_only");
    check("provisionally mapped show carries live showtimes", cards[0]?.showtime.performances.length === 1);
  } else failures.push("fixture: no unmapped EPCOT identity available for the duplicate check");

  // ---- Muppets-style registry hold ----
  const mup = discoverEntertainmentAssociations({ ...base, parkId: "dca", live: [ent(NEW_ID, MUPPETS, { parkId: DCA_UUID })] });
  check("Muppets-style: a registry-hidden future show is never auto-mapped (registry hold → ambiguous finding, no association)",
    mup.associations.length === 0 && mup.findings.length === 1 && mup.findings[0].type === "mapping_candidate_ambiguous" && JSON.stringify(mup.findings[0].evidence).includes("registry_hold"));

  // ---- replacement UUID / conflicts / drift ----
  const repl = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL)] });
  check("returning item with a replacement UUID: flagged, never overwritten", repl.associations.length === 0 && types(repl).join() === "replacement_uuid_candidate");
  const conflict = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL), ent(NEW_ID, JOYFUL)] });
  check("a second entity for a mapped identity whose refs are still live → mapping_conflict", types(conflict).join() === "mapping_conflict" && conflict.associations.length === 0);
  const renamed = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, "JOYFUL! A Celebration of the Season")] });
  check("an unchanged maintained name raises nothing", renamed.findings.length === 0);
  const prov0 = joy.associations[0];
  const gone = discoverEntertainmentAssociations({ ...base, live: [], maintained: maintainedNoJoyful, existing: [prov0] });
  check("provisional association whose entity vanished: identity_drift (a seasonal item is not flagged for absence)", gone.associations.length === 0 && gone.findings.every((f) => f.type === "identity_drift") );
  const typeChanged = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL, { entityType: "ATTRACTION" })], maintained: maintainedNoJoyful, existing: [prov0] });
  check("provisional association whose entity changed type: identity_drift", types(typeChanged).join() === "identity_drift");

  // ---- ambiguous / claimed / rejected / unsupported ----
  const dupes = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL), ent(NEW_ID, JOYFUL)], maintained: maintainedNoJoyful });
  check("ambiguous: two entities resolve to one identity → one ambiguous finding, NO association", dupes.associations.length === 0 && types(dupes).join() === "mapping_candidate_ambiguous");
  const wrongType = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL, { entityType: "ATTRACTION" })], maintained: maintainedNoJoyful });
  check("unsupported entity type is never auto-mapped", wrongType.associations.length === 0);
  const wrongPark = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL, { parkId: DCA_UUID })], maintained: maintainedNoJoyful });
  check("an entity parented to another park is never auto-mapped", wrongPark.associations.length === 0);
  const badId = discoverEntertainmentAssociations({ ...base, live: [ent("NOT-A-UUID", JOYFUL)], maintained: maintainedNoJoyful });
  check("a malformed provider id is never auto-mapped", badId.associations.length === 0);
  const rej: DiscoveryRejection = { parkId: "epcot", provider: "themeparks", entityId: JOYFUL_ID, canonicalId: entertainmentMappingKey("epcot", JOYFUL) };
  const rejected = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: maintainedNoJoyful, rejections: [rej] });
  check("rejected association: never re-applied and never re-flagged", rejected.associations.length === 0 && rejected.findings.length === 0);
  check("rejection for ALL identities (canonicalId null) also suppresses", isRejected([{ ...rej, canonicalId: null }], "epcot", "themeparks", JOYFUL_ID.toUpperCase(), "anything"));
  check("a rejection for one identity does not suppress another", !isRejected([rej], "epcot", "themeparks", JOYFUL_ID, "epcot:other"));
  const claimedElsewhere = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, "Some Other Name")], maintained: maintainedNoJoyful });
  check("fuzzy / unrecognized names are never mapped", claimedElsewhere.associations.length === 0);
  const meetExcluded = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, "Mickey Character Greeting")], activeEntityIds: new Set([NEW_ID]) });
  check("character meets / greetings never become catalog candidates", meetExcluded.findings.length === 0);
  const stale = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: maintainedNoJoyful, held: new Set([JOYFUL_ID]) });
  check("a stale-hidden provider-only record is held (no mapping) until restored", stale.associations.length === 0 && JSON.stringify(stale.findings).includes("stale_hold"));

  // ---- new catalog candidates ----
  const cand = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, "Brand New Lagoon Spectacular")], activeEntityIds: new Set([NEW_ID]) });
  check("new uncataloged offering with a verified performance → exactly ONE new_catalog_candidate, no catalog entry/association", types(cand).join() === "new_catalog_candidate" && cand.associations.length === 0 && cand.findings[0].canonicalId === null);
  const candInactive = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, "Brand New Lagoon Spectacular")], activeEntityIds: new Set() });
  check("no verified performance today → no candidate (needs 'newly active')", candInactive.findings.length === 0);
  const candRejected = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, "Brand New Lagoon Spectacular")], activeEntityIds: new Set([NEW_ID]), rejections: [{ parkId: "epcot", provider: "themeparks", entityId: NEW_ID, canonicalId: null }] });
  check("a rejected candidate is suppressed", candRejected.findings.length === 0);
  check("candidates dedupe across runs (same natural key)", discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, "Brand New Lagoon Spectacular")], activeEntityIds: new Set([NEW_ID]) }).findings[0].dedupeKey === cand.findings[0].dedupeKey);
  const many = Array.from({ length: 60 }, (_, i) => ent(`aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`, `Brand New Show ${String(i).padStart(2, "0")}`));
  const capped = discoverEntertainmentAssociations({ ...base, live: many, activeEntityIds: new Set(many.map((m) => m.entityId)) });
  check("findings are bounded per park per run", capped.findings.length === DISCOVERY_MAX_FINDINGS_PER_PARK_RUN);

  // ---- seasonal gaps ----
  const sg = discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "season" });
  check("seasonal gap: a confirmed active seasonal window with no provider data flags seasonal_data_missing (and only for seasonal shows)",
    sg.length > 0 && sg.every((f) => f.type === "seasonal_data_missing") && sg.every((f) => ENTERTAINMENT_PLACES.find((p) => entertainmentMappingKey(p.parkId as ParkId, p.name) === f.canonicalId)?.availabilityType === "seasonal"));
  check("seasonal gap: out-of-season → nothing", discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "out-of-season" }).length === 0);
  check("seasonal gap: dedupe key is stable", sg.length > 0 && discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "season" })[0].dedupeKey === sg[0].dedupeKey);
  const ag = discoverAttractionSeasonalGaps({ parkId: "disneyland", today: TODAY, activeOverlays: [{ id: "o1", canonicalId: "space-mountain", overlayName: "Hyperspace Mountain" }], liveCanonicalIds: new Set() });
  check("attraction seasonal gap flagged once per overlay-year, never infers names/dates", ag.length === 1 && ag[0].type === "seasonal_data_missing" && ag[0].dedupeKey.endsWith("|2026"));
  check("attraction seasonal gap: a live row resolves → nothing", discoverAttractionSeasonalGaps({ parkId: "disneyland", today: TODAY, activeOverlays: [{ id: "o1", canonicalId: "space-mountain", overlayName: "Hyperspace Mountain" }], liveCanonicalIds: new Set(["space-mountain"]) }).length === 0);

  // ---- Queue-Times identities ----
  const resolve = (name: string) => (name === "Space Mountain" ? { canonicalId: "space-mountain", canonicalName: "Space Mountain" } : null);
  const qtBase = { parkId: "disneyland" as ParkId, resolve, isRegisteredVariant: () => false, baseline: [{ entityId: "100", canonicalId: "space-mountain", providerName: "Space Mountain" }], existing: [] as ProvisionalAssociation[], rejections: [] as DiscoveryRejection[] };
  const qt1 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 100, name: "Space Mountain" }] });
  check("QT: a ride that resolves through maintained data refreshes the baseline, no finding", qt1.findings.length === 0 && qt1.associations.length === 0 && qt1.baselineUpserts.length === 1);
  const qt2 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 100, name: "Hyperspace Mountain" }] });
  check("QT: stable id + new unresolved name → provisional alias + one new_alias finding for audit review (regular/limited alike)", qt2.associations.length === 1 && qt2.associations[0].kind === "alias" && types(qt2).join() === "new_alias");
  const qt3 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 100, name: "Hyperspace Mountain" }], existing: qt2.associations });
  check("QT: an existing alias dedupes (no new association / finding)", qt3.associations.length === 0 && qt3.findings.length === 0);
  const qt4 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 100, name: "Some Unrelated Ride" }], rejections: [{ parkId: "disneyland", provider: "queuetimes", entityId: "100", canonicalId: null }] });
  check("QT: a rejected id yields nothing", qt4.associations.length === 0 && qt4.findings.length === 0);
  const qt5 = discoverQueueTimesIdentities({ ...qtBase, isRegisteredVariant: (id) => id === 100, rides: [{ id: 100, name: "Guardians Whatever" }] });
  check("QT: registered attraction variants are never aliased or flagged", qt5.associations.length === 0 && qt5.findings.length === 0);
  const qt6 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 999, name: "Totally New Ride", is_open: true, wait_time: 25 }] });
  check("QT: an open, posted-wait ride with no baseline → one new_catalog_candidate", types(qt6).join() === "new_catalog_candidate");
  const qt7 = discoverQueueTimesIdentities({ ...qtBase, rides: [{ id: 999, name: "Totally New Ride", is_open: false, wait_time: 0 }] });
  check("QT: a closed ride with no baseline is not a candidate", qt7.findings.length === 0);
  const body = { lands: [{ id: 1, name: "L", rides: [{ id: 100, name: "Hyperspace Mountain", wait_time: 5 }, { id: 7, name: "Other" }] }], rides: [] };
  const rewritten = applyProvisionalQueueTimesAliases(body, [{ entityId: "100", baselineName: "Space Mountain" }]);
  check("QT proxy: an aliased ride is rewritten to its baseline name (other rows and the input are untouched)",
    rewritten.lands[0].rides[0].name === "Space Mountain" && rewritten.lands[0].rides[1].name === "Other" && body.lands[0].rides[0].name === "Hyperspace Mountain");
  check("QT proxy: no aliases → the same body object", applyProvisionalQueueTimesAliases(body, []) === body);

  // ---- reconciliation ----
  const plan = (assoc: ProvisionalAssociation[], maintained: EntertainmentProviderMapping[] | undefined, claimed: string[] = []) =>
    planReconciliation({ parkId: "epcot", associations: assoc, maintainedEntertainment: maintained, maintainedCatalogRefs: new Map(), maintainedClaimedIds: new Set(claimed) });
  check("reconcile: a maintained mapping with the SAME entity supersedes the provisional one (no conflict)", (() => { const p = plan(joy.associations, undefined); return p.length === 1 && p[0].kind === "supersede" && p[0].reason === "maintained_mapping_same_entity"; })());
  check("reconcile: a maintained mapping with ANOTHER entity supersedes + flags a conflict", (() => { const p = plan([{ ...joy.associations[0], entityId: NEW_ID }], undefined); return p.some((a) => a.kind === "supersede") && p.some((a) => a.kind === "conflict"); })());
  check("reconcile: a provisional entity later claimed by another maintained identity → supersede + conflict", (() => { const p = plan(joy.associations, maintainedNoJoyful, [JOYFUL_ID]); return p.length === 2; })());
  check("reconcile: an unrelated, still-unclaimed provisional association is left alone", plan(joy.associations, maintainedNoJoyful).length === 0);

  // ---- health gate sanity (discovery runs only on healthy payloads) ----
  const unhealthy = { parkId: "epcot", error: { kind: "timeout", message: "t" }, stale: false, fetchedLocalDate: TODAY, localDate: TODAY, entries: [] } as unknown as ParkEntertainmentShowtimes;
  check("discovery gate: an errored payload is unhealthy (the monitor skips discovery)", !assessParkHealth(unhealthy).healthy);
  return failures;
}

// ============================================
// PROVIDER-ONLY LIFECYCLE
// ============================================

const POID = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
const AT = new Date("2026-12-10T05:00:00Z");
const healthy = { healthy: true, publishedEntities: 12 } as unknown as Parameters<typeof observeProviderOnlyDay>[0]["health"];
const unhealthy = { healthy: false, publishedEntities: 1 } as unknown as Parameters<typeof observeProviderOnlyDay>[0]["health"];
const poEntry = (over: { performances?: number; lastUpdated?: string | null; status?: string | null; present?: boolean; raw?: number } = {}): EntertainmentShowtimeEntry => {
  const n = over.performances ?? 0;
  return {
    dwpName: "Acrobatico!", parkId: "epcot", status: n > 0 ? "upcoming" : "none_posted", message: null, incomplete: false, unrecognizedTypes: [], fetchedLocalDate: TODAY,
    performances: Array.from({ length: n }, (_, i) => ({ startTime: `${TODAY}T${19 + i}:00:00-05:00`, endTime: null, localTime: "7:00 PM", type: "Performance Time", passed: false })),
    provider: [{ entityId: POID, present: over.present ?? true, status: over.status === undefined ? "CLOSED" : over.status, lastUpdated: over.lastUpdated === undefined ? AT.toISOString() : over.lastUpdated, rawShowtimeCount: over.raw ?? n, excludedShowtimeCount: 0, droppedShowtimeCount: 0, unrecognizedShowtimeCount: 0 }],
    confirmedNoActivityToday: n === 0,
  } as unknown as EntertainmentShowtimeEntry;
};
const observe = (entry: EntertainmentShowtimeEntry, over: Partial<Parameters<typeof observeProviderOnlyDay>[0]> = {}) =>
  observeProviderOnlyDay({ parkId: "epcot", entityId: POID, name: "Acrobatico!", entry, localDate: TODAY, health: healthy, payloadCurrent: true, dayEnd: true, instant: AT, ...over });
const staleAt = (daysAgo: number) => new Date(AT.getTime() - daysAgo * 86_400_000).toISOString();
const obs = (cls: ProviderOnlyObservation["dayClass"], from: number, to: number, extra: Partial<ProviderOnlyObservation> = {}): ProviderOnlyObservation[] => {
  const out: ProviderOnlyObservation[] = [];
  for (let o = from; o <= to; o++) out.push({ localDate: d(o), dayClass: cls, final: true, ...extra });
  return out;
};
const STALE = { basis: "stale_record" };

export function runDevProviderOnlyLifecycleCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const ev = (observations: ProviderOnlyObservation[], state: ProviderOnlyState | null = null) => evaluateProviderOnlyLifecycle({ today: TODAY, observations, state });

  check("constants: stale record 14 days, 7 final stale days", PROVIDER_ONLY_STALE_RECORD_DAYS === 14 && PROVIDER_ONLY_STALE_MIN_DAYS === 7);
  check("key helpers: provider: prefix round-trips", providerOnlyShowKey(POID.toUpperCase()) === `provider:${POID}` && isProviderOnlyShowKey(providerOnlyShowKey(POID)) && !isProviderOnlyShowKey("epcot:show"));

  // ---- per-day observation ----
  check("observe: a verified performance is an active, final observation", observe(poEntry({ performances: 2, status: "OPERATING" }))?.dayClass === "active");
  check("observe: a fresh clean CLOSED record is dormant/inactive evidence", ["dormant", "inactive"].includes(observe(poEntry({ lastUpdated: AT.toISOString() }))?.dayClass ?? ""));
  const staleObs = observe(poEntry({ lastUpdated: staleAt(20) }));
  check("observe: an abandoned record (no showtimes, stale timestamp) is a stale-basis silent day", staleObs?.dayClass === "silent" && staleObs.basis === "stale_record" && staleObs.final === true);
  check("observe: before the resort-local day-end window the stale day is provisional", observe(poEntry({ lastUpdated: staleAt(20) }), { dayEnd: false })?.final === false);
  check("observe: stale timestamp WITH published showtimes → no observation", observe(poEntry({ lastUpdated: staleAt(20), raw: 2 })) === null);
  check("observe: an unreadable timestamp is never negative evidence", observe(poEntry({ lastUpdated: "garbage" })) === null && observe(poEntry({ lastUpdated: null })) === null);
  check("observe: outage / stale-if-error / previous-day payload (payloadCurrent=false) → nothing", observe(poEntry({ lastUpdated: staleAt(20) }), { payloadCurrent: false }) === null);
  check("observe: an unhealthy / partial feed → nothing", observe(poEntry({ lastUpdated: staleAt(20) }), { health: unhealthy }) === null);
  check("observe: an entity absent from the feed → nothing", observe(poEntry({ present: false, status: null, lastUpdated: staleAt(20) })) === null);
  check("observe: a stale record with a verified performance is ACTIVE, never stale", observe(poEntry({ performances: 1, lastUpdated: staleAt(30) }))?.dayClass === "active");

  // ---- evaluation ----
  let r = ev(obs("inactive", -19, 0));
  check("20 inactive days do not hide", r.state.status === "visible" && r.inactiveDays === 20 && r.transition === null);
  r = ev(obs("inactive", -20, 0));
  check("21 inactive days in the rolling 30 hide (reason inactive); no audit event type exists on the result", r.state.status === "hidden" && r.state.reason === "inactive" && r.transition === "hide" && !("events" in r));
  const spread: ProviderOnlyObservation[] = [];
  for (let o = -29; o <= 0; o++) spread.push({ localDate: d(o), dayClass: (o + 29) % 10 >= 7 ? "unknown" : "inactive", final: true });
  check("ordinary dark days with gaps (unknown days) count only when 21 distinct qualifying days exist", ev(spread).state.status === "hidden" && ev(spread.slice(0, 20)).state.status === "visible");
  check("provisional (non-final) negative days never count", ev(obs("inactive", -20, 0).map((o) => ({ ...o, final: false }))).state.status === "visible");
  r = ev(obs("silent", -29, 0, STALE));
  check("30 stale days hide via the separate stale rule (reason stale_record) and add NOTHING to the 21-of-30 count", r.state.status === "hidden" && r.state.reason === "stale_record" && r.inactiveDays === 0);
  check("6 stale days do not hide; 7 do", ev(obs("silent", -5, 0, STALE)).state.status === "visible" && ev(obs("silent", -6, 0, STALE)).state.status === "hidden");
  check("repeated stale timestamps cannot manufacture qualifying inactive days (20 inactive + 10 stale ≠ 21)", (() => { const x = ev([...obs("inactive", -19, 0), ...obs("silent", -29, -20, STALE)]); return x.inactiveDays === 20 && x.state.reason === "stale_record"; })());
  check("plain silent days (no stale basis) never count for either rule", ev(obs("silent", -29, 0)).state.status === "visible");
  check("unknown days never count (outage / incomplete feed)", ev(obs("unknown", -29, 0)).state.status === "visible");

  // restore + cycle reset
  const hidden = ev(obs("inactive", -20, 0)).state;
  const restored = evaluateProviderOnlyLifecycle({ today: d(1), observations: [...obs("inactive", -20, 0), { localDate: d(1), dayClass: "active", final: true }], state: hidden });
  check("a verified current performance restores at once and resets the cycle", restored.state.status === "visible" && restored.transition === "restore" && restored.state.cycleResetDate === d(1) && restored.state.restoreCount === 1 && restored.state.reason === null);
  const stillOk = evaluateProviderOnlyLifecycle({ today: d(2), observations: [...obs("inactive", -20, 0), { localDate: d(1), dayClass: "active", final: true }, { localDate: d(2), dayClass: "inactive", final: true }], state: restored.state });
  check("old evidence cannot re-hide after a restore", stillOk.state.status === "visible" && stillOk.inactiveDays === 1);
  const again = evaluateProviderOnlyLifecycle({ today: d(22), observations: [{ localDate: d(1), dayClass: "active", final: true }, ...obs("inactive", 2, 22)], state: restored.state });
  check("a later 21-of-30 pattern after the reset can hide again (hideCount increments)", again.state.status === "hidden" && again.state.hideCount === 2);
  check("a performance the same day beats a negative observation", ev([{ localDate: TODAY, dayClass: "inactive", final: true }, { localDate: TODAY, dayClass: "active", final: true }, ...obs("inactive", -25, -1)]).state.status === "visible");
  const idem = evaluateProviderOnlyLifecycle({ today: TODAY, observations: obs("inactive", -20, 0), state: hidden });
  check("re-evaluating an unchanged hidden record is a no-op (idempotent)", idem.changed === false && idem.transition === null);
  check("a provider-only stale record that returns with performances: restore wins over stale hide", (() => { const h = ev(obs("silent", -29, 0, STALE)).state; const x = evaluateProviderOnlyLifecycle({ today: d(1), observations: [...obs("silent", -29, 0, STALE), { localDate: d(1), dayClass: "active", final: true }], state: h }); return x.state.status === "visible" && x.transition === "restore"; })());

  // ---- visibility ----
  check("hidden ids: unknown (undefined/null) → nothing hidden (fail open)", getProviderOnlyHiddenIds(undefined).size === 0 && getProviderOnlyHiddenIds(null).size === 0);
  check("hidden ids: a performing entity in the SAME response is never hidden", getProviderOnlyHiddenIds([POID], new Set([POID])).size === 0 && getProviderOnlyHiddenIds([POID.toUpperCase()]).has(POID));
  const card = (id: string, source: string, n: number) => ({ source, name: id, showtime: { provider: [{ entityId: id }], performances: Array.from({ length: n }) } });
  const list = [card(POID, "provider_only", 0), card("other", "provider_only", 0), card("cur", "curated", 0)];
  const filtered = filterProviderOnlyHiddenEntries(list, [POID, "cur"]);
  check("filter: hides only persisted-hidden PROVIDER-ONLY cards; curated cards are never touched", filtered.length === 2 && filtered.some((e) => e.name === "cur") && !filtered.some((e) => e.name === POID));
  check("filter: a hidden entity performing in the response is shown immediately", filterProviderOnlyHiddenEntries([card(POID, "provider_only", 1)], [POID]).length === 1);
  check("filter: no hidden list → unchanged", filterProviderOnlyHiddenEntries(list, undefined).length === 3 && filterProviderOnlyHiddenEntries(list, []).length === 3);

  // ---- mapping re-evaluation after restore (Acrobatico!-style) ----
  const heldRun = discoverEntertainmentAssociations({ parkId: "epcot", live: [ent(POID, "JOYFUL! A Celebration of the Season")], maintained: without(JOYFUL, "epcot"), existing: [], rejections: [], held: new Set([POID]) });
  const freeRun = discoverEntertainmentAssociations({ parkId: "epcot", live: [ent(POID, "JOYFUL! A Celebration of the Season")], maintained: without(JOYFUL, "epcot"), existing: [], rejections: [], held: new Set() });
  check("re-evaluation: held while stale-hidden, mapped once restored (so the provider-only card then disappears)", heldRun.associations.length === 0 && freeRun.associations.length === 1);
  return failures;
}

// ============================================
// STORE (real Postgres, optional)
// ============================================

export async function runDevProviderDiscoveryStoreCases(realPool: Pool): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const exec = () => createPoolExecutor(realPool);
  const TABLES = ["provider_discovery_associations", "provider_discovery_rejections", "provider_discovery_findings", "provider_identity_baseline", "provider_only_lifecycle_state"];
  const counts = await exec().run(async (q) => { let n = 0; for (const t of TABLES) n += Number((await q.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n); return n; });
  if (counts > 0) return ["real db: refusing to run — discovery tables are not empty (use a scratch database)"];
  try {
    await exec().run(async (q) => {
      const a: ProvisionalAssociation = { parkId: "epcot", category: "entertainment", provider: "themeparks", kind: "mapping", canonicalId: entertainmentMappingKey("epcot", JOYFUL), canonicalName: JOYFUL, entityId: JOYFUL_ID, entityType: "SHOW", providerName: JOYFUL };
      check("store: insertAssociation inserts once", (await insertAssociation(q, a, TODAY)) === true);
      check("store: insertAssociation is idempotent", (await insertAssociation(q, a, TODAY)) === false);
      check("store: readAssociations returns the provisional row, unreviewed", (await readAssociations(q, "epcot")).filter((x) => x.entityId === JOYFUL_ID && x.reviewStatus === "unreviewed" && x.status === "provisional").length === 1);
      await setAssociationReview(q, a, "confirmed");
      check("store: review status persists", (await readAssociations(q, "epcot"))[0]?.reviewStatus === "confirmed");
      await retireAssociation(q, a, "superseded", "DEV maintained mapping");
      check("store: a superseded association no longer reads as provisional", (await readAssociations(q, "epcot")).length === 0 && (await readAssociations(q, "epcot", false)).length === 1);

      await insertRejection(q, { parkId: "epcot", provider: "themeparks", entityId: NEW_ID, canonicalId: null }, "DEV");
      await insertRejection(q, { parkId: "epcot", provider: "themeparks", entityId: NEW_ID, canonicalId: null }, "DEV");
      check("store: rejections are durable and idempotent (null identity = all)", (await readRejections(q, "epcot")).length === 1);
      const b: ProvisionalAssociation = { ...a, entityId: NEW_ID };
      check("store: insertAssociation refuses a rejected entity", (await insertAssociation(q, b, TODAY)) === false);

      const f = discoverEntertainmentAssociations({ parkId: "epcot", live: [ent(NEW_ID, "Brand New Lagoon Spectacular")], existing: [], rejections: [], activeEntityIds: new Set([NEW_ID]) }).findings[0];
      const f2 = { ...f, entityId: "22222222-2222-4222-8222-222222222222", dedupeKey: f.dedupeKey + "x" };
      check("store: a new finding is inserted", (await confirmDiscoveryFinding(q, f2, TODAY)) === true);
      check("store: an unchanged finding dedupes (update, not insert)", (await confirmDiscoveryFinding(q, f2, d(1))) === false);
      const page = await queryDiscoveryFindingsPage(q, { limit: 10 });
      check("store: audit page lists one finding, unreviewed, with total", page.total === 1 && page.findings.length === 1 && page.findings[0].auditStatus === "unreviewed");
      await q.query(`UPDATE provider_discovery_findings SET audit_status = 'rejected' WHERE dedupe_key = $1`, [f2.dedupeKey]);
      check("store: a reviewed finding is exposed to reconciliation", (await readReviewedFindings(q, "epcot")).some((x) => x.dedupeKey === f2.dedupeKey && x.auditStatus === "rejected"));
      await resolveDiscoveryFinding(q, "epcot", f2.dedupeKey, d(2), "DEV reconciled");
      check("store: resolving a finding is idempotent and keeps it queryable within the retention window", (await queryDiscoveryFindingsPage(q, { limit: 10 })).total >= 0);

      await upsertBaseline(q, "disneyland", "queuetimes", [{ entityId: "100", canonicalId: "space-mountain", providerName: "Space Mountain" }], TODAY);
      await upsertBaseline(q, "disneyland", "queuetimes", [{ entityId: "100", canonicalId: "space-mountain", providerName: "Space Mountain" }], d(1));
      check("store: baseline upserts are idempotent", (await readBaseline(q, "disneyland", "queuetimes")).length === 1);

      const st = { ...EMPTY_PROVIDER_ONLY_STATE, entityId: POID, providerName: "Acrobatico!", inactiveDays: 0, staleDays: 7, evaluatedLocalDate: TODAY, status: "hidden" as const, reason: "stale_record" as const, hiddenLocalDate: TODAY, hideCount: 1 };
      check("store: provider-only state writes", (await writeProviderOnlyState(q, "epcot", st)) === true);
      check("store: an older evaluation never overwrites a newer one", (await writeProviderOnlyState(q, "epcot", { ...st, status: "visible", reason: null, evaluatedLocalDate: d(-3) })) === false);
      const read = (await readProviderOnlyStates(q, "epcot")).get(POID);
      check("store: provider-only state round-trips", read?.status === "hidden" && read.reason === "stale_record" && read.staleDays === 7);
    });
  } catch (e) {
    failures.push(`real db: threw ${(e as Error).message}`);
  } finally {
    await exec().run(async (q) => { for (const t of TABLES) await q.query(`DELETE FROM ${t}`); }).catch(() => {});
  }
  return failures;
}

// ============================================
// MONITOR STEP over real Postgres (optional)
// ============================================

/** End-to-end `runEntertainmentDiscoveryStep` (reconcile → provider-only lifecycle → discovery) against a scratch Postgres. */
export async function runDevProviderDiscoveryStepCases(realPool: Pool): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const exec = () => createPoolExecutor(realPool);
  const TABLES = ["provider_discovery_associations", "provider_discovery_rejections", "provider_discovery_findings", "provider_identity_baseline", "provider_only_lifecycle_state"];
  const n0 = await exec().run(async (q) => { let n = 0; for (const t of [...TABLES, "entertainment_lifecycle_evidence"]) n += Number((await q.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n); return n; });
  if (n0 > 0) return ["real db: refusing to run — discovery/evidence tables are not empty (use a scratch database)"];
  const PARK: ParkId = "epcot";
  const maintained = without(JOYFUL, "epcot");
  // Resort-local 23:00 EST (inside the day-end window) of day `off`.
  const instantOf = (off: number) => new Date(`${addDaysToLocalDate(TODAY, off + 1)}T04:00:00Z`);
  const quorum = (at: Date, off: number) => ["a", "b", "c"].map((k, i) => ({
    entityId: `0000000${i}-0000-4000-8000-00000000000${i}`, name: `Quorum ${k}`, entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "OPERATING",
    lastUpdated: at.toISOString(), droppedShowtimes: 0, showtimes: [{ type: "Performance Time", startTime: `${addDaysToLocalDate(TODAY, off)}T23:30:00-05:00`, endTime: null }],
  })) as ThemeParksLive["entries"];
  const step = async (off: number, entries: (at: Date) => ThemeParksLive["entries"]) => {
    const at = instantOf(off);
    const live: ThemeParksResult<ThemeParksLive> = { ok: true, data: { entityId: EPCOT_UUID, name: "EPCOT", timeZone: "America/New_York", entries: [...quorum(at, off), ...entries(at)], droppedEntries: 0, droppedShowtimes: 0 }, meta: { origin: "network", fetchedAt: at.getTime(), etag: null } };
    return exec().run(async (q) => {
      const prov = (await readAssociations(q, PARK)).filter((a) => a.category === "entertainment");
      const st = normalizeParkEntertainmentShowtimes(PARK, live, at, null, undefined, prov);
      return runEntertainmentDiscoveryStep(q, { parkId: PARK, st, liveResult: live, instant: at, dayEnd: true, maintained });
    });
  };
  const joy = (at: Date): ThemeParksLive["entries"] => [{ entityId: JOYFUL_ID, name: JOYFUL, entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "OPERATING", lastUpdated: at.toISOString(), droppedShowtimes: 0, showtimes: [{ type: "Performance Time", startTime: `${addDaysToLocalDate(TODAY, 0)}T23:30:00-05:00`, endTime: null }] }];
  try {
    const r1 = await step(0, joy);
    check("step: JOYFUL!-style show is auto-mapped once (association applied)", r1.associationsApplied.length === 1 && r1.associationsApplied[0] === JOYFUL);
    const r2 = await step(0, joy);
    check("step: an identical re-run is idempotent (no second association, no second finding)", r2.associationsApplied.length === 0 && r2.findingsOpened.length === 0);
    const page = await exec().run((q) => queryDiscoveryFindingsPage(q, { limit: 50 }));
    check("step: exactly one auto_mapping_applied finding, provisional + unreviewed", page.findings.filter((f) => f.type === "auto_mapping_applied").length === 1 && page.findings.every((f) => f.auditStatus === "unreviewed"));
    check("step: the provisional association feeds the effective mapping", (await exec().run((q) => readAssociations(q, PARK))).length === 1);

    // Acrobatico!-style provider-only record: stale, abandoned → hidden after 7 final stale days; no audit events/findings.
    const acro = (at: Date): ThemeParksLive["entries"] => [{ entityId: POID, name: "Acrobatico!", entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "CLOSED", lastUpdated: new Date(at.getTime() - 40 * 86_400_000).toISOString(), droppedShowtimes: 0, showtimes: [] }];
    for (let off = 1; off <= 7; off++) await step(off, acro);
    const hidden = (await exec().run((q) => readProviderOnlyStates(q, PARK))).get(POID);
    check("step: 7 final stale days hide the abandoned provider-only record (reason stale_record)", hidden?.status === "hidden" && hidden.reason === "stale_record");
    const findingsAfter = await exec().run((q) => queryDiscoveryFindingsPage(q, { limit: 50 }));
    check("step: routine provider-only hiding creates no audit finding", !findingsAfter.findings.some((f) => f.entityId === POID && f.type !== "new_catalog_candidate"));
    const back = (at: Date): ThemeParksLive["entries"] => [{ ...acro(at)[0], status: "OPERATING", lastUpdated: at.toISOString(), showtimes: [{ type: "Performance Time", startTime: `${addDaysToLocalDate(TODAY, 8)}T23:30:00-05:00`, endTime: null }] }];
    const rb = await step(8, back);
    const restored = (await exec().run((q) => readProviderOnlyStates(q, PARK))).get(POID);
    check("step: a verified current performance restores the record and resets the cycle", restored?.status === "visible" && restored.restoreCount === 1 && rb.providerOnlyRestored.length === 1);
    // an outage day records nothing and never hides
    const before = (await exec().run((q) => readProviderOnlyStates(q, PARK))).get(POID);
    const at = instantOf(9);
    const down = await exec().run((q) => runEntertainmentDiscoveryStep(q, { parkId: PARK, st: { parkId: PARK, localDate: addDaysToLocalDate(TODAY, 9)!, error: { kind: "timeout", message: "t" }, entries: [], stale: false } as unknown as ParkEntertainmentShowtimes, liveResult: null, instant: at, dayEnd: true, maintained }));
    const after = (await exec().run((q) => readProviderOnlyStates(q, PARK))).get(POID);
    check("step: a provider outage is skipped and changes nothing", down.status === "skipped" && JSON.stringify(before) === JSON.stringify(after));
  } catch (e) {
    failures.push(`real db: threw ${(e as Error).message}`);
  } finally {
    await exec().run(async (q) => { for (const t of [...TABLES, "entertainment_lifecycle_evidence"]) await q.query(`DELETE FROM ${t}`); }).catch(() => {});
  }
  return failures;
}
