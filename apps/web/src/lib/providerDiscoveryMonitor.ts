/**
 * providerDiscoveryMonitor.ts — Phase 14.8D discovery steps that ride on the EXISTING scheduled monitors (no second
 * cron, no second scheduler, no new provider budget beyond one cached-or-daily Queue-Times request per park):
 *
 *  - `runEntertainmentDiscoveryStep` runs inside entertainmentLifecycleMonitor's per-park lock, AFTER the 14.5C/14.5D
 *    evaluation, from the SAME showtimes payload the monitor already fetched (no extra ThemeParks request):
 *      1. reconcile (maintained mappings supersede provisional associations; audit-reviewed findings are applied);
 *      2. provider-only lifecycle (evidence → 21-of-30 / stale-record rule → hidden state; no audit events);
 *      3. discovery on a fresh, healthy, current-day, complete payload only (provisional mappings, findings, seasonal gaps).
 *    Order matters: the lifecycle runs BEFORE discovery, so a record restored by a verified performance this run is no
 *    longer held and is re-evaluated for mapping in the same pass.
 *  - `runCatalogDiscoveryStep` runs inside catalogLifecycleMonitor's per-park lock from the SAME `/children` payload plus
 *    one Queue-Times queue_times.json request per park per run (identity evidence only; Queue-Times stays the wait authority).
 *
 * Both are idempotent (insert-or-ignore / natural keys / newer-evaluation-wins) and bounded
 * (`DISCOVERY_MAX_FINDINGS_PER_PARK_RUN`). They never edit catalogs, maintained mappings, aliases, registry records,
 * planned closures or the repository, and a failure here never affects the lifecycle result of the host monitor.
 */

import { mockAttractionWaits, type ParkId, type ResortId } from "@disney-wait-planner/shared";
import { DINING_PLACES } from "./diningSuggestions";
import { ENTERTAINMENT_LIFECYCLE_REGISTRY, type EntertainmentLifecycleRegistry } from "./entertainmentLifecycleRegistry";
import { LIFECYCLE_RETENTION_DAYS, assessParkHealth, type ShowDayObservation } from "./entertainmentLifecycleDetector";
import { readEvidence, upsertObservations } from "./entertainmentLifecycleStore";
import { buildParkAllEntertainment } from "./entertainmentAll";
import type { ParkEntertainmentShowtimes } from "./entertainmentShowtimes";
import { PARK_TO_RESORT } from "./parkMetadata";
import {
  discoverAttractionSeasonalGaps,
  discoverCatalogChildAssociations,
  discoverEntertainmentAssociations,
  discoverQueueTimesIdentities,
  discoverSeasonalEntertainmentGaps,
  effectiveEntertainmentMapping,
  planReconciliation,
  type CatalogItemRef,
  type DiscoveryCategory,
  type DiscoveryFinding,
  type ProvisionalAssociation,
  type QtRideLike,
} from "./providerDiscovery";
import {
  confirmDiscoveryFinding,
  insertAssociation,
  insertRejection,
  readAssociations,
  readBaseline,
  readRejections,
  readReviewedFindings,
  readProviderOnlyStates,
  resolveDiscoveryFinding,
  retireAssociation,
  setAssociationReview,
  upsertBaseline,
  writeProviderOnlyState,
  type StoredAssociation,
} from "./providerDiscoveryStore";
import { EMPTY_PROVIDER_ONLY_STATE, evaluateProviderOnlyLifecycle, isProviderOnlyShowKey, observeProviderOnlyDay, type ProviderOnlyState } from "./providerOnlyLifecycle";
import type { Queryable } from "./parkHoursStore";
import { addDaysToLocalDate } from "./resortTime";
import { SEASONAL_ATTRACTION_OVERLAYS, isSupersededOpenRun } from "./seasonalAttractionOverlays";
import { findVariantByProviderId } from "./attractionVariants";
import { resolveQueueTimesAttractionIdentity } from "./liveWaitApi";
import { ATTRACTION_PROVIDER_MAPPING, DINING_PROVIDER_MAPPING, attractionItemKey, diningItemKey, getCatalogProviderDisposition } from "./themeParksCatalogMapping";
import type { ThemeParksChild, ThemeParksHistoryDaily, ThemeParksLive, ThemeParksResult } from "./themeParksApi";
import { THEMEPARKS_ENTERTAINMENT_MAPPING, type EntertainmentProviderMapping } from "./themeParksEntertainmentMapping";

