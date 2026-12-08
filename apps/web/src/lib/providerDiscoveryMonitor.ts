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
  DISCOVERY_MAX_FINDINGS_PER_PARK_RUN,
  capDiscovery,
  planQueueTimesAliasReconciliation,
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
  normProviderName,
} from "./providerDiscovery";
import { DISCOVERY_DECISIONS, type DiscoveryDecision, decisionsForPark, isDecided, mergeRejections, repositoryRejections } from "./providerDiscoveryDecisions";
import {
  confirmDiscoveryFinding,
  readAllFindingKeys,
  readOpenFindingKeys,
  readReviewResolvedFindingKeys,
  renameAssociation,
  resolveFindingsForDecision,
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
const PROVISIONAL_LIMITATIONS_QT = ["Queue-Times remains the wait/status authority; this is identity evidence only", "provider evidence only (single provider, never independent confirmation)", "provisional: the maintained mapping/alias data was NOT changed; a reviewed PR must adopt or reject it"];
/** Baseline marker for observed in-park RESTAURANT ids (new-dining-candidate detection). */
export const DINING_SEEN = "dining-seen";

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
  /** Associations deferred (with their findings) by the per-run bound; re-discovered next run. */
  deferred: number;
  /** NEW findings this step may still open for the park this run (shared by every stage; defaults to the per-run cap). */
  findingBudget?: number;
}

