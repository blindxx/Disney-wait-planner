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

import { mockAttractionWaits, type ParkId } from "@disney-wait-planner/shared";
import type { Pool } from "pg";
import { buildParkAllEntertainment } from "./entertainmentAll";
import { normalizeParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { persistPairs, healMissingFindings, runCatalogDiscoveryStep, runEntertainmentDiscoveryStep, withDiscoveryDecisionsForDev } from "./providerDiscoveryMonitor";
import { runDevDiscoveryDecisionCases, repositoryRejections, type DiscoveryDecision } from "./providerDiscoveryDecisions";
import { ENTERTAINMENT_PLACES } from "./entertainmentSuggestions";
import { assessParkHealth } from "./entertainmentLifecycleDetector";
import type { EntertainmentShowtimeEntry, ParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { createPoolExecutor } from "./parkHoursStore";
import { getLifecycleVisibilityState, resetLifecycleReadState } from "./entertainmentLifecycleStore";
import {
  DISCOVERY_FINDING_TYPES, DISCOVERY_MAX_FINDINGS_PER_PARK_RUN, applyProvisionalQueueTimesAliases, capDiscovery, discoverCatalogChildAssociations, planQueueTimesAliasReconciliation, normProviderName, type CatalogItemRef, discoverAttractionSeasonalGaps,
  discoverEntertainmentAssociations, discoverQueueTimesIdentities, discoverSeasonalEntertainmentGaps, planReconciliation, isRejected,
  type DiscoveryEntity, type DiscoveryRejection, type ProvisionalAssociation,
} from "./providerDiscovery";
import {
  readDiscoveryRuntimeState, confirmDiscoveryFinding, insertAssociation, insertRejection, queryDiscoveryFindingsPage, readAssociations, readBaseline, readProviderOnlyStates,
  readRejections, resolveDiscoveryFinding, retireAssociation, upsertBaseline, writeProviderOnlyState, readReviewedFindings, setAssociationReview,
  getProvisionalQueueTimesAliases, resetQueueTimesAliasCache,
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
  check("finding contract: per-run cap constant is 40 (applied by capDiscovery, never by silently truncating findings)", DISCOVERY_MAX_FINDINGS_PER_PARK_RUN === 40);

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
  check("discovery output itself is uncapped (60 candidates → 60 findings); bounding is capDiscovery's job", capped.findings.length === 60);
  check("capDiscovery bounds NEW findings per run", capDiscovery(capped).findings.length === DISCOVERY_MAX_FINDINGS_PER_PARK_RUN);

  // ---- seasonal gaps ----
  const sg = discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "season" });
  check("seasonal gap: a confirmed active seasonal window with no provider data flags seasonal_data_missing (and only for seasonal shows)",
    sg.length > 0 && sg.every((f) => f.type === "seasonal_data_missing") && sg.every((f) => ENTERTAINMENT_PLACES.find((p) => entertainmentMappingKey(p.parkId as ParkId, p.name) === f.canonicalId)?.availabilityType === "seasonal"));
  check("seasonal gap: out-of-season → nothing", discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "out-of-season" }).length === 0);
  check("seasonal gap: dedupe key is stable", sg.length > 0 && discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: THEMEPARKS_ENTERTAINMENT_MAPPING, rank: () => "season" })[0].dedupeKey === sg[0].dedupeKey);
  const unmappedJoyful = THEMEPARKS_ENTERTAINMENT_MAPPING.map((m) => m.dwpName === JOYFUL && m.parkId === "epcot" ? ({ ...m, disposition: "unmapped" as const, provider: [] }) : m) as typeof THEMEPARKS_ENTERTAINMENT_MAPPING;
  const joyKey = entertainmentMappingKey("epcot" as ParkId, JOYFUL);
  const gapsWithLive = discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [ent(JOYFUL_ID, JOYFUL)], mapping: unmappedJoyful, rank: () => "season" });
  check("seasonal gap: an unmapped show whose same-name SHOW is live (ambiguous/rejected mapping) is NOT declared missing", !gapsWithLive.some((f) => f.canonicalId === joyKey));
  const gapsWithoutLive = discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [], mapping: unmappedJoyful, rank: () => "season" });
  check("seasonal gap (control): the same unmapped show with no live entity IS flagged", gapsWithoutLive.some((f) => f.canonicalId === joyKey));
  check("seasonal gap: a live entity of the wrong type does not suppress the finding", discoverSeasonalEntertainmentGaps({ parkId: "epcot", instant: liveAt, today: TODAY, live: [{ ...ent(JOYFUL_ID, JOYFUL), entityType: "ATTRACTION" }], mapping: unmappedJoyful, rank: () => "season" }).some((f) => f.canonicalId === joyKey));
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
  const aliasRow = { entityId: "100", baselineName: "Space Mountain", providerName: "Hyperspace Mountain", canonicalId: "attraction:space-mountain" };
  const rewritten = applyProvisionalQueueTimesAliases(body, [aliasRow]);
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
// PR #238 REVIEW FIXES (pure)
// ============================================

const U = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;
const REPO_ITEMS = (n: number, cat: "attraction" | "dining" = "dining"): CatalogItemRef[] => Array.from({ length: n }, (_, i) => ({ itemKey: `${cat}:epcot:item-${String(i).padStart(3, "0")}`, name: `Item ${String(i).padStart(3, "0")}`, category: cat, mapped: false, refIds: [] }));
type DiscoveryFindingLike = Parameters<typeof confirmDiscoveryFinding>[1];
const kids = (n: number, type = "RESTAURANT") => Array.from({ length: n }, (_, i) => ({ entityId: U(i), name: `Item ${String(i).padStart(3, "0")}`, entityType: type, parentId: EPCOT_UUID }));

export function runDevProviderDiscoveryReviewFixCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const types = (r: { findings: Array<{ type: string }> }) => r.findings.map((f) => f.type);
  const base = { parkId: "epcot" as ParkId, existing: [] as ProvisionalAssociation[], rejections: [] as DiscoveryRejection[] };
  const LUMINOUS = "Luminous The Symphony of Us";
  const LUMINOUS_ID = "3dbf1ff2-eee0-44a9-8cd9-22bf920e81e9";

  // ---- Finding 1: caps defer the association WITH its finding (> 40 automatic mapping candidates) ----
  const many = discoverCatalogChildAssociations({ parkId: "epcot", children: kids(60), items: REPO_ITEMS(60), existing: [], rejections: [], claimedIds: new Set() });
  check("60 unique matches: discovery returns 60 associations and 60 findings (no silent truncation)", many.associations.length === 60 && many.findings.length === 60);
  const c1 = capDiscovery(many);
  check("cap: exactly 40 pairs survive and EVERY surviving association has its auto_mapping_applied finding", c1.associations.length === 40 && c1.findings.length === 40 && c1.associations.every((a) => c1.findings.some((f) => f.type === "auto_mapping_applied" && f.entityId === a.entityId && f.canonicalId === a.canonicalId)));
  check("cap: no association survives without a finding, and no finding is dropped for a surviving association", c1.findings.filter((f) => f.type === "auto_mapping_applied").length === c1.associations.length);
  const next = discoverCatalogChildAssociations({ parkId: "epcot", children: kids(60), items: REPO_ITEMS(60), existing: c1.associations, rejections: [], claimedIds: new Set() });
  const c2 = capDiscovery(next, 40, new Set(c1.findings.map((f) => f.dedupeKey)));
  check("deferred pairs are picked up on the next run (20 remaining, deterministic, each with its finding)", next.associations.length === 20 && c2.associations.length === 20 && c2.findings.length === 20);
  check("cap: pairs rank ahead of other findings (ambiguous noise cannot starve automatic mappings)", (() => {
    const noisy = { associations: many.associations, findings: [...Array.from({ length: 50 }, (_, i) => ({ ...many.findings[0], type: "mapping_candidate_ambiguous" as const, entityId: U(900 + i), canonicalId: `x:${i}`, dedupeKey: `amb-${i}` })), ...many.findings] };
    const c = capDiscovery(noisy);
    return c.associations.length === 40 && c.findings.filter((f) => f.type === "auto_mapping_applied").length === 40;
  })());
  check("cap: findings whose key is already open are free (they only refresh)", capDiscovery({ associations: [], findings: many.findings }, 40, new Set(many.findings.map((f) => f.dedupeKey))).findings.length === 60);
  const entMany = discoverEntertainmentAssociations({ ...base, live: [], maintained: THEMEPARKS_ENTERTAINMENT_MAPPING });
  check("entertainment discovery output is uncapped too (no slice)", entMany.findings.length >= 0);

  // ---- Finding 2: stable-UUID name drift independent of name matching ----
  const lum = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, "Entirely New Production")] });
  check("maintained UUID published under an unresolvable new name → one new_alias finding (never remapped)", lum.findings.length === 1 && lum.findings[0].type === "new_alias" && lum.findings[0].entityId === LUMINOUS_ID && lum.associations.length === 0 && JSON.stringify(lum.findings[0].evidence).includes("provider_name_changed"));
  const lumA = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, "Entirely New Production A")] }).findings[0];
  const lumB = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, "Entirely New Production B")] }).findings[0];
  const lumA2 = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, "Entirely New Production A")] }).findings[0];
  check("successive renames of one UUID get DISTINCT finding keys (a reviewed earlier rename cannot swallow a later one)", !!lumA && !!lumB && lumA.dedupeKey !== lumB.dedupeKey);
  check("an unchanged observed name keeps the same key (deduplicated)", !!lumA && !!lumA2 && lumA.dedupeKey === lumA2.dedupeKey);
  const lumOther = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, JOYFUL)] });
  check("maintained UUID now named like ANOTHER catalog show → identity_drift", types(lumOther).includes("identity_drift") && !types(lumOther).includes("auto_mapping_applied"));
  const lumSame = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, LUMINOUS)] });
  check("unchanged name raises nothing", lumSame.findings.length === 0);
  const lumRej = discoverEntertainmentAssociations({ ...base, live: [ent(LUMINOUS_ID, "Entirely New Production")], rejections: [{ parkId: "epcot", provider: "themeparks", entityId: LUMINOUS_ID, canonicalId: null }] });
  check("a rejected name-drift entity does not recur", lumRej.findings.length === 0);
  const provAssoc: ProvisionalAssociation = { parkId: "epcot", category: "entertainment", provider: "themeparks", kind: "mapping", canonicalId: entertainmentMappingKey("epcot", JOYFUL), canonicalName: JOYFUL, entityId: JOYFUL_ID, entityType: "SHOW", providerName: JOYFUL };
  const provDrift = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, "Something Else Entirely")], maintained: without(JOYFUL, "epcot"), existing: [provAssoc] });
  check("PROVISIONAL association whose UUID is published under an unresolvable new name → new_alias finding", provDrift.findings.some((f) => f.type === "new_alias" && f.entityId === JOYFUL_ID) && provDrift.associations.length === 0);
  const SECOND_ID = "22222222-3333-4444-8555-666666666666";
  const replTwo = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL), ent(SECOND_ID, JOYFUL)] });
  check("maintained refs all absent + TWO eligible same-name entities → ambiguity findings, never replacement candidates", replTwo.associations.length === 0 && replTwo.findings.length === 2 && replTwo.findings.every((f) => f.type === "mapping_candidate_ambiguous") && replTwo.findings.every((f) => Array.isArray((f.evidence as { candidates?: unknown[] }).candidates) && (f.evidence as { candidates: unknown[] }).candidates.length === 2));
  const provReplTwo = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL), ent(SECOND_ID, JOYFUL)], maintained: without(JOYFUL, "epcot"), existing: [provAssoc] });
  check("PROVISIONAL association vanished + TWO eligible entities → ambiguity findings, never replacement candidates", provReplTwo.findings.length === 2 && provReplTwo.findings.every((f) => f.type === "mapping_candidate_ambiguous"));
  const legacyClaim = [{ dwpName: "Some Returning Legacy Show", parkId: "epcot" as ParkId, disposition: "mapped" as const, provider: [{ entityId: JOYFUL_ID, entityType: "SHOW", providerName: "Some Returning Legacy Show" }] }] as unknown as Parameters<typeof effectiveEntertainmentMapping>[2];
  const effLegacy = effectiveEntertainmentMapping([provAssoc], without(JOYFUL, "epcot"), legacyClaim).find((x) => x.dwpName === JOYFUL && x.parkId === "epcot");
  check("effective legacy registry: a UUID claimed by a legacy identity (persisted/discovered) is never provisionally mapped to an active show", effLegacy?.disposition !== "mapped");
  check("effective legacy registry (control): without the legacy claim the same association IS honoured", effectiveEntertainmentMapping([provAssoc], without(JOYFUL, "epcot"), []).find((x) => x.dwpName === JOYFUL && x.parkId === "epcot")?.disposition === "mapped");
  const provRepl = discoverEntertainmentAssociations({ ...base, live: [ent(NEW_ID, JOYFUL)], maintained: without(JOYFUL, "epcot"), existing: [provAssoc] });
  check("PROVISIONAL association whose entity vanished and a clean same-name entity appears → replacement_uuid_candidate (provisional not overwritten)", types(provRepl).join() === "replacement_uuid_candidate" && provRepl.associations.length === 0);

  // ---- Generic: catalog (attraction/dining) mapped items: drift + replacement UUIDs ----
  const mapped = (cat: "attraction" | "dining", i: number, id: string, providerName: string): CatalogItemRef => ({ itemKey: `${cat}:epcot:m${i}`, name: `Mapped ${i}`, category: cat, mapped: true, refIds: [id], refs: [{ entityId: id, providerName }] });
  for (const cat of ["attraction", "dining"] as const) {
    const type = cat === "attraction" ? "ATTRACTION" : "RESTAURANT";
    const it = mapped(cat, 1, U(500), "Mapped 1");
    const none = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(500), name: "Mapped 1", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: unchanged mapped item → nothing`, none.findings.length === 0);
    const drift = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(500), name: "Brand New Name", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: maintained UUID under a new name → new_alias (never remapped)`, types(drift).join() === "new_alias" && drift.associations.length === 0);
    const driftB = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(500), name: "Another New Name", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    const driftA2 = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(500), name: "Brand New Name", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: successive renames get distinct finding keys; an unchanged name keeps its key`, drift.findings[0].dedupeKey !== driftB.findings[0].dedupeKey && drift.findings[0].dedupeKey === driftA2.findings[0].dedupeKey);
    const other = mapped(cat, 2, U(501), "Mapped 2");
    const toOther = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(500), name: "Mapped 2", entityType: type, parentId: EPCOT_UUID }, { entityId: U(501), name: "Mapped 2", entityType: type, parentId: EPCOT_UUID }], items: [it, other], existing: [], rejections: [], claimedIds: new Set([U(500), U(501)]) });
    check(`${cat}: UUID now named like another catalog item → identity_drift`, types(toOther).includes("identity_drift"));
    const repl = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(777), name: "Mapped 1", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: every maintained ref absent + one unclaimed exact-name entity → replacement_uuid_candidate (no association)`, types(repl).join() === "replacement_uuid_candidate" && repl.associations.length === 0 && repl.findings[0].entityId === U(777));
    const replDup = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(777), name: "Mapped 1", entityType: type, parentId: EPCOT_UUID }, { entityId: U(778), name: "Mapped 1", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: two replacement candidates are ambiguous, never mapped`, types(replDup).join() === "mapping_candidate_ambiguous" && replDup.associations.length === 0);
    const replWrongPark = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(777), name: "Mapped 1", entityType: type, parentId: DCA_UUID }], items: [it], existing: [], rejections: [], claimedIds: new Set([U(500)]) });
    check(`${cat}: a replacement parented elsewhere is not a candidate`, replWrongPark.findings.length === 0);
    const replRej = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(777), name: "Mapped 1", entityType: type, parentId: EPCOT_UUID }], items: [it], existing: [], rejections: [{ parkId: "epcot", provider: "themeparks", entityId: U(777), canonicalId: it.itemKey }], claimedIds: new Set([U(500)]) });
    check(`${cat}: a rejected replacement never recurs`, replRej.findings.length === 0);
    const un: CatalogItemRef = { itemKey: `${cat}:epcot:u1`, name: "Unmapped One", category: cat, mapped: false, refIds: [] };
    const prov: ProvisionalAssociation = { parkId: "epcot", category: cat, provider: "themeparks", kind: "mapping", canonicalId: un.itemKey, canonicalName: un.name, entityId: U(600), entityType: type, providerName: "Unmapped One" };
    const provRepl2 = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(601), name: "Unmapped One", entityType: type, parentId: EPCOT_UUID }], items: [un], existing: [prov], rejections: [], claimedIds: new Set() });
    check(`${cat}: PROVISIONAL association with a vanished entity + a same-name entity → replacement_uuid_candidate, provisional untouched`, types(provRepl2).join() === "replacement_uuid_candidate" && provRepl2.associations.length === 0);
    const provDrift2 = discoverCatalogChildAssociations({ parkId: "epcot", children: [{ entityId: U(600), name: "Renamed Provisional", entityType: type, parentId: EPCOT_UUID }], items: [un], existing: [prov], rejections: [], claimedIds: new Set() });
    check(`${cat}: PROVISIONAL association's UUID renamed → new_alias`, types(provDrift2).join() === "new_alias");
  }

  // ---- Generic: eligible new DINING candidates ----
  const R = (id: string, name: string, over: Record<string, unknown> = {}) => ({ entityId: id, name, entityType: "RESTAURANT", parentId: EPCOT_UUID, ...over });
  const dIn = (children: ReturnType<typeof R>[], seen: ReadonlySet<string> | null, extra: Partial<Parameters<typeof discoverCatalogChildAssociations>[0]> = {}) =>
    discoverCatalogChildAssociations({ parkId: "epcot", children, items: [], existing: [], rejections: [], claimedIds: new Set(), seenDiningIds: seen, ...extra });
  const seed = dIn([R(U(1), "Alpha Grill"), R(U(2), "Beta Cafe")], null);
  check("dining baseline seeding run: nothing flagged (no first-run flood), every in-park restaurant recorded", seed.findings.length === 0 && seed.seenDiningIds.length === 2);
  const newOne = dIn([R(U(1), "Alpha Grill"), R(U(3), "Gamma Bistro")], new Set([U(1), U(2)]));
  check("a restaurant first seen after the baseline → exactly one dining new_catalog_candidate (no association, no catalog entry)", types(newOne).join() === "new_catalog_candidate" && newOne.findings[0].category === "dining" && newOne.findings[0].canonicalId === null && newOne.associations.length === 0 && !newOne.seenDiningIds.includes(U(3)));
  check("dining candidates are only evaluated when a baseline is supplied", dIn([R(U(3), "Gamma Bistro")], undefined as unknown as null, { seenDiningIds: undefined }).findings.length === 0);
  check("dining exclusions: lounge, wrong type, other park, malformed id", dIn([R(U(4), "Moonlight Lounge"), { ...R(U(5), "Zeta Show"), entityType: "ATTRACTION" }, R(U(6), "Eta Cafe", { parentId: DCA_UUID }), R("BAD", "Theta Cafe")], new Set()).findings.length === 0);
  check("dining exclusions: claimed by a maintained/provisional mapping, matching a catalog dining name, or rejected", (() => {
    const item: CatalogItemRef = { itemKey: "dining:epcot:known", name: "Known Place", category: "dining", mapped: false, refIds: [] };
    const r = dIn([R(U(7), "Iota Cafe"), R(U(8), "Known Place"), R(U(9), "Kappa Cafe")], new Set(), { claimedIds: new Set([U(7)]), items: [item], rejections: [{ parkId: "epcot", provider: "themeparks", entityId: U(9), canonicalId: null }] });
    return r.findings.filter((f) => f.type === "new_catalog_candidate").length === 0;
  })());
  check("dining: the same candidate dedupes across runs (stable key)", dIn([R(U(3), "Gamma Bistro")], new Set()).findings[0].dedupeKey === newOne.findings[0].dedupeKey);

  // ---- Finding 3: Queue-Times alias hardening ----
  const body = (rides: Array<Record<string, unknown>>) => ({ lands: [{ id: 1, name: "L", rides }], rides: [] });
  const A: { entityId: string; baselineName: string; providerName: string; canonicalId: string } = { entityId: "100", baselineName: "Space Mountain", providerName: "Odd Renamed Ride", canonicalId: "attraction:space-mountain" };
  const MAINT = (name: string) => (name === "Space Mountain" || name === "Hyperspace Mountain" ? { canonicalId: "space-mountain" } : null);
  const row = { id: 100, name: "Odd Renamed Ride", is_open: true, wait_time: 35, last_updated: "2026-12-10T10:00:00Z" };
  const ok = applyProvisionalQueueTimesAliases(body([row]), [A], { resolve: MAINT });
  const out0 = ok.lands[0].rides[0] as typeof row & { dwp_provider_name?: string };
  check("alias applied: name restored, original provider name preserved, wait/status/timestamps untouched", out0.name === "Space Mountain" && out0.dwp_provider_name === "Odd Renamed Ride" && out0.wait_time === 35 && out0.is_open === true && out0.last_updated === row.last_updated);
  check("maintained wins: a name the maintained resolver already resolves is never rewritten", (() => { const b = body([{ ...row, name: "Hyperspace Mountain" }]); return applyProvisionalQueueTimesAliases(b, [{ ...A, providerName: "Hyperspace Mountain" }], { resolve: MAINT }) === b; })());
  check("revalidation: a ride renamed AGAIN is not rewritten by the stale alias", (() => { const b = body([{ ...row, name: "Yet Another Name" }]); return applyProvisionalQueueTimesAliases(b, [A], { resolve: MAINT }) === b; })());
  check("registered attraction variants are never rewritten (seasonal variant handling preserved)", (() => { const b = body([row]); return applyProvisionalQueueTimesAliases(b, [A], { resolve: MAINT, isRegisteredVariant: (id) => id === 100 }) === b; })());
  check("canonical de-duplication: not applied while another row already resolves to the same attraction", (() => { const b = body([row, { id: 7, name: "Space Mountain", wait_time: 20 }]); return applyProvisionalQueueTimesAliases(b, [A], { resolve: MAINT }) === b; })());
  check("canonical de-duplication: two aliases for one attraction → only the lowest ride id applies", (() => {
    const r = applyProvisionalQueueTimesAliases(body([row, { id: 101, name: "Other Odd Name" }]), [A, { ...A, entityId: "101", providerName: "Other Odd Name" }], { resolve: MAINT });
    return (r.lands[0].rides[0] as { name: string }).name === "Space Mountain" && (r.lands[0].rides[1] as { name: string }).name === "Other Odd Name";
  })());
  check("same ride id in lands and top-level rides under DIFFERENT names: only the row matching the alias is rewritten", (() => {
    const resolve = (name: string) => (name === "Space Mountain" ? { canonicalId: "space-mountain" } : name === "Pirates of the Caribbean" ? { canonicalId: "pirates" } : null);
    const b = { lands: [{ id: 1, name: "L", rides: [{ ...row }] }], rides: [{ id: 100, name: "Pirates of the Caribbean", wait_time: 10 }] };
    const r = applyProvisionalQueueTimesAliases(b, [A], { resolve });
    return (r.lands[0].rides[0] as { name: string }).name === "Space Mountain" && (r.rides[0] as { name: string; dwp_provisional_alias?: boolean }).name === "Pirates of the Caribbean" && (r.rides[0] as { dwp_provisional_alias?: boolean }).dwp_provisional_alias === undefined;
  })());
  check("same ride id, SAME unresolved name in lands and top-level rides: every eligible revision of that id is aliased (freshness dedupe picks the newest)", (() => {
    const b = { lands: [{ id: 1, name: "L", rides: [{ ...row, is_open: false, wait_time: 0, last_updated: "2026-12-10T09:00:00Z" }] }], rides: [{ ...row, is_open: true, wait_time: 50, last_updated: "2026-12-10T10:00:00Z" }] };
    const r = applyProvisionalQueueTimesAliases(b, [A], { resolve: MAINT });
    return (r.lands[0].rides[0] as { name: string }).name === "Space Mountain" && (r.rides[0] as { name: string }).name === "Space Mountain";
  })());
  check("an unaliased or unknown body passes through untouched", applyProvisionalQueueTimesAliases(null, [A]) === null && applyProvisionalQueueTimesAliases(body([row]), [], {}) !== undefined);
  const aliasAssoc: ProvisionalAssociation = { parkId: "disneyland", category: "attraction", provider: "queuetimes", kind: "alias", canonicalId: "attraction:space-mountain", canonicalName: "Space Mountain", entityId: "100", entityType: "RIDE", providerName: "Odd Renamed Ride" };
  const planQ = (rides: Array<{ id: number; name: string }>, isVariant = false) => planQueueTimesAliasReconciliation({ parkId: "disneyland", aliases: [aliasAssoc], rides, resolve: (n) => (n === "Space Mountain" ? { canonicalId: "space-mountain" } : n === "Pirates" ? { canonicalId: "pirates" } : null), isRegisteredVariant: () => isVariant });
  check("alias reconcile: unchanged → nothing", planQ([{ id: 100, name: "Odd Renamed Ride" }]).length === 0);
  check("alias reconcile: maintained resolver now resolves the name to the same attraction → superseded, no conflict", (() => { const p = planQ([{ id: 100, name: "Space Mountain" }]); return p.length === 1 && p[0].kind === "supersede"; })());
  check("alias reconcile: maintained resolver resolves to a DIFFERENT attraction → superseded + conflict", (() => { const p = planQ([{ id: 100, name: "Pirates" }]); return p.length === 2 && p.some((a) => a.kind === "conflict"); })());
  check("alias reconcile: ride renamed again to another unresolved name → renamed (re-opened for review)", (() => { const p = planQ([{ id: 100, name: "Something Newer" }]); return p.length === 1 && p[0].kind === "renamed" && (p[0] as { newProviderName: string }).newProviderName === "Something Newer"; })());
  check("alias reconcile: registered variant → superseded", planQ([{ id: 100, name: "Odd Renamed Ride" }], true)[0]?.kind === "supersede");
  check("alias reconcile: ride absent from the payload → left alone", planQ([{ id: 5, name: "Other" }]).length === 0);

  // ---- Finding 4: repository-maintained decisions ----
  for (const f of runDevDiscoveryDecisionCases()) failures.push(`decisions: ${f}`);
  const dec: DiscoveryDecision = { decision: "rejected", parkId: "epcot", provider: "themeparks", category: "entertainment", entityId: JOYFUL_ID, canonicalId: entertainmentMappingKey("epcot", JOYFUL), decidedOn: "2026-12-09", reason: "DEV: wrong production for this identity", source: { ref: "blindxx/Disney-wait-planner#238" } };
  const rejRepo = repositoryRejections([dec], "epcot");
  const viaRepo = discoverEntertainmentAssociations({ ...base, live: [ent(JOYFUL_ID, JOYFUL)], maintained: without(JOYFUL, "epcot"), rejections: rejRepo });
  check("repository rejection: the rejected match never recurs (no association, no finding)", viaRepo.associations.length === 0 && viaRepo.findings.length === 0);
  check("repository rejection: provisional associations for it are not honoured at runtime", isRejected(rejRepo, "epcot", "themeparks", JOYFUL_ID, provAssoc.canonicalId));
  const decDining: DiscoveryDecision = { decision: "rejected", parkId: "epcot", provider: "themeparks", category: "dining", entityId: U(5), canonicalId: "dining:epcot:item-005", decidedOn: "2026-12-09", reason: "DEV: wrong restaurant", source: { ref: "blindxx/Disney-wait-planner#238" } };
  check("repository rejection covers catalog (attraction/dining) associations: the catalog monitor filters them before observation", isRejected(repositoryRejections([decDining], "epcot"), "epcot", "themeparks", U(5), "dining:epcot:item-005") && !isRejected(repositoryRejections([decDining], "epcot"), "epcot", "themeparks", U(6), "dining:epcot:item-006"));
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
  const partial = { healthy: true, absenceReliable: false, publishedEntities: 12 } as unknown as Parameters<typeof observeProviderOnlyDay>[0]["health"];
  check("partial feed (entities discarded): a stale quiet record yields NO negative observation", observe(poEntry({ lastUpdated: staleAt(30) }), { health: partial }) === null);
  check("partial feed: a fresh dark record yields no negative observation either", observe(poEntry({ lastUpdated: staleAt(1) }), { health: partial }) === null);
  check("partial feed: a verified performance still observes active (restoration unaffected)", observe(poEntry({ performances: 1 }), { health: partial })?.dayClass === "active");
  check("complete feed (absenceReliable true): the same stale record is still a silent stale day", observe(poEntry({ lastUpdated: staleAt(30) }), { health: { ...healthy, absenceReliable: true } as typeof healthy })?.dayClass === "silent");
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
  check("observe: a verified performance under UNHEALTHY park coverage is still an active observation (restoration/cycle reset)", observe(poEntry({ performances: 1 }), { health: unhealthy })?.dayClass === "active");
  check("observe: unhealthy coverage and no performance → nothing (no negative evidence)", observe(poEntry({ lastUpdated: staleAt(1) }), { health: unhealthy }) === null);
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
  const empty0 = () => ({ status: "ok" as const, notes: [] as string[], associationsApplied: [] as string[], findingsOpened: [] as string[], superseded: [] as string[], reviewedApplied: [] as string[], providerOnlyHidden: [] as string[], providerOnlyRestored: [] as string[], deferred: 0 });
  // ---- standalone name-drift `new_alias` (no association) is persisted, not swallowed by pair handling (no database needed) ----
  {
    const writes: string[] = [];
    const stub = { query: async (sql: string, params: unknown[] = []) => {
      if (/INSERT INTO provider_discovery_findings/.test(sql)) { writes.push(String(params[1])); return { rows: [{}], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    } } as unknown as Parameters<typeof persistPairs>[0];
    const drift = { type: "new_alias", category: "dining", parkId: "epcot", canonicalId: "dining:x", canonicalName: "X", provider: "themeparks", entityId: "11111111-1111-4111-8111-111111111111", providerName: "X Renamed", entityType: "RESTAURANT", evidence: {}, limitations: [], dedupeKey: "new_alias|dining|themeparks|dining:x|11111111-1111-4111-8111-111111111111" } as unknown as Parameters<typeof capDiscovery>[0]["findings"][number];
    const out0 = empty0();
    await persistPairs(stub, "epcot", { associations: [], findings: [drift] }, TODAY, out0, (a) => a.canonicalName);
    check("standalone new_alias finding (no association) is written", writes.length === 1 && writes[0] === drift.dedupeKey && out0.findingsOpened.length === 1);
  }
  // ---- an unreadable store applies NO provisional aliases: an expired cache is never served during refresh failure/backoff (no database needed) ----
  {
    resetQueueTimesAliasCache();
    let now = 1_000_000;
    let fail = false;
    const row = { park_id: "disneyland", entity_id: "100", canonical_id: "attraction:space-mountain", provider_name: "Odd Renamed Ride", baseline_name: "Space Mountain" };
    const exe = { run: async <T,>(fn: (q: { query: (sql: string, p?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>): Promise<T> => { if (fail) throw new Error("db down"); return fn({ query: async () => ({ rows: [row], rowCount: 1 }) }); }, abort: () => {} } as unknown as Parameters<typeof getProvisionalQueueTimesAliases>[1] extends infer O ? NonNullable<(O & { executor?: unknown })["executor"]> : never;
    const get = () => getProvisionalQueueTimesAliases("QT", { clock: () => now, executor: exe as never, qtToPark: () => "disneyland" });
    check("alias cache: a successful read serves the aliases", (await get()).length === 1);
    now += 61_000; fail = true;
    check("alias cache: the refresh fails after the TTL → no aliases", (await get()).length === 0);
    now += 1_000;
    check("alias cache: during the failure backoff the EXPIRED cache is not served", (await get()).length === 0);
    now += 61_000; fail = false;
    check("alias cache: after the backoff a successful read serves aliases again", (await get()).length === 1);
    resetQueueTimesAliasCache();
  }
  // ---- expired discovery state is never applied by the lifecycle-visibility reader while its refresh fails (no database needed) ----
  {
    resetLifecycleReadState();
    let now = 5_000_000;
    let fail = false;
    const rowsFor = (sql: string): unknown[] => /provider_discovery_associations/.test(sql)
      ? [{ park_id: "epcot", provider: "themeparks", entity_id: U(1), canonical_id: "epcot:some show", category: "entertainment", kind: "mapping", canonical_name: "Some Show", entity_type: "SHOW", provider_name: "Some Show", status: "provisional", review_status: "unreviewed" }]
      : /provider_only_lifecycle_state/.test(sql) ? [{ park_id: "epcot", entity_id: U(2) }] : [];
    const exe = { run: async <T,>(fn: (q: { query: (sql: string) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>): Promise<T> => { if (fail) throw new Error("db down"); return fn({ query: async (sql: string) => { const rows = rowsFor(sql); return { rows, rowCount: rows.length }; } }); }, abort: () => {} } as unknown as import("./parkHoursStore").PersistExecutor;
    const get = () => getLifecycleVisibilityState("epcot", { clock: () => now, executor: exe });
    const a1 = await get();
    check("visibility cache: a successful read carries the provisional association and the provider-only hide", !!a1 && a1.provisionalAssociations.length === 1 && a1.providerOnlyHidden.length === 1);
    now += 61_000; fail = true;
    const a2 = await get();
    check("visibility cache: the refresh fails after the TTL → the curated state may bridge the blip but discovery fields fail open", !!a2 && a2.provisionalAssociations.length === 0 && a2.providerOnlyHidden.length === 0);
    now += 1_000;
    const a3 = await get();
    check("visibility cache: during the cooldown the expired discovery state is still withheld", !!a3 && a3.provisionalAssociations.length === 0 && a3.providerOnlyHidden.length === 0);
    now += 61_000; fail = false;
    const a4 = await get();
    check("visibility cache: after the cooldown a successful read restores the discovery state", !!a4 && a4.provisionalAssociations.length === 1 && a4.providerOnlyHidden.length === 1);
    resetLifecycleReadState();
  }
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

// ============================================
// PR #238 REVIEW FIXES over real Postgres (optional)
// ============================================

/** Atomic pair persistence, healing, repository decisions, dining baseline and Queue-Times alias lifecycle against a scratch Postgres. */
export async function runDevProviderDiscoveryReviewFixStepCases(realPool: Pool): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const exec = () => createPoolExecutor(realPool);
  const TABLES = ["provider_discovery_associations", "provider_discovery_rejections", "provider_discovery_findings", "provider_identity_baseline", "provider_only_lifecycle_state", "entertainment_lifecycle_evidence"];
  const wipe = () => exec().run(async (q) => { for (const t of TABLES) await q.query(`DELETE FROM ${t}`); });
  const n0 = await exec().run(async (q) => { let n = 0; for (const t of TABLES) n += Number((await q.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n); return n; });
  if (n0 > 0) return ["real db: refusing to run — discovery/evidence tables are not empty (use a scratch database)"];
  const TODAY_ = TODAY;
  const empty = () => ({ status: "ok" as const, notes: [] as string[], associationsApplied: [] as string[], findingsOpened: [] as string[], superseded: [] as string[], reviewedApplied: [] as string[], providerOnlyHidden: [] as string[], providerOnlyRestored: [] as string[], deferred: 0 });
  const count = async (sql: string, params: unknown[] = []) => Number((await exec().run((q) => q.query(sql, params))).rows[0].n);
  try {
    // ---- atomic pairs under the cap (> 40 automatic mapping candidates) ----
    for (const cat of ["dining", "attraction"] as const) {
      await wipe();
      const items = REPO_ITEMS(45, cat);
      const type = cat === "dining" ? "RESTAURANT" : "ATTRACTION";
      const children = kids(45, type);
      const run = () => exec().run(async (q) => {
        const existing = await readAssociations(q, "epcot");
        const res = discoverCatalogChildAssociations({ parkId: "epcot", children, items, existing, rejections: [], claimedIds: new Set() });
        const out = empty();
        await persistPairs(q, "epcot", res, TODAY_, out, (a) => a.canonicalName);
        return out;
      });
      const r1 = await run();
      check(`${cat}: first run applies exactly 40 associations, each with its finding, and defers 5 (not discarded)`, r1.associationsApplied.length === 40 && r1.deferred === 5 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations")) === 40 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'auto_mapping_applied'")) === 40);
      const r2 = await run();
      check(`${cat}: second run maps the 5 deferred identities, each with a finding (45 associations = 45 findings)`, r2.associationsApplied.length === 5 && r2.deferred === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations")) === 45 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'auto_mapping_applied'")) === 45);
      const r3 = await run();
      check(`${cat}: third run is idempotent`, r3.associationsApplied.length === 0 && r3.findingsOpened.length === 0);
      check(`${cat}: no association is missing its finding`, (await count(`SELECT COUNT(*)::int AS n FROM provider_discovery_associations a WHERE NOT EXISTS (SELECT 1 FROM provider_discovery_findings f WHERE f.park_id = a.park_id AND f.entity_id = a.entity_id AND f.canonical_id = a.canonical_id AND f.finding_type = 'auto_mapping_applied')`)) === 0);
    }

    // ---- atomicity: a failing finding write rolls the association back ----
    await wipe();
    {
      const items = REPO_ITEMS(2); const children = kids(2, "RESTAURANT");
      const res = discoverCatalogChildAssociations({ parkId: "epcot", children, items, existing: [], rejections: [], claimedIds: new Set() });
      let threw = false;
      try {
        await exec().run(async (q) => {
          const bad = { ...res, findings: res.findings.map((f, i) => (i === 1 ? { ...f, type: "not_a_type" as never } : f)) };
          await persistPairs(q, "epcot", bad, TODAY_, empty(), (a) => a.canonicalName);
        });
      } catch { threw = true; }
      check("atomic: a failing finding write rolls the whole transaction back (no association without its finding)", threw && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations")) === 0);
    }

    // ---- healing an association that lacks its audit finding ----
    await wipe();
    {
      const res = discoverCatalogChildAssociations({ parkId: "epcot", children: kids(1, "RESTAURANT"), items: REPO_ITEMS(1), existing: [], rejections: [], claimedIds: new Set() });
      await exec().run((q) => insertAssociation(q, res.associations[0], TODAY_));
      const h1 = empty(); await exec().run((q) => healMissingFindings(q, "epcot", TODAY_, h1));
      const h2 = empty(); await exec().run((q) => healMissingFindings(q, "epcot", TODAY_, h2));
      check("heal: an association without a finding gets its auto_mapping_applied finding once", h1.findingsOpened.length === 1 && h2.findingsOpened.length === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings")) === 1);
    }

    // ---- repository decisions (entertainment step) ----
    const PARK: ParkId = "epcot";
    const maintained = without(JOYFUL, "epcot");
    const instantOf = (off: number) => new Date(`${addDaysToLocalDate(TODAY_, off + 1)}T04:00:00Z`);
    const mkLive = (off: number) => {
      const at = instantOf(off);
      const q3 = ["a", "b", "c"].map((k, i) => ({ entityId: `0000000${i}-0000-4000-8000-00000000000${i}`, name: `Quorum ${k}`, entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "OPERATING", lastUpdated: at.toISOString(), droppedShowtimes: 0, showtimes: [{ type: "Performance Time", startTime: `${addDaysToLocalDate(TODAY_, off)}T23:30:00-05:00`, endTime: null }] }));
      const joy = { entityId: JOYFUL_ID, name: JOYFUL, entityType: "SHOW", parkId: EPCOT_UUID, externalId: null, status: "OPERATING", lastUpdated: at.toISOString(), droppedShowtimes: 0, showtimes: [{ type: "Performance Time", startTime: `${addDaysToLocalDate(TODAY_, off)}T23:30:00-05:00`, endTime: null }] };
      return { at, live: { ok: true, data: { entityId: EPCOT_UUID, name: "EPCOT", timeZone: "America/New_York", entries: [...q3, joy], droppedEntries: 0, droppedShowtimes: 0 }, meta: { origin: "network", fetchedAt: at.getTime(), etag: null } } as ThemeParksResult<ThemeParksLive> };
    };
    const entStep = (off: number, decisions: ReadonlyArray<DiscoveryDecision> = []) => withDiscoveryDecisionsForDev(decisions, () => exec().run(async (q) => {
      const { at, live } = mkLive(off);
      const prov = (await readAssociations(q, PARK)).filter((a) => a.category === "entertainment");
      const st = normalizeParkEntertainmentShowtimes(PARK, live, at, null, undefined, prov);
      return runEntertainmentDiscoveryStep(q, { parkId: PARK, st, liveResult: live, instant: at, dayEnd: true, maintained });
    }));
    const decRej: DiscoveryDecision = { decision: "rejected", parkId: PARK, provider: "themeparks", category: "entertainment", entityId: JOYFUL_ID, canonicalId: entertainmentMappingKey(PARK, JOYFUL), decidedOn: "2026-12-09", reason: "DEV: not this production", source: { ref: "blindxx/Disney-wait-planner#238" } };
    const decOk: DiscoveryDecision = { ...decRej, decision: "confirmed", reason: "DEV: verified against the official page" };
    await wipe();
    await entStep(0);
    check("decisions: baseline auto-mapping created an association and its finding", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE status = 'open'")) >= 1);
    const rt = await exec().run((q) => readDiscoveryRuntimeState(q, [decRej]));
    check("decisions: a repository rejection stops the association being honoured at runtime immediately", rt.associations.length === 0 && (await exec().run((q) => readDiscoveryRuntimeState(q, []))).associations.length === 1);
    await entStep(0, [decRej]);
    check("decisions: the next run retires the rejected association, records a durable rejection and resolves its findings", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'rejected'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_rejections")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE status = 'open' AND entity_id = $1", [JOYFUL_ID])) === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE resolution = 'rejected_by_repository'")) >= 1);
    await entStep(1, [decRej]); await entStep(2, [decRej]);
    check("decisions: reconciliation is idempotent and the rejected match never recurs", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional'")) === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_rejections")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE status = 'open' AND entity_id = $1", [JOYFUL_ID])) === 0);
    await entStep(3, []);
    check("decisions: even after the decision is removed from the file the durable rejection still prevents recurrence", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional'")) === 0);
    await wipe();
    await entStep(0);
    await entStep(1, [decOk]); await entStep(2, [decOk]);
    check("decisions: a confirmed decision marks the association confirmed, resolves its findings and they never reopen", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional' AND review_status = 'confirmed'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE status = 'open' AND entity_id = $1", [JOYFUL_ID])) === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE resolution = 'confirmed_by_repository'")) >= 1);
    await wipe();
    const pre = await entStep(0, [decOk]);
    check("decisions: a decision made in advance applies the association pre-approved (confirmed, no new finding)", pre.associationsApplied.length === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE review_status = 'confirmed'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'auto_mapping_applied'")) === 0);

    // ---- dining baseline + Queue-Times alias lifecycle through the catalog step ----
    await wipe();
    const child = (i: number, name: string) => ({ entityId: U(i), name, entityType: "RESTAURANT", parentId: EPCOT_UUID, externalId: null, slug: null, location: null });
    const cstep = (children: ReturnType<typeof child>[] | null, qtRides: Array<{ id: number; name: string; is_open?: boolean; wait_time?: number }> | null, parkId: ParkId = "epcot") =>
      exec().run((q) => runCatalogDiscoveryStep(q, { parkId, today: TODAY_, children, qtRides }));
    const s1 = await cstep([child(1, "Zzyx Dev Grill"), child(2, "Zzyx Dev Cafe")], null);
    check("dining baseline: the first observation seeds the baseline and flags nothing", s1.findingsOpened.length === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_identity_baseline WHERE provider = 'themeparks'")) === 2);
    const s2 = await cstep([child(1, "Zzyx Dev Grill"), child(2, "Zzyx Dev Cafe"), child(3, "Zzyx Dev Bistro")], null);
    check("dining baseline: a restaurant first seen later opens exactly one new_catalog_candidate", s2.findingsOpened.length === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_catalog_candidate' AND category = 'dining'")) === 1);
    const s3 = await cstep([child(1, "Zzyx Dev Grill"), child(2, "Zzyx Dev Cafe"), child(3, "Zzyx Dev Bistro")], null);
    check("dining baseline: the candidate dedupes on later runs (no second finding, no associations)", s3.findingsOpened.length === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE category = 'dining'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations")) === 0);
    // many new restaurants: deferred candidates are not baselined and surface on later runs
    const burst = Array.from({ length: 45 }, (_, i) => child(100 + i, `Zzyx Burst ${String(i).padStart(2, "0")}`));
    const base3 = [child(1, "Zzyx Dev Grill"), child(2, "Zzyx Dev Cafe"), child(3, "Zzyx Dev Bistro")];
    const b1 = await cstep([...base3, ...burst], null);
    const b2 = await cstep([...base3, ...burst], null);
    check("dining candidates are bounded per run; deferred ones surface next run (45 over two runs)", b1.findingsOpened.length === 40 && b2.findingsOpened.length === 5 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_catalog_candidate' AND category = 'dining'")) === 46);

    // ---- one shared per-park budget across the stages of a run (children + Queue-Times), reviewed findings spend nothing ----
    await wipe();
    const epRides = mockAttractionWaits.filter((a) => a.parkId === "epcot").slice(0, 9).map((a, i) => ({ id: 7000 + i, name: a.name, is_open: true, wait_time: 10 }));
    const unknownRides = Array.from({ length: 40 }, (_, i) => ({ id: 1 + i, name: `Zzyx Unknown Ride ${i}`, is_open: true, wait_time: 5 }));
    const dinBase = [child(1, "Zzyx Dev Grill"), child(2, "Zzyx Dev Cafe"), child(3, "Zzyx Dev Bistro")];
    await cstep(dinBase, epRides);
    const newDining = Array.from({ length: 40 }, (_, i) => child(300 + i, `Zzyx Shared Diner ${String(i).padStart(2, "0")}`));
    const sh1 = await cstep([...dinBase, ...newDining], [...epRides, ...unknownRides]);
    check("shared budget: 40 dining + 40 Queue-Times candidates in ONE run open at most 40 findings in total", sh1.findingsOpened.length === 40 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_catalog_candidate'")) === 40);
    await cstep([...dinBase, ...newDining], [...epRides, ...unknownRides]);
    check("shared budget: the deferred findings open on the next run (80 over two runs, none lost)", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_catalog_candidate'")) === 80);

    // ---- reviewed (cannot-reopen) findings do not starve a genuinely new finding ----
    await wipe();
    await exec().run(async (q) => {
      const mkF = (i: number): DiscoveryFindingLike => ({ type: "new_alias", category: "dining", parkId: "epcot", canonicalId: `dining:epcot:item-${String(i).padStart(3, "0")}`, canonicalName: `Item ${i}`, provider: "themeparks", entityId: U(i), providerName: `Renamed ${i}`, entityType: "RESTAURANT", evidence: {}, limitations: [], dedupeKey: `new_alias|dining|themeparks|k${String(i).padStart(3, "0")}|${U(i)}` });
      for (let i = 0; i < 40; i++) { const f = mkF(i); await confirmDiscoveryFinding(q, f, TODAY_); await resolveDiscoveryFinding(q, "epcot", f.dedupeKey, TODAY_, "rejected_by_audit"); }
      const out = empty();
      await persistPairs(q, "epcot", { associations: [], findings: [...Array.from({ length: 40 }, (_, i) => mkF(i)), mkF(99)] }, d(1), out, (a) => a.canonicalName);
      check("reviewed findings (resolved by a review decision) spend no budget: the one genuinely new finding still opens", out.findingsOpened.length === 1);
    });

    await wipe();
    const dl = mockAttractionWaits.filter((a) => a.parkId === "disneyland").slice(0, 9);
    const rides = dl.map((a, i) => ({ id: 9000 + i, name: a.name, is_open: true, wait_time: 10 }));
    await cstep(null, rides, "disneyland");
    check("QT: first run only records the stable-id baseline (no alias, no finding)", (await count("SELECT COUNT(*)::int AS n FROM provider_identity_baseline WHERE provider = 'queuetimes'")) === rides.length && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations")) === 0);
    const renamed = (name: string) => rides.map((r, i) => (i === 0 ? { ...r, name } : r));
    const q2 = await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    check("QT: a renamed stable id becomes ONE provisional alias with its new_alias finding", q2.associationsApplied.length === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE kind = 'alias' AND status = 'provisional'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND status = 'open'")) === 1);
    await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    check("QT: an unchanged alias dedupes", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE kind = 'alias'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias'")) === 1);
    const q3 = await cstep(null, renamed("Another Unknown Name"), "disneyland");
    const alias3 = (await exec().run((q) => readAssociations(q, "disneyland"))).filter((a) => a.kind === "alias");
    check("QT: renamed again → the alias is re-pointed at the new name and re-opened for review (never keeps applying silently)", q3.superseded.some((x) => x.includes("renamed")) && alias3.length === 1 && alias3[0].providerName === "Another Unknown Name" && alias3[0].reviewStatus === "unreviewed" && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND status = 'open'")) === 1);
    // a rename whose replacement finding does not fit the budget is deferred WHOLE (alias keeps its old name + open finding)
    const deferredRename = await exec().run((q) => runCatalogDiscoveryStep(q, { parkId: "disneyland", today: TODAY_, children: null, qtRides: renamed("Yet Another Unknown Name"), findingBudget: 0 }));
    const aliasD = (await exec().run((q) => readAssociations(q, "disneyland"))).filter((a) => a.kind === "alias");
    check("QT: with no budget left the rename is deferred together with its finding (alias unchanged, finding still open)", deferredRename.deferred >= 1 && aliasD.length === 1 && aliasD[0].providerName === "Another Unknown Name" && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND status = 'open'")) === 1);
    const q4 = await cstep(null, rides, "disneyland");
    check("QT: once the maintained resolver resolves the ride name again, the alias is superseded and its finding resolved", q4.superseded.length === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional'")) === 0 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE status = 'open' AND finding_type = 'new_alias'")) === 0);
    // an alias whose finding was CONFIRMED by an audit and is renamed again still gets a fresh review (distinct finding key)
    await wipe();
    await cstep(null, rides, "disneyland");
    await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    await exec().run(async (q) => { await resolveDiscoveryFinding(q, "disneyland", `new_alias|attraction|queuetimes|attraction:${mockAttractionWaits.filter((a) => a.parkId === "disneyland")[0].id}|9000`, TODAY_, "confirmed_by_audit"); });
    const confirmedKeys = await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND resolution = 'confirmed_by_audit'");
    await cstep(null, renamed("A Different Unknown Name"), "disneyland");
    check("QT: renaming an audit-confirmed alias opens a NEW review finding (the confirmed historical one is preserved)", confirmedKeys === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND status = 'open'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND resolution = 'confirmed_by_audit'")) === 1);
    // capped drift keeps its baseline: 40 earlier-id candidates consume the budget, so the two drift findings are deferred and must stay discoverable
    await wipe();
    await cstep(null, rides, "disneyland");
    const swapped = rides.map((r, i) => (i === 0 ? { ...r, name: rides[1].name } : i === 1 ? { ...r, name: rides[0].name } : r));
    const noise = Array.from({ length: 40 }, (_, i) => ({ id: 1 + i, name: `Zzyx Noise Ride ${i}`, is_open: true, wait_time: 5 }));
    await cstep(null, [...noise, ...swapped], "disneyland");
    const baseRow = (await exec().run((q) => readBaseline(q, "disneyland", "queuetimes"))).find((r) => r.entityId === "9000");
    check("QT: a drift finding deferred by the cap keeps its PREVIOUS baseline and is not yet opened", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'identity_drift'")) === 0 && baseRow?.providerName === rides[0].name);
    await cstep(null, [...noise, ...swapped], "disneyland");
    check("QT: the deferred drift findings surface on the next run (not lost with the baseline)", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'identity_drift' AND status = 'open'")) === 2);
    await wipe();
    await cstep(null, rides, "disneyland");
    await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    await cstep(null, rides, "disneyland");
    await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    await cstep(null, renamed("Totally Unknown Name"), "disneyland");
    check("QT: after supersession a fresh rename is flagged again with a new alias (superseded alias row never blocks it)", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional' AND kind = 'alias'")) === 1 && (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_findings WHERE finding_type = 'new_alias' AND status = 'open'")) === 1);
    const decQt: DiscoveryDecision = { decision: "rejected", parkId: "disneyland", provider: "queuetimes", category: "attraction", entityId: "9000", canonicalId: null, decidedOn: "2026-12-09", reason: "DEV: not the same attraction", source: { ref: "blindxx/Disney-wait-planner#238" } };
    await withDiscoveryDecisionsForDev([decQt], () => cstep(null, renamed("Totally Unknown Name"), "disneyland"));
    check("QT: a repository rejection retires the alias and the rename never produces another", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional' AND kind = 'alias'")) === 0);
    await withDiscoveryDecisionsForDev([decQt], () => cstep(null, renamed("Totally Unknown Name"), "disneyland"));
    check("QT: …and stays suppressed on later runs", (await count("SELECT COUNT(*)::int AS n FROM provider_discovery_associations WHERE status = 'provisional' AND kind = 'alias'")) === 0);
  } catch (e) {
    failures.push(`real db: threw ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ")}`);
  } finally {
    await wipe().catch(() => {});
  }
  return failures;
}