/** A Queue-Times payload with fewer rides than this is treated as incomplete (no baseline update, no candidates, no gaps). */
export const QT_MIN_RIDES_FOR_DISCOVERY = 8;

export interface DiscoveryStepResult {
  status: "ok" | "skipped";
  /** Why a stage did not run (diagnostics; never an error). */
  notes: string[];
  associationsApplied: string[];
  findingsOpened: string[];
  superseded: string[];
  reviewedApplied: string[];
  providerOnlyHidden: string[];
  providerOnlyRestored: string[];
}

const emptyResult = (): DiscoveryStepResult => ({ status: "ok", notes: [], associationsApplied: [], findingsOpened: [], superseded: [], reviewedApplied: [], providerOnlyHidden: [], providerOnlyRestored: [] });

const autoMappingKey = (a: { category: string; canonicalId: string | null; entityId: string | null }): string => `auto_mapping_applied|${a.category}|themeparks|${a.canonicalId ?? "-"}|${(a.entityId ?? "-").toLowerCase()}`;

// ============================================
// RECONCILIATION (maintained supersession + audit-reviewed findings)
// ============================================

/**
 * Applies the pure reconciliation plan and the audit's decisions for the given categories:
 *  - a maintained mapping that now claims the same entity → association `superseded`, its `auto_mapping_applied` finding
 *    resolved (`superseded_by_maintained_mapping`); a maintained mapping for a DIFFERENT entity/identity supersedes the
 *    association and opens a `mapping_conflict` finding;
 *  - findings the audit marked `rejected` → durable rejection (prevents rediscovery), association retired, finding resolved;
 *  - findings marked `confirmed` → association review `confirmed` (it keeps working until a maintained mapping lands), finding resolved.
 */
export async function reconcileDiscovery(
  q: Queryable, parkId: ParkId, today: string, categories: ReadonlySet<DiscoveryCategory>,
  maintained: { entertainment?: EntertainmentProviderMapping[]; catalogRefs: ReadonlyMap<string, string[]>; claimedIds: ReadonlySet<string> },
  out: DiscoveryStepResult,
): Promise<void> {
  const assoc = (await readAssociations(q, parkId)).filter((a) => categories.has(a.category));
  const plan = planReconciliation({ parkId, associations: assoc, maintainedEntertainment: maintained.entertainment, maintainedCatalogRefs: maintained.catalogRefs, maintainedClaimedIds: maintained.claimedIds });
  for (const act of plan) {
    const a = act.association;
    if (act.kind === "supersede") {
      await retireAssociation(q, a, "superseded", act.reason);
      await resolveDiscoveryFinding(q, parkId, autoMappingKey(a), today, act.reason === "maintained_mapping_same_entity" ? "superseded_by_maintained_mapping" : `superseded:${act.reason}`);
      out.superseded.push(`${a.canonicalName}: ${act.reason}`);
    } else {
      const f: DiscoveryFinding = { type: "mapping_conflict", category: a.category, parkId, canonicalId: a.canonicalId, canonicalName: a.canonicalName, provider: a.provider, entityId: a.entityId, providerName: a.providerName, entityType: a.entityType, evidence: act.evidence, limitations: ["a maintained mapping now exists; the provisional association was superseded, not merged"], dedupeKey: `mapping_conflict|${a.category}|${a.provider}|${a.canonicalId}|${a.entityId}|post_supersession` };
      if (await confirmDiscoveryFinding(q, f, today)) out.findingsOpened.push(`${a.canonicalName}: mapping_conflict`);
    }
  }
  const reviewed = (await readReviewedFindings(q, parkId)).filter((r) => categories.has(r.category));
  if (reviewed.length === 0) return;
  const live = await readAssociations(q, parkId);
  for (const r of reviewed) {
    const match = (a: StoredAssociation) => a.category === r.category && a.provider === r.provider && a.canonicalId === r.canonicalId && (r.entityId == null || a.entityId.toLowerCase() === r.entityId.toLowerCase());
    if (r.auditStatus === "rejected") {
      if (r.entityId) await insertRejection(q, { parkId, provider: r.provider, entityId: r.entityId, canonicalId: r.canonicalId }, `audit rejected finding ${r.type}`);
      for (const a of live.filter(match)) await retireAssociation(q, a, "rejected", `audit rejected finding ${r.type}`);
      await resolveDiscoveryFinding(q, parkId, r.dedupeKey, today, "rejected_by_audit");
    } else {
      if (r.type === "auto_mapping_applied") for (const a of live.filter(match)) await setAssociationReview(q, a, "confirmed");
      await resolveDiscoveryFinding(q, parkId, r.dedupeKey, today, "confirmed_by_audit");
    }
    out.reviewedApplied.push(`${r.type}:${r.auditStatus}`);
  }
}