const emptyResult = (): DiscoveryStepResult => ({ status: "ok", notes: [], associationsApplied: [], findingsOpened: [], superseded: [], reviewedApplied: [], providerOnlyHidden: [], providerOnlyRestored: [], deferred: 0, findingBudget: DISCOVERY_MAX_FINDINGS_PER_PARK_RUN });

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
  // Repository-maintained decisions (reviewed PRs): idempotent; a rejected match is retired and never recurs, a confirmed one is marked.
  const liveForDecisions = await readAssociations(q, parkId);
  for (const d of decisionsForPark(parkId, activeDecisions).filter((x) => categories.has(x.category))) {
    const hit = (a: StoredAssociation) => a.category === d.category && a.provider === d.provider && a.entityId.toLowerCase() === d.entityId && (d.canonicalId === null || a.canonicalId === d.canonicalId);
    if (d.decision === "rejected") {
      await insertRejection(q, { parkId, provider: d.provider, entityId: d.entityId, canonicalId: d.canonicalId }, `repository decision ${d.decidedOn}: ${d.reason}`.slice(0, 500));
      for (const a of liveForDecisions.filter(hit)) { await retireAssociation(q, a, "rejected", `repository decision ${d.decidedOn}`); out.reviewedApplied.push(`${a.canonicalName}:rejected_by_repository`); }
    } else for (const a of liveForDecisions.filter(hit)) if (a.reviewStatus !== "confirmed") { await setAssociationReview(q, a, "confirmed"); out.reviewedApplied.push(`${a.canonicalName}:confirmed_by_repository`); }
    await resolveFindingsForDecision(q, { parkId, provider: d.provider, category: d.category, entityId: d.entityId, canonicalId: d.canonicalId, decision: d.decision }, today);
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

let activeDecisions: ReadonlyArray<DiscoveryDecision> = DISCOVERY_DECISIONS;
/** DEV/tests only: run `fn` with another decisions list (the shipped repository file is the production source). Not re-entrant. */
export async function withDiscoveryDecisionsForDev<T>(decisions: ReadonlyArray<DiscoveryDecision>, fn: () => Promise<T>): Promise<T> {
  const prev = activeDecisions;
  activeDecisions = decisions;
  try { return await fn(); } finally { activeDecisions = prev; }
}

/** Durable DB rejections merged with the repository-maintained rejections (the same suppression either way). */
async function loadRejections(q: Queryable, parkId: ParkId) {
  return mergeRejections(await readRejections(q, parkId), repositoryRejections(activeDecisions, parkId));
}

/** Findings the repository has already decided (confirmed or rejected) never open or reopen. */
const notDecided = (f: DiscoveryFinding): boolean => f.type === "seasonal_data_missing" || !isDecided({ parkId: f.parkId, provider: f.provider, entityId: f.entityId, canonicalId: f.canonicalId }, activeDecisions);

const budgetLeft = (out: DiscoveryStepResult): number => out.findingBudget ?? DISCOVERY_MAX_FINDINGS_PER_PARK_RUN;

/**
 * Persist ordinary findings under the step's SHARED per-park budget: findings that cannot open (repository-decided, or resolved by a
 * review decision) never spend it; findings already open only refresh (free); NEW ones beyond the remaining budget are deferred and
 * re-surface on a later run (de-duplicated).
 */
async function persistFindings(q: Queryable, findings: ReadonlyArray<DiscoveryFinding>, today: string, out: DiscoveryStepResult, prepaid = false): Promise<void> {
  const candidates = findings.filter(notDecided);
  if (candidates.length === 0) return;
  const parkId = candidates[0].parkId;
  const open = await readOpenFindingKeys(q, parkId);
  const reviewed = await readReviewResolvedFindingKeys(q, parkId);
  for (const f of candidates) {
    if (reviewed.has(f.dedupeKey) && !open.has(f.dedupeKey)) continue; // cannot reopen
    const isNew = !open.has(f.dedupeKey);
    if (isNew && !prepaid && budgetLeft(out) <= 0) continue; // deferred: re-discovered next run
    if (await confirmDiscoveryFinding(q, f, today)) { out.findingsOpened.push(`${f.canonicalName ?? f.providerName ?? f.entityId}: ${f.type}`); if (!prepaid) out.findingBudget = budgetLeft(out) - 1; open.add(f.dedupeKey); }
  }
}

/**
 * Atomic association + audit-finding persistence (same locked transaction as the caller, so a failure rolls BOTH back). The result
 * is first bounded with `capDiscovery` (new findings only; an association is deferred together with its finding). An association
 * that already existed (insert is a no-op) opens no new finding — the existing one stands, or `healMissingFindings` recreates it.
 */
export async function persistPairs(q: Queryable, parkId: ParkId, res: { associations: ProvisionalAssociation[]; findings: DiscoveryFinding[] }, today: string, out: DiscoveryStepResult, label: (a: ProvisionalAssociation) => string): Promise<{ associations: ProvisionalAssociation[]; findings: DiscoveryFinding[] }> {
  const open = await readOpenFindingKeys(q, parkId);
  const reviewedKeys = await readReviewResolvedFindingKeys(q, parkId);
  // A repository decision already reviewed these: rejected → never applied; confirmed → applied pre-approved (review confirmed, no new finding, no cap cost).
  const preApproved = res.associations.filter((a) => isDecided({ parkId: a.parkId, provider: a.provider, entityId: a.entityId, canonicalId: a.canonicalId }, activeDecisions)?.decision === "confirmed");
  for (const a of preApproved) if (await insertAssociation(q, a, today)) { await setAssociationReview(q, a, "confirmed"); out.associationsApplied.push(`${label(a)} (pre-approved by repository decision)`); }
  const undecided = res.associations.filter((a) => !isDecided({ parkId: a.parkId, provider: a.provider, entityId: a.entityId, canonicalId: a.canonicalId }, activeDecisions));
  // Findings that can never open (repository-decided / resolved by a review) must not spend the budget: a NON-pair finding is dropped
  // before the cap (pair findings stay with their association so the unit is never split).
  const pairKeys = new Set(undecided.map((x) => `${x.canonicalId}|${x.entityId.toLowerCase()}`));
  const isPairLike = (f: DiscoveryFinding) => (f.type === "auto_mapping_applied" || f.type === "new_alias") && pairKeys.has(`${f.canonicalId}|${(f.entityId ?? "").toLowerCase()}`);
  const spendable = res.findings.filter((f) => isPairLike(f) || (notDecided(f) && !(reviewedKeys.has(f.dedupeKey) && !open.has(f.dedupeKey))));
  const capped = capDiscovery({ associations: undecided, findings: spendable }, budgetLeft(out), open);
  out.findingBudget = budgetLeft(out) - capped.findings.filter((f) => !open.has(f.dedupeKey)).length;
  const pairKey = (canonicalId: string | null, entityId: string | null | undefined) => `${canonicalId}|${(entityId ?? "").toLowerCase()}`;
  const assocKeys = new Set(capped.associations.map((x) => pairKey(x.canonicalId, x.entityId)));
  // A finding is a PAIR finding only when it belongs to an association applied in this run; a standalone name-drift `new_alias`
  // (no new association) is an ordinary finding and is persisted below.
  const isPair = (f: DiscoveryFinding) => (f.type === "auto_mapping_applied" || f.type === "new_alias") && assocKeys.has(pairKey(f.canonicalId, f.entityId));
  const pairFindings = new Map(capped.findings.filter(isPair).map((f) => [pairKey(f.canonicalId, f.entityId), f]));
  for (const assoc of capped.associations) {
    const f = pairFindings.get(pairKey(assoc.canonicalId, assoc.entityId));
    if (!f) continue; // cannot happen: capDiscovery keeps pairs together
    if (await insertAssociation(q, assoc, today)) {
      out.associationsApplied.push(label(assoc));
      if (await confirmDiscoveryFinding(q, f, today)) out.findingsOpened.push(`${assoc.canonicalName}: ${f.type}`);
    }
  }
  // Everything else (incl. standalone name-drift findings) persists normally; a pair finding never opens without its association.
  await persistFindings(q, capped.findings.filter((f) => !isPair(f)), today, out, true); // already charged by the cap above
  out.deferred += undecided.length - capped.associations.length;
  return capped;
}

/**
 * Heal: a provisional association that is NOT yet reviewed and has no finding at all (e.g. created before the audit finding was
 * guaranteed) gets its mandatory finding now, so every automatic association stays reviewable.
 */
export async function healMissingFindings(q: Queryable, parkId: ParkId, today: string, out: DiscoveryStepResult): Promise<void> {
  const keys = await readAllFindingKeys(q, parkId);
  for (const a of (await readAssociations(q, parkId)).filter((x) => x.reviewStatus === "unreviewed")) {
    const type = a.kind === "alias" ? "new_alias" : "auto_mapping_applied";
    const dedupeKey = type === "new_alias" ? `new_alias|${a.category}|${a.provider}|${a.canonicalId}|${a.entityId}` : autoMappingKey(a);
    if (keys.has(dedupeKey) || (type === "new_alias" && [...keys].some((k) => k.startsWith(`${dedupeKey}|rename:`))) || isDecided({ parkId, provider: a.provider, entityId: a.entityId, canonicalId: a.canonicalId }, activeDecisions)) continue;
    const f: DiscoveryFinding = { type, category: a.category, parkId, canonicalId: a.canonicalId, canonicalName: a.canonicalName, provider: a.provider, entityId: a.entityId, providerName: a.providerName, entityType: a.entityType, evidence: { basis: "recovered: the provisional association exists but its audit finding was missing", kind: a.kind }, limitations: ["provider evidence only (single provider, never independent confirmation)", "provisional: the maintained mapping/alias data was NOT changed; a reviewed PR must adopt or reject it"], dedupeKey };
    if (await confirmDiscoveryFinding(q, f, today)) out.findingsOpened.push(`${a.canonicalName}: ${type} (recovered)`);
  }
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
  const rejections = await loadRejections(q, parkId);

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
  await persistPairs(q, parkId, res, today, out, (assoc) => assoc.canonicalName);
  await healMissingFindings(q, parkId, today, out);
  const nowProvisional = (await readAssociations(q, parkId)).filter((x) => x.category === "entertainment");
  const eff = effectiveEntertainmentMapping(nowProvisional, maintained, a.legacyMapping);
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
    out.push({ itemKey: attractionItemKey(a.id), name: a.name, category: "attraction", mapped: d.disposition === "mapped", refIds: d.disposition === "mapped" ? d.provider.map((r) => r.entityId.toLowerCase()) : [], ...(d.disposition === "mapped" ? { refs: d.provider.map((r) => ({ entityId: r.entityId.toLowerCase(), providerName: r.providerName })) } : {}), ...(d.disposition === "unmapped" && /^ambiguous/i.test(d.reason) ? { heldReason: d.reason } : {}) });
  }
  for (const p of DINING_PLACES) {
    if (p.parkId !== parkId) continue;
    const d = getCatalogProviderDisposition("dining", { name: p.name, parkId });
    if (d.disposition === "unsupported") continue;
    out.push({ itemKey: diningItemKey(parkId, p.name), name: p.name, category: "dining", mapped: d.disposition === "mapped", refIds: d.disposition === "mapped" ? d.provider.map((r) => r.entityId.toLowerCase()) : [], ...(d.disposition === "mapped" ? { refs: d.provider.map((r) => ({ entityId: r.entityId.toLowerCase(), providerName: r.providerName })) } : {}), ...(d.disposition === "unmapped" && /^ambiguous/i.test(d.reason) ? { heldReason: d.reason } : {}) });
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
  /** DEV/tests: override the per-run finding budget (defaults to the per-park cap). */
  findingBudget?: number;
}

export async function runCatalogDiscoveryStep(q: Queryable, a: CatalogDiscoveryStepArgs): Promise<DiscoveryStepResult> {
  const out = emptyResult();
  if (a.findingBudget !== undefined) out.findingBudget = a.findingBudget;
  const { parkId, today } = a;
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const mc = maintainedCatalogRefs();
  const cats = new Set<DiscoveryCategory>(["attraction", "dining"]);
  await reconcileDiscovery(q, parkId, today, cats, { catalogRefs: mc.refs, claimedIds: mc.claimed }, out);
  const rejections = await loadRejections(q, parkId);
  const qtResolve = (name: string) => { const r = resolveQueueTimesAttractionIdentity(name, resort, parkId); return r ? { canonicalId: attractionItemKey(r.canonicalId), canonicalName: r.canonicalName } : null; };
  const qtIsVariant = (id: number) => !!findVariantByProviderId(resort, parkId, id);
  const qtUsable = a.qtRides !== null && a.qtRides.length >= QT_MIN_RIDES_FOR_DISCOVERY;

  // Queue-Times alias reconciliation: maintained data that now resolves an alias's name supersedes it (a different canonical also
  // opens a conflict); a re-renamed ride retires the alias (the baseline then yields a fresh alias for the new name).
  if (qtUsable) {
    const aliases = (await readAssociations(q, parkId)).filter((x) => x.provider === "queuetimes" && x.kind === "alias");
    for (const act of planQueueTimesAliasReconciliation({ parkId, aliases, rides: a.qtRides!, resolve: qtResolve, isRegisteredVariant: qtIsVariant })) {
      const x = act.association;
      if (act.kind === "supersede") {
        await retireAssociation(q, x, "superseded", act.reason);
        await resolveDiscoveryFinding(q, parkId, `new_alias|${x.category}|${x.provider}|${x.canonicalId}|${x.entityId}`, today, `superseded:${act.reason}`);
        out.superseded.push(`${x.canonicalName} (Queue-Times alias): ${act.reason}`);
      } else if (act.kind === "renamed") {
        // The rename and its replacement finding are ONE unit: when the shared budget cannot fit the finding, the alias keeps its old
        // name (and its open finding) and the rename is re-planned on the next run, so an alias never applies under a new name unreviewed.
        if (budgetLeft(out) <= 0) { out.deferred++; continue; }
        await renameAssociation(q, x, act.newProviderName);
        await resolveDiscoveryFinding(q, parkId, `new_alias|${x.category}|${x.provider}|${x.canonicalId}|${x.entityId}`, today, "superseded:name_changed");
        await persistFindings(q, [{ type: "new_alias", category: "attraction", parkId, canonicalId: x.canonicalId, canonicalName: x.canonicalName, provider: "queuetimes", entityId: x.entityId, providerName: act.newProviderName, entityType: x.entityType, evidence: { previousProviderName: x.providerName, providerName: act.newProviderName, basis: "stable Queue-Times ride id renamed again to another name that resolves nowhere; the alias was re-pointed and re-opened for review" }, limitations: PROVISIONAL_LIMITATIONS_QT, dedupeKey: `new_alias|attraction|queuetimes|${x.canonicalId}|${x.entityId}|rename:${normProviderName(act.newProviderName)}` }], today, out); // a distinct key per rename: a reviewed (never-reopening) earlier finding cannot swallow the new review
        out.superseded.push(`${x.canonicalName} (Queue-Times alias): renamed`);
      } else {
        const f: DiscoveryFinding = { type: "mapping_conflict", category: "attraction", parkId, canonicalId: x.canonicalId, canonicalName: x.canonicalName, provider: "queuetimes", entityId: x.entityId, providerName: x.providerName, entityType: x.entityType, evidence: act.evidence, limitations: ["a maintained alias now exists; the provisional alias was superseded, not merged"], dedupeKey: `mapping_conflict|attraction|queuetimes|${x.canonicalId}|${x.entityId}|post_supersession` };
        await persistFindings(q, [f], today, out);
      }
    }
  }
  const existing = (await readAssociations(q, parkId)).filter((x) => cats.has(x.category));

  if (a.children) {
    const items = catalogItemRefsForPark(parkId);
    const seenRows = (await readBaseline(q, parkId, "themeparks")).filter((r) => r.canonicalId === DINING_SEEN);
    const res = discoverCatalogChildAssociations({ parkId, children: a.children, items, existing, rejections, claimedIds: mc.claimed, seenDiningIds: seenRows.length > 0 ? new Set(seenRows.map((r) => r.entityId)) : null });
    const capped = await persistPairs(q, parkId, res, today, out, (assoc) => assoc.canonicalName);
    await healMissingFindings(q, parkId, today, out);
    // Baseline: every observed restaurant plus the candidates that actually opened (deferred candidates re-surface next run).
    const kept = capped.findings.filter((f) => f.type === "new_catalog_candidate" && f.category === "dining").map((f) => f.entityId!);
    const nameOfChild = new Map(a.children.map((c) => [c.entityId.toLowerCase(), c.name]));
    await upsertBaseline(q, parkId, "themeparks", [...res.seenDiningIds, ...kept].map((id) => ({ entityId: id, canonicalId: DINING_SEEN, providerName: nameOfChild.get(id) ?? id })), today);
    if (seenRows.length === 0) out.notes.push("dining baseline seeded: new-dining-candidate detection starts next run");
  } else out.notes.push("children payload unavailable/unreliable: no ThemeParks catalog discovery");

  if (a.qtRides && qtUsable) {
    const nameOf = new Map(mockAttractionWaits.map((m) => [m.id, m.name]));
    const baseline = (await readBaseline(q, parkId, "queuetimes"));
    const res = discoverQueueTimesIdentities({ parkId, rides: a.qtRides, baseline, existing, rejections, resolve: qtResolve, isRegisteredVariant: qtIsVariant });
    const named = {
      ...res,
      associations: res.associations.map((assoc) => ({ ...assoc, canonicalName: nameOf.get(assoc.canonicalId.replace(/^attraction:/, "")) ?? assoc.canonicalName })),
      findings: res.findings.map((f) => (f.type === "new_alias" && f.canonicalId ? { ...f, canonicalName: nameOf.get(f.canonicalId.replace(/^attraction:/, "")) ?? f.canonicalName } : f)),
    };
    const qtCapped = await persistPairs(q, parkId, named, today, out, (assoc) => `${assoc.canonicalName} (Queue-Times alias)`);
    // The baseline is the evidence a stable-id drift is re-discovered from: a drift finding the cap deferred must keep its PREVIOUS
    // baseline row, so it surfaces on a later run instead of being lost (baseline changes follow the findings that survive the cap).
    const keptFindings = new Set(qtCapped.findings);
    const deferredDrift = new Set(named.findings.filter((f) => f.type === "identity_drift" && !keptFindings.has(f)).map((f) => f.entityId));
    await upsertBaseline(q, parkId, "queuetimes", res.baselineUpserts.filter((u) => !deferredDrift.has(u.entityId)), today);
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