async function persistFindings(q: Queryable, findings: ReadonlyArray<DiscoveryFinding>, today: string, out: DiscoveryStepResult): Promise<void> {
  for (const f of findings) if (await confirmDiscoveryFinding(q, f, today)) out.findingsOpened.push(`${f.canonicalName ?? f.providerName ?? f.entityId}: ${f.type}`);
}

// ============================================
// ENTERTAINMENT STEP
// ============================================

export interface EntertainmentDiscoveryStepArgs {
  parkId: ParkId;
  st: ParkEntertainmentShowtimes;
  liveResult: ThemeParksResult<ThemeParksLive> | null;
  historyResult?: ThemeParksResult<ThemeParksHistoryDaily> | null;
  instant: Date;
  dayEnd: boolean;
  legacyMapping?: EntertainmentProviderMapping[];
  registry?: EntertainmentLifecycleRegistry;
  maintained?: EntertainmentProviderMapping[];
}

export async function runEntertainmentDiscoveryStep(q: Queryable, a: EntertainmentDiscoveryStepArgs): Promise<DiscoveryStepResult> {
  const out = emptyResult();
  const { parkId, st, instant } = a;
  const today = st.localDate;
  const maintained = a.maintained ?? THEMEPARKS_ENTERTAINMENT_MAPPING;
  const registry = a.registry ?? ENTERTAINMENT_LIFECYCLE_REGISTRY;
  const claimedIds = new Set<string>();
  for (const m of maintained) if (m.disposition === "mapped") for (const r of m.provider) claimedIds.add(r.entityId.toLowerCase());

  // 1. reconcile
  await reconcileDiscovery(q, parkId, today, new Set<DiscoveryCategory>(["entertainment"]), { entertainment: maintained, catalogRefs: new Map(), claimedIds }, out);
  const provisional = (await readAssociations(q, parkId)).filter((x) => x.category === "entertainment");
  const rejections = await readRejections(q, parkId);

  const live = a.liveResult?.ok ? a.liveResult.data : null;
  if (!a.liveResult || !live || st.error) { out.status = "skipped"; out.notes.push("provider payload unavailable: no provider-only observation, no discovery"); return out; }
  const health = assessParkHealth(st);
  const payloadCurrent = !st.stale && st.fetchedLocalDate === st.localDate;

  // 2. provider-only lifecycle
  const all = buildParkAllEntertainment(parkId, a.liveResult, instant, a.historyResult ?? null, a.legacyMapping, provisional);
  const poEntries = all.entries.filter((e) => e.source === "provider_only");
  const names = new Map<string, string>();
  const observations: ShowDayObservation[] = [];
  for (const e of poEntries) {
    const id = e.showtime.provider[0]?.entityId.toLowerCase();
    if (!id) continue;
    names.set(id, e.name);
    const o = observeProviderOnlyDay({ parkId, entityId: id, name: e.name, entry: e.showtime, localDate: today, health, payloadCurrent, dayEnd: a.dayEnd, instant });
    if (o) observations.push(o);
  }
  if (observations.length > 0) await upsertObservations(q, observations);
  const rows = (await readEvidence(q, parkId, addDaysToLocalDate(today, -(LIFECYCLE_RETENTION_DAYS - 1)) ?? today, today)).filter((r) => isProviderOnlyShowKey(r.showKey));
  const states = await readProviderOnlyStates(q, parkId);
  const byEntity = new Map<string, typeof rows>();
  for (const r of rows) { const id = r.showKey.slice("provider:".length); byEntity.set(id, [...(byEntity.get(id) ?? []), r]); }
  const hiddenNow = new Set<string>();
  for (const id of new Set([...byEntity.keys(), ...states.keys()])) {
    const prev = states.get(id) ?? null;
    const ev = evaluateProviderOnlyLifecycle({
      today, state: prev ? ({ ...EMPTY_PROVIDER_ONLY_STATE, ...prev } as ProviderOnlyState) : null,
      observations: (byEntity.get(id) ?? []).map((r) => ({ localDate: r.localDate, dayClass: r.dayClass, basis: r.basis, final: r.final })),
    });
    if (ev.state.status === "hidden") hiddenNow.add(id);
    if (ev.transition === "hide") out.providerOnlyHidden.push(names.get(id) ?? id);
    if (ev.transition === "restore") out.providerOnlyRestored.push(names.get(id) ?? id);
    if (!prev && !ev.transition) continue; // nothing remembered for a never-hidden record
    if (prev && !ev.changed && prev.evaluatedLocalDate === today && prev.inactiveDays === ev.inactiveDays && prev.staleDays === ev.staleDays) continue;
    await writeProviderOnlyState(q, parkId, { ...ev.state, entityId: id, providerName: names.get(id) ?? prev?.providerName ?? id, inactiveDays: ev.inactiveDays, staleDays: ev.staleDays, evaluatedLocalDate: today });
  }

  // 3. discovery: only on a fresh, healthy, current-day, complete payload
  const eligible = health.healthy && payloadCurrent && live.droppedEntries === 0;
  if (!eligible) { out.notes.push("payload not eligible for discovery (stale / partial / unhealthy / entities dropped)"); return out; }
  const activeEntityIds = new Set<string>();
  for (const e of poEntries) if (e.showtime.performances.length > 0) for (const r of e.showtime.provider) activeEntityIds.add(r.entityId.toLowerCase());
  const res = discoverEntertainmentAssociations({
    parkId, live: live.entries.map((e) => ({ entityId: e.entityId, name: e.name, entityType: e.entityType, parkId: e.parkId })),
    maintained, legacyMapping: a.legacyMapping, existing: provisional, rejections, registry, held: hiddenNow, activeEntityIds,
  });
  const applied: ProvisionalAssociation[] = [];
  for (const assoc of res.associations) if (await insertAssociation(q, assoc, today)) { applied.push(assoc); out.associationsApplied.push(assoc.canonicalName); }
  // A finding for an association that was NOT newly inserted (race / index collision) is dropped: no finding without the record.
  const appliedKeys = new Set(applied.map((x) => autoMappingKey(x)));
  const findings = res.findings.filter((f) => f.type !== "auto_mapping_applied" || appliedKeys.has(autoMappingKey(f)));
  await persistFindings(q, findings, today, out);
  const eff = effectiveEntertainmentMapping([...provisional, ...applied], maintained);
  await persistFindings(q, discoverSeasonalEntertainmentGaps({ parkId, instant, today, live: live.entries.map((e) => ({ entityId: e.entityId, name: e.name, entityType: e.entityType, parkId: e.parkId })), mapping: eff }), today, out);
  return out;
}

// ============================================
// CATALOG (ATTRACTIONS / DINING / QUEUE-TIMES) STEP
// ============================================

/** Maintained catalog ThemeParks refs (attractions + dining), itemKey → lowercase entity ids, plus every claimed id. */
export function maintainedCatalogRefs(): { refs: Map<string, string[]>; claimed: Set<string> } {
  const refs = new Map<string, string[]>();
  const claimed = new Set<string>();
  for (const m of ATTRACTION_PROVIDER_MAPPING) if (m.disposition === "mapped") { const ids = m.provider.map((r) => r.entityId.toLowerCase()); refs.set(attractionItemKey(m.id), ids); ids.forEach((i) => claimed.add(i)); }
  for (const m of DINING_PROVIDER_MAPPING) if (m.disposition === "mapped") { const ids = m.provider.map((r) => r.entityId.toLowerCase()); refs.set(diningItemKey(m.parkId, m.name), ids); ids.forEach((i) => claimed.add(i)); }
  return { refs, claimed };
}

/** Park catalog items (attractions + in-park dining) with their maintained disposition. Experiences/non-park dining are unsupported: never listed. */
export function catalogItemRefsForPark(parkId: ParkId): CatalogItemRef[] {
  const out: CatalogItemRef[] = [];
  for (const a of mockAttractionWaits) {
    if (a.parkId !== parkId) continue;
    const d = getCatalogProviderDisposition("attraction", { id: a.id });
    out.push({ itemKey: attractionItemKey(a.id), name: a.name, category: "attraction", mapped: d.disposition === "mapped", refIds: d.disposition === "mapped" ? d.provider.map((r) => r.entityId.toLowerCase()) : [], ...(d.disposition === "unmapped" && /^ambiguous/i.test(d.reason) ? { heldReason: d.reason } : {}) });
  }
  for (const p of DINING_PLACES) {
    if (p.parkId !== parkId) continue;
    const d = getCatalogProviderDisposition("dining", { name: p.name, parkId });
    if (d.disposition === "unsupported") continue;
    out.push({ itemKey: diningItemKey(parkId, p.name), name: p.name, category: "dining", mapped: d.disposition === "mapped", refIds: d.disposition === "mapped" ? d.provider.map((r) => r.entityId.toLowerCase()) : [], ...(d.disposition === "unmapped" && /^ambiguous/i.test(d.reason) ? { heldReason: d.reason } : {}) });
  }
  return out;
}

export interface CatalogDiscoveryStepArgs {
  parkId: ParkId;
  today: string;
  /** `/children` of the park when reliable (non-stale, nothing dropped, ≥ MIN_CHILDREN) — else null (no children discovery). */
  children: ReadonlyArray<ThemeParksChild> | null;
  /** Queue-Times rides of the park when the request succeeded — else null. */
  qtRides: ReadonlyArray<QtRideLike> | null;
}

export async function runCatalogDiscoveryStep(q: Queryable, a: CatalogDiscoveryStepArgs): Promise<DiscoveryStepResult> {
  const out = emptyResult();
  const { parkId, today } = a;
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const mc = maintainedCatalogRefs();
  const cats = new Set<DiscoveryCategory>(["attraction", "dining"]);
  await reconcileDiscovery(q, parkId, today, cats, { catalogRefs: mc.refs, claimedIds: mc.claimed }, out);
  const existing = (await readAssociations(q, parkId)).filter((x) => cats.has(x.category));
  const rejections = await readRejections(q, parkId);

  if (a.children) {
    const items = catalogItemRefsForPark(parkId);
    const res = discoverCatalogChildAssociations({ parkId, children: a.children, items, existing, rejections, claimedIds: mc.claimed });
    const appliedKeys = new Set<string>();
    for (const assoc of res.associations) if (await insertAssociation(q, assoc, today)) { appliedKeys.add(autoMappingKey(assoc)); out.associationsApplied.push(assoc.canonicalName); }
    await persistFindings(q, res.findings.filter((f) => f.type !== "auto_mapping_applied" || appliedKeys.has(autoMappingKey(f))), today, out);
  } else out.notes.push("children payload unavailable/unreliable: no ThemeParks catalog discovery");

  if (a.qtRides && a.qtRides.length >= QT_MIN_RIDES_FOR_DISCOVERY) {
    const nameOf = new Map(mockAttractionWaits.map((m) => [m.id, m.name]));
    const baseline = await readBaseline(q, parkId, "queuetimes");
    const res = discoverQueueTimesIdentities({
      parkId, rides: a.qtRides, baseline, existing, rejections,
      resolve: (name) => { const r = resolveQueueTimesAttractionIdentity(name, resort, parkId); return r ? { canonicalId: attractionItemKey(r.canonicalId), canonicalName: r.canonicalName } : null; },
      isRegisteredVariant: (id) => !!findVariantByProviderId(resort, parkId, id),
    });
    await upsertBaseline(q, parkId, "queuetimes", res.baselineUpserts, today);
    const aliasApplied = new Set<string>();
    for (const assoc of res.associations) {
      const id = assoc.canonicalId.replace(/^attraction:/, "");
      const named = { ...assoc, canonicalName: nameOf.get(id) ?? assoc.canonicalName };
      if (await insertAssociation(q, named, today)) { aliasApplied.add(assoc.entityId); out.associationsApplied.push(`${named.canonicalName} (Queue-Times alias)`); }
    }
    await persistFindings(q, res.findings.map((f) => (f.type === "new_alias" && f.canonicalId ? { ...f, canonicalName: nameOf.get(f.canonicalId.replace(/^attraction:/, "")) ?? f.canonicalName } : f)), today, out);
    // Seasonal gaps: only CONFIRMED active overlay runs (official start reached; end null or not passed; not superseded).
    const liveCanonical = new Set<string>();
    for (const r of a.qtRides) { const x = resolveQueueTimesAttractionIdentity(r.name, resort, parkId); if (x) liveCanonical.add(x.canonicalId); const v = findVariantByProviderId(resort, parkId, r.id); if (v) liveCanonical.add(v.group.canonicalId); }
    const activeOverlays = SEASONAL_ATTRACTION_OVERLAYS.filter((o) => o.parkId === parkId && !o.timeSpecific && o.startDate !== null && today >= o.startDate && (o.endDate === null || today <= o.endDate) && !isSupersededOpenRun(o, today));
    await persistFindings(q, discoverAttractionSeasonalGaps({ parkId, today, activeOverlays, liveCanonicalIds: liveCanonical }), today, out);
  } else out.notes.push("Queue-Times payload unavailable/incomplete: no Queue-Times discovery");
  return out;
}

/** Extract the rides of a Queue-Times queue_times.json body (lands[].rides + rides). Unknown shapes → null. */
export function queueTimesRidesFromBody(body: unknown): QtRideLike[] | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { lands?: unknown; rides?: unknown };
  if (!Array.isArray(b.lands) && !Array.isArray(b.rides)) return null;
  const rides: QtRideLike[] = [];
  const take = (arr: unknown) => { if (Array.isArray(arr)) for (const r of arr) if (r && typeof r === "object" && typeof (r as QtRideLike).id === "number" && typeof (r as QtRideLike).name === "string") rides.push(r as QtRideLike); };
  if (Array.isArray(b.lands)) for (const l of b.lands) take((l as { rides?: unknown })?.rides);
  take(b.rides);
  return rides;
}

