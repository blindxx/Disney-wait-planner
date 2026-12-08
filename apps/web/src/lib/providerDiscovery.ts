/**
 * providerDiscovery.ts — Phase 14.8D automated provider discovery, provisional mapping and reconciliation.
 * PURE (no I/O, no clock): the scheduled monitors feed it provider payloads; `providerDiscoveryStore.ts`
 * persists its output. It never edits a catalog, mapping, alias map, registry, planned closure or the
 * repository. Maintained data ALWAYS wins; everything produced here is provisional and audit-reviewed.
 *
 * WHAT IT DOES
 *  1. Provisional MAPPINGS (`ProvisionalAssociation`, kind "mapping"): a provider entity is associated with an
 *     UNMAPPED catalog identity only when the match is deterministic and unique — the entity's published name
 *     resolves through the EXISTING maintained resolvers (entertainment: `resolveEntertainmentKey`; attractions /
 *     dining: exact normalized name; never fuzzy), the park-qualified provider type is right (SHOW / ATTRACTION /
 *     RESTAURANT), the UUID is canonical and parented to this park, exactly one entity and one catalog identity
 *     are involved, the entity is unclaimed (maintained mapping, legacy registry, another provisional record,
 *     registered party offering) and nothing rejected/held applies. Anything else becomes a finding, never a mapping.
 *  2. ALIASES (kind "alias"): a stable provider id whose name changed. Queue-Times ride ids are tracked in a baseline;
 *     a stable id whose previous name resolved to canonical X and whose new name resolves nowhere is a provisional
 *     alias for X (applied by the Queue-Times proxy by restoring the baseline name — liveWaitApi.ts is untouched).
 *  3. FINDINGS (`DiscoveryFinding`, types in `DISCOVERY_FINDING_TYPES`), de-duplicated by `dedupeKey`.
 *  4. Seasonal-window monitoring: missing expected provider data inside a CONFIRMED active window is a finding;
 *     nothing about overlay eligibility, branding, dates or closures is ever inferred from provider names.
 *
 * Registry hold: a catalog identity with a reviewed `hidden` registry decision (e.g. announced-but-not-started
 * shows) never receives an automatic mapping — it is flagged `mapping_candidate_ambiguous` (`registry_hold`), so
 * discovery alone cannot activate it or override a future-return/discontinued decision.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { ENTERTAINMENT_LIFECYCLE_REGISTRY, type EntertainmentLifecycleRegistry } from "./entertainmentLifecycleRegistry";
import { ENTERTAINMENT_PLACES, resolveEntertainmentKey } from "./entertainmentSuggestions";
import { EVENT_EXCLUSIVE_MEETS } from "./eventExclusiveMeets";
import { PARK_TO_RESORT } from "./parkMetadata";
import { getSeasonalEntertainmentRank } from "./seasonalEntertainment";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import { CANONICAL_UUID_RE } from "./provisionalMapping";
import {
  LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
  THEMEPARKS_ENTERTAINMENT_MAPPING,
  entertainmentMappingKey,
  legacyProviderEntityIds,
  type EntertainmentProviderMapping,
} from "./themeParksEntertainmentMapping";

export { effectiveEntertainmentMapping, effectiveProvisionalEntityIds } from "./provisionalMapping";

// ============================================
// CONTRACT
// ============================================

export const DISCOVERY_FINDING_TYPES = [
  "auto_mapping_applied", // a provisional association was applied automatically (EVERY one requires audit review)
  "mapping_candidate_ambiguous", // a candidate exists but was NOT mapped (ambiguous / held / wrong type / duplicate)
  "mapping_conflict", // a candidate collides with a maintained or provisional identity (never overwritten)
  "identity_drift", // a maintained/provisional identity changed (name, type, missing entity)
  "replacement_uuid_candidate", // a different entity now matches a mapped identity whose entity vanished (never overwritten)
  "new_alias", // stable provider id published under a new name (provisional alias)
  "new_catalog_candidate", // newly active provider entity with no canonical catalog match (never auto-created)
  "seasonal_data_missing", // expected provider data absent during a confirmed active seasonal window
] as const;
export type DiscoveryFindingType = (typeof DISCOVERY_FINDING_TYPES)[number];

export type DiscoveryFindingGroup = "mapping" | "identity" | "catalog_gap" | "seasonal";
export const DISCOVERY_FINDING_GROUP: Record<DiscoveryFindingType, DiscoveryFindingGroup> = {
  auto_mapping_applied: "mapping",
  mapping_candidate_ambiguous: "mapping",
  mapping_conflict: "identity",
  identity_drift: "identity",
  replacement_uuid_candidate: "identity",
  new_alias: "identity",
  new_catalog_candidate: "catalog_gap",
  seasonal_data_missing: "seasonal",
};

export type DiscoveryCategory = "entertainment" | "attraction" | "dining";
export type DiscoveryProvider = "themeparks" | "queuetimes";

/** Audit review states (set by the audit/operator; the monitor only reads them). */
export const DISCOVERY_REVIEW_STATUSES = ["unreviewed", "confirmed", "rejected"] as const;
export type DiscoveryReviewStatus = (typeof DISCOVERY_REVIEW_STATUSES)[number];

export interface DiscoveryFinding {
  type: DiscoveryFindingType;
  category: DiscoveryCategory;
  parkId: ParkId;
  /** Park-qualified canonical identity (e.g. `epcot:joyful a celebration of the season`, `attraction:<id>`); null for uncatalogued candidates. */
  canonicalId: string | null;
  canonicalName: string | null;
  provider: DiscoveryProvider;
  entityId: string | null;
  providerName: string | null;
  entityType: string | null;
  evidence: Record<string, unknown>;
  limitations: string[];
  /** Stable natural key: an unchanged discovery never creates a second finding. */
  dedupeKey: string;
}

export type AssociationKind = "mapping" | "alias";

/** A provisional association (never a maintained mapping). */
export interface ProvisionalAssociation {
  parkId: ParkId;
  category: DiscoveryCategory;
  provider: DiscoveryProvider;
  kind: AssociationKind;
  /** Park-qualified canonical identity key. */
  canonicalId: string;
  canonicalName: string;
  /** Provider entity id (lowercase UUID; Queue-Times: the numeric ride id as a string). */
  entityId: string;
  entityType: string;
  providerName: string;
}

/** Durable rejection exception: `canonicalId: null` rejects the entity for every identity. */
export interface DiscoveryRejection {
  parkId: ParkId;
  provider: DiscoveryProvider;
  entityId: string;
  canonicalId: string | null;
}

export interface DiscoveryEntity {
  entityId: string;
  name: string;
  entityType: string;
  /** Provider parent park UUID (null = unknown). */
  parkId: string | null;
}

/** Per run, per park, per step: at most this many NEW findings are opened; the rest are DEFERRED (they re-surface next run, de-duplicated). */
export const DISCOVERY_MAX_FINDINGS_PER_PARK_RUN = 40;

type CapInput = { associations: ProvisionalAssociation[]; findings: DiscoveryFinding[] };
const pairKey = (x: { canonicalId: string | null; entityId: string | null }): string => `${x.canonicalId}|${(x.entityId ?? "").toLowerCase()}`;
const isPairFinding = (f: DiscoveryFinding): boolean => f.type === "auto_mapping_applied" || f.type === "new_alias";

/**
 * Bounded persistence contract (pure). An automatic association and its mandatory audit finding are ONE unit: this keeps at most
 * `cap` NEW findings (findings whose key is already open only refresh and cost nothing), ranks association pairs first, and
 * DEFERS an association together with its finding — an association is never returned without its finding, so a cap can never
 * leave an automatic mapping un-reviewable. Deferred pairs are re-discovered on the next run (deterministic order).
 */
export function capDiscovery<R extends CapInput>(res: R, cap: number = DISCOVERY_MAX_FINDINGS_PER_PARK_RUN, openKeys: ReadonlySet<string> = new Set()): R {
  const paired = new Set(res.associations.map(pairKey));
  const pair = (f: DiscoveryFinding) => isPairFinding(f) && paired.has(pairKey(f));
  const ordered = [...res.findings.filter(pair), ...res.findings.filter((f) => !pair(f))];
  const kept: DiscoveryFinding[] = [];
  const keptPairs = new Set<string>();
  let fresh = 0;
  for (const f of ordered) {
    const isNew = !openKeys.has(f.dedupeKey);
    if (isNew && fresh >= cap) continue;
    if (isNew) fresh++;
    kept.push(f);
    if (pair(f)) keptPairs.add(pairKey(f));
  }
  return { ...res, findings: kept, associations: res.associations.filter((a) => keptPairs.has(pairKey(a))) };
}
/** Names that denote character meets / roaming entertainment: excluded from new-candidate flags (catalog taxonomy). */
const MEET_NAME_RE = /\b(meet|greeting|greetings|character)\b/i;

export const slug = (s: string): string => s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
/** Name-drift evidence kinds: the OBSERVED provider name is part of the key (see `finding`). */
const NAME_DRIFT_KINDS = new Set(["provider_name_changed", "stable_id_now_resolves_elsewhere"]);
const finding = (f: Omit<DiscoveryFinding, "dedupeKey"> & { dedupeKey?: string }): DiscoveryFinding => {
  const base = [f.type, f.category, f.provider, f.canonicalId ?? "-", f.entityId ?? "-"].join("|");
  // A stable id renamed AGAIN is a different observation: an unchanged name keeps deduplicating, a new name opens a new
  // finding, so a reviewed earlier rename can never swallow a later one (review-resolved keys never reopen).
  const drift = typeof f.evidence?.kind === "string" && NAME_DRIFT_KINDS.has(f.evidence.kind) && f.providerName ? `${base}|name:${normProviderName(f.providerName)}` : base;
  return { ...f, dedupeKey: f.dedupeKey ?? drift };
};

export const PROVISIONAL_LIMITATIONS = [
  "provider evidence only (single provider, never independent confirmation)",
  "provisional: the maintained mapping/alias data was NOT changed; a reviewed PR must adopt or reject it",
];

export function isRejected(r: ReadonlyArray<DiscoveryRejection>, parkId: ParkId, provider: DiscoveryProvider, entityId: string, canonicalId: string | null): boolean {
  const id = entityId.toLowerCase();
  return r.some((x) => x.parkId === parkId && x.provider === provider && x.entityId.toLowerCase() === id && (x.canonicalId === null || x.canonicalId === canonicalId));
}

// ============================================
// ENTERTAINMENT (ThemeParks SHOW entities)
// ============================================

type PlaceLike = { name: string; parkId?: ParkId; availabilityType?: string };

export interface EntertainmentDiscoveryInput {
  parkId: ParkId;
  /** The park's live entities. The CALLER guarantees a fresh, healthy, current-day, non-stale payload with nothing dropped. */
  live: ReadonlyArray<DiscoveryEntity>;
  maintained?: EntertainmentProviderMapping[];
  legacyMapping?: EntertainmentProviderMapping[];
  /** Existing provisional associations (any park/category; filtered here). */
  existing: ReadonlyArray<ProvisionalAssociation>;
  rejections: ReadonlyArray<DiscoveryRejection>;
  registry?: EntertainmentLifecycleRegistry;
  places?: ReadonlyArray<PlaceLike>;
  /** Stale-hidden provider-only entities: never auto-mapped until a verified performance restores them. */
  held?: ReadonlySet<string>;
  /** Entities with a verified performance today (lowercase ids): only these can become new-catalog candidates. */
  activeEntityIds?: ReadonlySet<string>;
  /** Extra known exclusions (lowercase ids), besides registered party meets/offerings. */
  excludedEntityIds?: ReadonlySet<string>;
  resolveKey?: (name: string, resort: ResortId) => string | null;
}

export interface EntertainmentDiscoveryResult {
  associations: ProvisionalAssociation[];
  findings: DiscoveryFinding[];
}

const knownExcludedIds = (extra?: ReadonlySet<string>): Set<string> => new Set([...EVENT_EXCLUSIVE_MEETS.map((m) => m.entityId.toLowerCase()), ...(extra ?? [])]);

/** Pure entertainment discovery for one park. Deterministic: candidates are processed in (name, id) order. */
export function discoverEntertainmentAssociations(input: EntertainmentDiscoveryInput): EntertainmentDiscoveryResult {
  const { parkId } = input;
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const maintained = input.maintained ?? THEMEPARKS_ENTERTAINMENT_MAPPING;
  const legacy = input.legacyMapping ?? LEGACY_ENTERTAINMENT_PROVIDER_MAPPING;
  const registry = input.registry ?? ENTERTAINMENT_LIFECYCLE_REGISTRY;
  const places = (input.places ?? ENTERTAINMENT_PLACES).filter((p) => p.parkId === parkId);
  const resolveKey = input.resolveKey ?? resolveEntertainmentKey;
  const parkUuid = THEMEPARKS_PARKS[parkId].entityId.toLowerCase();
  const out: EntertainmentDiscoveryResult = { associations: [], findings: [] };
  const existing = input.existing.filter((a) => a.parkId === parkId && a.category === "entertainment" && a.provider === "themeparks" && a.kind === "mapping");
  const existingByCanon = new Map(existing.map((a) => [a.canonicalId, a]));

  // Claimed provider ids: maintained, legacy (manual/discovered), provisional, registered party offerings.
  const maintainedByKey = new Map(maintained.map((m) => [entertainmentMappingKey(m.parkId, m.dwpName), m]));
  const claimed = new Map<string, string>(); // id -> owner label
  for (const m of maintained) if (m.disposition === "mapped") for (const r of m.provider) claimed.set(r.entityId.toLowerCase(), `maintained:${entertainmentMappingKey(m.parkId, m.dwpName)}`);
  for (const id of legacyProviderEntityIds(legacy)) claimed.set(id.toLowerCase(), "legacy");
  for (const a of existing) claimed.set(a.entityId.toLowerCase(), `provisional:${a.canonicalId}`);
  const excluded = knownExcludedIds(input.excludedEntityIds);
  const liveIds = new Set(input.live.map((e) => e.entityId.toLowerCase()));

  const placeByCanon = new Map<string, PlaceLike>();
  for (const p of places) placeByCanon.set(entertainmentMappingKey(parkId, p.name), p);

  // 1. name → catalog place (maintained resolver, exact/approved alias only), grouped per place.
  type Cand = { e: DiscoveryEntity; id: string; reason: string | null };
  const byPlace = new Map<string, Cand[]>();
  const uncatalogued: DiscoveryEntity[] = [];
  const sorted = [...input.live].sort((a, b) => a.name.localeCompare(b.name) || a.entityId.localeCompare(b.entityId));
  for (const e of sorted) {
    const id = e.entityId.toLowerCase();
    const k = resolveKey(e.name, resort);
    const canon = k ? `${parkId}:${k}` : null;
    const place = canon ? placeByCanon.get(canon) : undefined;
    if (!place || !canon) { if (e.entityType === "SHOW") uncatalogued.push(e); continue; }
    let reason: string | null = null;
    if (e.entityType !== "SHOW") reason = `wrong_type: provider entityType is ${e.entityType}, expected SHOW`;
    else if (!CANONICAL_UUID_RE.test(e.entityId)) reason = "malformed_id: not a lowercase canonical UUID";
    else if (e.parkId === null || e.parkId.toLowerCase() !== parkUuid) reason = "wrong_park: entity is not parented to this park";
    byPlace.set(canon, [...(byPlace.get(canon) ?? []), { e, id, reason }]);
  }
  // An entity matching two places cannot occur (single resolver result), but an id repeated in the feed is a duplicate.
  const idCount = new Map<string, number>();
  for (const e of input.live) idCount.set(e.entityId.toLowerCase(), (idCount.get(e.entityId.toLowerCase()) ?? 0) + 1);

  const heldByRegistry = (name: string): boolean => registry.records.some((r) => entertainmentMappingKey(r.parkId, r.name) === entertainmentMappingKey(parkId, name) && r.visibility.decision === "hidden");

  for (const [canon, cands] of [...byPlace].sort((a, b) => a[0].localeCompare(b[0]))) {
    const place = placeByCanon.get(canon)!;
    const m = maintainedByKey.get(canon);
    const mk = (type: DiscoveryFindingType, c: Cand, evidence: Record<string, unknown>) => out.findings.push(finding({
      type, category: "entertainment", parkId, canonicalId: canon, canonicalName: place.name, provider: "themeparks",
      entityId: c.id, providerName: c.e.name, entityType: c.e.entityType, evidence, limitations: PROVISIONAL_LIMITATIONS,
    }));
    const unclaimed = cands.filter((c) => !claimed.has(c.id) || claimed.get(c.id) === `provisional:${canon}`);
    const fresh = unclaimed.filter((c) => claimed.get(c.id) !== `provisional:${canon}`);
    // Existing provisional association for this canon: name/type drift of its entity.
    const prov = existingByCanon.get(canon);
    if (prov) {
      const pc = cands.find((c) => c.id === prov.entityId.toLowerCase());
      if (pc && normProviderName(pc.e.name) !== normProviderName(prov.providerName)) {
        mk("new_alias", pc, { previousProviderName: prov.providerName, providerName: pc.e.name, basis: "stable provider id, name changed, still resolves to the same catalog identity" });
      }
      // a different clean entity while the provisional one is still published → conflict (never replaced)
      const provEligible = fresh.filter((c) => !c.reason && !isRejected(input.rejections, parkId, "themeparks", c.id, canon));
      for (const c of provEligible) {
        if (liveIds.has(prov.entityId.toLowerCase())) mk("mapping_conflict", c, { reason: "second entity matches an identity that already has a provisional mapping", provisionalEntityId: prov.entityId });
        else if (provEligible.length > 1) mk("mapping_candidate_ambiguous", c, { reason: "several eligible replacement entities for a provisionally mapped identity whose entity is absent", provisionalEntityId: prov.entityId, candidates: provEligible.map((x) => ({ entityId: x.id, providerName: x.e.name })) });
        else mk("replacement_uuid_candidate", c, { provisionalEntityId: prov.entityId, note: "the provisionally mapped entity is absent from the healthy feed; the provisional association was NOT overwritten" });
      }
      continue;
    }
    if (m?.disposition === "mapped") {
      // Maintained identity: names that resolve here but are NOT its refs are flagged, never mapped or overwritten.
      const refIds = m.provider.map((r) => r.entityId.toLowerCase());
      const refsGone = refIds.every((id) => !liveIds.has(id));
      const replEligible = fresh.filter((c) => !c.reason && !(input.rejections && isRejected(input.rejections, parkId, "themeparks", c.id, canon)));
      for (const c of fresh) {
        if (input.rejections && isRejected(input.rejections, parkId, "themeparks", c.id, canon)) continue;
        if (c.reason) { mk("mapping_candidate_ambiguous", c, { reason: c.reason, maintainedEntityIds: refIds }); continue; }
        if (refsGone && replEligible.length > 1) { mk("mapping_candidate_ambiguous", c, { reason: "several eligible replacement entities for a mapped identity whose entities are all absent", maintainedEntityIds: refIds, candidates: replEligible.map((x) => ({ entityId: x.id, providerName: x.e.name })) }); continue; }
        if (refsGone) mk("replacement_uuid_candidate", c, { maintainedEntityIds: refIds, maintainedProviderNames: m.provider.map((r) => r.providerName), note: "every maintained entity is absent from the healthy feed; the maintained mapping was NOT overwritten" });
        else mk("mapping_conflict", c, { reason: "an additional entity resolves to a mapped identity whose entities are still published", maintainedEntityIds: refIds });
      }
      // Name drift of a maintained ref that is still published.
      for (const r of m.provider) {
        const pc = cands.find((c) => c.id === r.entityId.toLowerCase());
        if (pc && normProviderName(pc.e.name) !== normProviderName(r.providerName)) mk("new_alias", pc, { previousProviderName: r.providerName, providerName: pc.e.name, basis: "maintained provider id published under a new name that still resolves to the same catalog identity" });
      }
      continue;
    }
    // Unmapped (or no disposition) catalog identity.
    const visible = fresh.filter((c) => !isRejected(input.rejections, parkId, "themeparks", c.id, canon));
    if (visible.length === 0) continue; // rejected / already claimed elsewhere: suppressed
    const clean = visible.filter((c) => !c.reason);
    const why = (reason: string, c: Cand, extra: Record<string, unknown> = {}) => mk("mapping_candidate_ambiguous", c, { reason, candidates: visible.map((x) => ({ entityId: x.id, providerName: x.e.name, entityType: x.e.entityType, rejected: x.reason })), ...extra });
    if (clean.length === 0) { why(visible[0].reason ?? "no clean candidate", visible[0]); continue; }
    if (visible.length > 1) { why("duplicate_candidates: more than one provider entity resolves to this catalog identity", clean[0]); continue; }
    const c = clean[0];
    if ((idCount.get(c.id) ?? 0) > 1) { why("duplicate_id: the feed lists this entity id more than once", c); continue; }
    if (excluded.has(c.id)) { continue; } // registered party offering/meet: a known exclusion, never mapped
    if (heldByRegistry(place.name)) { why("registry_hold: a reviewed registry decision hides this show; discovery never activates it", c, { note: "the audit decides at the registry start-date/return review" }); continue; }
    if (input.held?.has(c.id)) { why("stale_hold: the provider-only record is stale-hidden; held until a verified performance restores it", c); continue; }
    const assoc: ProvisionalAssociation = { parkId, category: "entertainment", provider: "themeparks", kind: "mapping", canonicalId: canon, canonicalName: place.name, entityId: c.id, entityType: "SHOW", providerName: c.e.name };
    out.associations.push(assoc);
    mk("auto_mapping_applied", c, { disposition: m ? "unmapped (maintained)" : "no maintained disposition", maintainedReason: m && m.disposition === "unmapped" ? m.reason : null, availabilityType: place.availabilityType ?? "regular", basis: "unique deterministic name match through the maintained resolver; park-qualified SHOW with a canonical UUID; unclaimed" });
  }

  // 2. Provisional associations whose entity vanished or changed type (never overwritten).
  for (const a of existing) {
    const live = input.live.find((e) => e.entityId.toLowerCase() === a.entityId.toLowerCase());
    const place = placeByCanon.get(a.canonicalId);
    const base = { category: "entertainment" as const, parkId, canonicalId: a.canonicalId, canonicalName: a.canonicalName, provider: "themeparks" as const, entityId: a.entityId, providerName: a.providerName, limitations: PROVISIONAL_LIMITATIONS };
    if (!live) {
      // Seasonal/limited shows legitimately leave the feed: flag only regular shows (absence is evidence of drift only then).
      if (place && (place.availabilityType === undefined || place.availabilityType === "regular")) out.findings.push(finding({ ...base, type: "identity_drift", entityType: a.entityType, evidence: { kind: "entity_missing", note: "the provisionally mapped entity is no longer published; the association was not changed" } }));
    } else if (live.entityType !== a.entityType) {
      out.findings.push(finding({ ...base, type: "identity_drift", entityType: live.entityType, evidence: { kind: "entity_type_changed", previousType: a.entityType, entityType: live.entityType } }));
    }
  }

  // 2b. Stable-id name drift, INDEPENDENT of name resolution: a maintained or provisional ref that is still published under its UUID
  // but with a name that no longer matches. A name that still resolves to the same identity is handled above; anything else
  // (an unresolvable new name, or a name resolving to a DIFFERENT identity) is flagged here and never remapped or overwritten.
  const driftRefs: Array<{ canon: string; id: string; providerName: string; owner: "maintained" | "provisional" }> = [];
  for (const m of maintained) if (m.disposition === "mapped" && m.parkId === parkId) for (const r of m.provider) driftRefs.push({ canon: entertainmentMappingKey(parkId, m.dwpName), id: r.entityId.toLowerCase(), providerName: r.providerName, owner: "maintained" });
  for (const a of existing) driftRefs.push({ canon: a.canonicalId, id: a.entityId.toLowerCase(), providerName: a.providerName, owner: "provisional" });
  for (const r of driftRefs) {
    const lv = input.live.find((e) => e.entityId.toLowerCase() === r.id);
    if (!lv || normProviderName(lv.name) === normProviderName(r.providerName)) continue;
    if (isRejected(input.rejections, parkId, "themeparks", r.id, r.canon)) continue;
    const k = resolveKey(lv.name, resort);
    const resolvedCanon = k ? `${parkId}:${k}` : null;
    if (resolvedCanon === r.canon) continue; // same identity under an approved/exact name: reported by the name-resolved pass
    const place = placeByCanon.get(r.canon);
    out.findings.push(finding({
      type: resolvedCanon && placeByCanon.has(resolvedCanon) ? "identity_drift" : "new_alias", category: "entertainment", parkId, canonicalId: r.canon, canonicalName: place?.name ?? r.canon,
      provider: "themeparks", entityId: r.id, providerName: lv.name, entityType: lv.entityType,
      evidence: { kind: "provider_name_changed", owner: r.owner, previousProviderName: r.providerName, providerName: lv.name, resolvesTo: resolvedCanon, basis: "stable provider id still published under a different name; matched by UUID, not by name", applied: "nothing: the mapping was NOT changed" },
      limitations: PROVISIONAL_LIMITATIONS,
    }));
  }

  // 3. New catalog candidates: verified-performing SHOW entities with no catalog match, claim or exclusion.
  for (const e of uncatalogued) {
    const id = e.entityId.toLowerCase();
    if (claimed.has(id) || excluded.has(id) || !CANONICAL_UUID_RE.test(e.entityId)) continue;
    if (e.parkId === null || e.parkId.toLowerCase() !== parkUuid) continue;
    if (!input.activeEntityIds?.has(id)) continue; // "newly active": needs a verified performance today
    if (MEET_NAME_RE.test(e.name)) continue; // character meets / greetings stay excluded from the curated catalog
    if (isRejected(input.rejections, parkId, "themeparks", id, null)) continue;
    out.findings.push(finding({
      type: "new_catalog_candidate", category: "entertainment", parkId, canonicalId: null, canonicalName: null, provider: "themeparks",
      entityId: id, providerName: e.name, entityType: e.entityType,
      evidence: { basis: "active SHOW entity with a verified performance today and no canonical catalog match", providerOnlyDisplay: "unchanged (still listed as provider-only in All Entertainment)", catalogEntry: "never created automatically" },
      limitations: ["provider evidence only", "DWP catalogs are curated subsets: this is a candidate for review, not an omission"],
    }));
  }
  return out;
}

// ============================================
// SEASONAL DATA MISSING (entertainment)
// ============================================

export interface SeasonalMissingInput {
  parkId: ParkId;
  instant: Date;
  /** Local date of the observation. */
  today: string;
  live: ReadonlyArray<DiscoveryEntity>;
  mapping: EntertainmentProviderMapping[]; // effective mapping
  places?: ReadonlyArray<PlaceLike>;
  /** Caller guarantees a fresh, healthy, current-day payload with nothing dropped. */
  rank?: (name: string, parkId: ParkId, today: string, instant: Date) => string;
  /** Maintained resolver override (DEV); default `resolveEntertainmentKey`. */
  resolveKey?: (name: string, resort?: ResortId) => string | null;
}

/**
 * A SEASONAL catalog show whose event window is CONFIRMED active today (rank season / party-night) but whose
 * provider data is absent: mapped with every ref missing from the feed, or unmapped with no entity resolving to
 * it. Flag only; visibility, dates and branding are untouched. Never inferred from provider names.
 */
export function discoverSeasonalEntertainmentGaps(input: SeasonalMissingInput): DiscoveryFinding[] {
  const { parkId } = input;
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const places = (input.places ?? ENTERTAINMENT_PLACES).filter((p) => p.parkId === parkId && p.availabilityType === "seasonal");
  const rank = input.rank ?? ((n, p, d, i) => getSeasonalEntertainmentRank(n, { resort, date: d, parkId: p, instant: i }));
  const liveIds = new Set(input.live.map((e) => e.entityId.toLowerCase()));
  const byKey = new Map(input.mapping.map((m) => [entertainmentMappingKey(m.parkId, m.dwpName), m]));
  const out: DiscoveryFinding[] = [];
  for (const p of places) {
    const r = rank(p.name, parkId, input.today, input.instant);
    if (r !== "season" && r !== "party-night") continue; // only a CONFIRMED active window
    const canon = entertainmentMappingKey(parkId, p.name);
    const m = byKey.get(canon);
    let missing: Record<string, unknown> | null = null;
    if (m?.disposition === "mapped") {
      if (m.provider.every((x) => !liveIds.has(x.entityId.toLowerCase()))) missing = { disposition: "mapped", entityIds: m.provider.map((x) => x.entityId), note: "every mapped entity is absent from the healthy feed" };
    } else {
      // Unmapped (e.g. ambiguous/rejected candidates): the data is only "missing" if no live provider entity of this
      // park resolves to the show through the maintained resolver (exact/approved alias, never fuzzy).
      const resolveKey = input.resolveKey ?? resolveEntertainmentKey;
      const present = input.live.some((e) => {
        if (e.entityType !== "SHOW") return false;
        const k = resolveKey(e.name, resort);
        return k !== null && `${parkId}:${k}` === canon;
      });
      if (present) continue;
      missing = { disposition: "unmapped", note: "no provider entity resolves to this show during its confirmed window" };
    }
    if (!missing) continue;
    out.push(finding({
      type: "seasonal_data_missing", category: "entertainment", parkId, canonicalId: canon, canonicalName: p.name, provider: "themeparks",
      entityId: null, providerName: null, entityType: "SHOW",
      evidence: { ...missing, rank: r, localDate: input.today, window: "confirmed active (seasonal event registry)" },
      limitations: ["provider evidence only: the provider may publish this show later in the window", "no dates, branding or visibility were changed"],
      dedupeKey: `seasonal_data_missing|entertainment|${canon}|${input.today.slice(0, 4)}`,
    }));
  }
  return out;
}

// ============================================
// ATTRACTIONS & DINING (ThemeParks catalog children)
// ============================================

export const normProviderName = (s: string): string =>
  s.toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/[™®©]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

export interface CatalogItemRef { itemKey: string; name: string; category: "attraction" | "dining"; /** maintained disposition */ mapped: boolean; refIds: string[]; /** Maintained provider refs with their recorded provider names (name-drift evidence). */ refs?: Array<{ entityId: string; providerName: string }>; /** Maintained `unmapped` reason that records a deliberate ambiguity decision: discovery never overrides it. */ heldReason?: string }

export interface ChildDiscoveryInput {
  parkId: ParkId;
  /** `/children` of the park (caller: reliable, non-stale, nothing dropped). */
  children: ReadonlyArray<{ entityId: string; name: string; entityType: string; parentId: string | null }>;
  items: ReadonlyArray<CatalogItemRef>;
  existing: ReadonlyArray<ProvisionalAssociation>;
  rejections: ReadonlyArray<DiscoveryRejection>;
  /** Every maintained mapped provider id (attractions + dining), lowercase. */
  claimedIds: ReadonlySet<string>;
  /**
   * New-dining-candidate baseline: the park RESTAURANT ids already observed. `undefined` = dining candidates not evaluated;
   * `null` = first observation of this park (seeding run: every RESTAURANT is recorded as seen, nothing is flagged, so the
   * curated-subset catalog never produces a one-time flood); a Set = only RESTAURANT entities NOT in it can be candidates.
   */
  seenDiningIds?: ReadonlySet<string> | null;
}

export interface ChildDiscoveryResult extends EntertainmentDiscoveryResult {
  /** RESTAURANT ids to record as observed (never includes a candidate: capped candidates re-surface next run). */
  seenDiningIds: string[];
}

const TYPE_FOR: Record<"attraction" | "dining", string> = { attraction: "ATTRACTION", dining: "RESTAURANT" };
const LOUNGE_RE = /\blounge\b/i;

/**
 * Exact normalized-name discovery for UNMAPPED attraction/dining catalog items against the park's children (never fuzzy), plus,
 * for MAPPED items (maintained or provisional): name drift by stable UUID and potential replacement UUIDs; plus eligible NEW
 * dining candidates. Never overwrites a mapping. Output is uncapped: callers bound it with `capDiscovery`.
 */
export function discoverCatalogChildAssociations(input: ChildDiscoveryInput): ChildDiscoveryResult {
  const { parkId } = input;
  const parkUuid = THEMEPARKS_PARKS[parkId].entityId.toLowerCase();
  const out: ChildDiscoveryResult = { associations: [], findings: [], seenDiningIds: [] };
  const existingByKey = new Map(input.existing.filter((a) => a.parkId === parkId && a.provider === "themeparks" && a.kind === "mapping").map((a) => [a.canonicalId, a]));
  const claimed = new Set([...input.claimedIds].map((x) => x.toLowerCase()));
  for (const a of existingByKey.values()) claimed.add(a.entityId.toLowerCase());
  const usedNow = new Set<string>();
  const childById = new Map(input.children.map((c) => [c.entityId.toLowerCase(), c]));
  const sortedItems = [...input.items].sort((a, b) => a.itemKey.localeCompare(b.itemKey));
  const mkFor = (it: { itemKey: string; name: string; category: "attraction" | "dining" }, t: DiscoveryFindingType, c: { entityId: string; name: string; entityType: string } | null, evidence: Record<string, unknown>) => out.findings.push(finding({
    type: t, category: it.category, parkId, canonicalId: it.itemKey, canonicalName: it.name, provider: "themeparks",
    entityId: c?.entityId.toLowerCase() ?? null, providerName: c?.name ?? null, entityType: c?.entityType ?? null, evidence, limitations: PROVISIONAL_LIMITATIONS,
  }));
  const eligible = (c: { entityId: string; entityType: string; parentId: string | null }, type: string) => c.entityType === type && CANONICAL_UUID_RE.test(c.entityId) && c.parentId !== null && c.parentId.toLowerCase() === parkUuid;

  for (const it of sortedItems) {
    const type = TYPE_FOR[it.category];
    // ---- MAPPED (maintained or provisional): name drift by UUID + potential replacement UUID. Never overwritten. ----
    const prov = existingByKey.get(it.itemKey);
    const refs: Array<{ entityId: string; providerName: string; owner: "maintained" | "provisional" }> = it.mapped
      ? (it.refs ?? it.refIds.map((id) => ({ entityId: id, providerName: it.name }))).map((r) => ({ entityId: r.entityId.toLowerCase(), providerName: r.providerName, owner: "maintained" as const }))
      : prov ? [{ entityId: prov.entityId.toLowerCase(), providerName: prov.providerName, owner: "provisional" as const }] : [];
    if (refs.length > 0) {
      const present = refs.filter((r) => childById.has(r.entityId));
      if (present.length > 0) {
        for (const r of present) {
          const c = childById.get(r.entityId)!;
          if (normProviderName(c.name) === normProviderName(r.providerName) || isRejected(input.rejections, parkId, "themeparks", r.entityId, it.itemKey)) continue;
          const other = input.items.find((x) => x.itemKey !== it.itemKey && x.category === it.category && normProviderName(x.name) === normProviderName(c.name));
          mkFor(it, other ? "identity_drift" : "new_alias", c, { kind: "provider_name_changed", owner: r.owner, previousProviderName: r.providerName, providerName: c.name, nowMatchesCatalogItem: other?.itemKey ?? null, basis: "stable provider id still published under a different name; matched by UUID", applied: "nothing: the mapping was NOT changed" });
        }
      } else {
        const wanted = new Set([normProviderName(it.name), ...refs.map((r) => normProviderName(r.providerName))]);
        const cands = input.children.filter((c) => eligible(c, type) && wanted.has(normProviderName(c.name)) && !claimed.has(c.entityId.toLowerCase()) && !usedNow.has(c.entityId.toLowerCase()) && !isRejected(input.rejections, parkId, "themeparks", c.entityId, it.itemKey));
        if (cands.length === 1) mkFor(it, "replacement_uuid_candidate", cands[0], { owner: refs[0].owner, previousEntityIds: refs.map((r) => r.entityId), basis: "every mapped entity is absent from the park's children and exactly one unclaimed in-park entity of the right type has the same exact name", applied: "nothing: the mapping was NOT overwritten" });
        else if (cands.length > 1) mkFor(it, "mapping_candidate_ambiguous", cands[0], { reason: "duplicate replacement candidates: more than one unclaimed entity has this exact name", previousEntityIds: refs.map((r) => r.entityId), candidates: cands.map((c) => ({ entityId: c.entityId.toLowerCase(), providerName: c.name })) });
      }
      continue;
    }
    // ---- UNMAPPED: exact-name provisional mapping ----
    const want = normProviderName(it.name);
    const named = input.children.filter((c) => normProviderName(c.name) === want);
    const sameType = named.filter((c) => c.entityType === type);
    const mk = (t: DiscoveryFindingType, c: { entityId: string; name: string; entityType: string } | null, evidence: Record<string, unknown>) => mkFor(it, t, c, evidence);
    if (named.length === 0) continue;
    if (it.heldReason) { mk("mapping_candidate_ambiguous", sameType[0] ?? named[0], { reason: `maintained_hold: ${it.heldReason.slice(0, 160)}`, candidates: named.map((c) => ({ entityId: c.entityId.toLowerCase(), providerName: c.name, entityType: c.entityType })) }); continue; }
    if (sameType.length === 0) { mk("mapping_candidate_ambiguous", named[0], { reason: `wrong_type: provider entityType is ${named[0].entityType}, expected ${type}` }); continue; }
    const live = sameType.filter((c) => !isRejected(input.rejections, parkId, "themeparks", c.entityId, it.itemKey));
    if (live.length === 0) continue; // rejected
    if (live.length > 1) { mk("mapping_candidate_ambiguous", live[0], { reason: "duplicate_candidates: more than one provider entity has this exact name", candidates: live.map((c) => ({ entityId: c.entityId.toLowerCase(), providerName: c.name })) }); continue; }
    const c = live[0];
    const id = c.entityId.toLowerCase();
    if (!CANONICAL_UUID_RE.test(c.entityId)) { mk("mapping_candidate_ambiguous", c, { reason: "malformed_id: not a lowercase canonical UUID" }); continue; }
    if (c.parentId === null || c.parentId.toLowerCase() !== parkUuid) { mk("mapping_candidate_ambiguous", c, { reason: "wrong_park: entity is not parented to this park (in-park items only)" }); continue; }
    if (claimed.has(id) || usedNow.has(id)) { mk("mapping_conflict", c, { reason: "entity is already claimed by another mapping" }); continue; }
    usedNow.add(id);
    out.associations.push({ parkId, category: it.category, provider: "themeparks", kind: "mapping", canonicalId: it.itemKey, canonicalName: it.name, entityId: id, entityType: type, providerName: c.name });
    mk("auto_mapping_applied", c, { basis: "unique exact normalized-name match; park-qualified entity type; unclaimed", category: it.category });
  }

  // ---- NEW DINING CANDIDATES (eligible, previously unseen, uncatalogued in-park RESTAURANT entities) ----
  if (input.seenDiningIds !== undefined) {
    const known = new Set<string>();
    for (const it of input.items) if (it.category === "dining") { known.add(normProviderName(it.name)); for (const r of it.refs ?? []) known.add(normProviderName(r.providerName)); }
    for (const a of existingByKey.values()) if (a.category === "dining") known.add(normProviderName(a.providerName));
    const restaurants = input.children.filter((c) => c.entityType === "RESTAURANT").sort((a, b) => a.name.localeCompare(b.name) || a.entityId.localeCompare(b.entityId));
    for (const c of restaurants) {
      const id = c.entityId.toLowerCase();
      if (!CANONICAL_UUID_RE.test(c.entityId) || c.parentId === null || c.parentId.toLowerCase() !== parkUuid) continue; // not an in-park restaurant: never recorded, never flagged
      const isCandidate = input.seenDiningIds !== null && !input.seenDiningIds.has(id) && !claimed.has(id) && !usedNow.has(id) && !known.has(normProviderName(c.name))
        && !LOUNGE_RE.test(c.name) && !isRejected(input.rejections, parkId, "themeparks", id, null);
      if (!isCandidate) { out.seenDiningIds.push(id); continue; }
      out.findings.push(finding({
        type: "new_catalog_candidate", category: "dining", parkId, canonicalId: null, canonicalName: null, provider: "themeparks", entityId: id, providerName: c.name, entityType: "RESTAURANT",
        evidence: { basis: "in-park RESTAURANT entity first seen after the baseline, with no canonical dining match, claim, exclusion or rejection", catalogEntry: "never created automatically" },
        limitations: ["provider evidence only (restaurant status is sparse; missing hours/reservations prove nothing)", "DWP catalogs are curated subsets: this is a candidate for review, not an omission"],
      }));
    }
  }
  return out;
}

// ============================================
// QUEUE-TIMES (attraction wait/status authority; identity discovery only)
// ============================================

export interface QtRideLike { id: number; name: string; is_open?: boolean; wait_time?: number }

export interface QtBaselineRow { entityId: string; canonicalId: string; providerName: string }

export interface QtDiscoveryInput {
  parkId: ParkId;
  rides: ReadonlyArray<QtRideLike>;
  /** Resolve a Queue-Times ride name to its canonical attraction id via the maintained resolver (aliases included), else null. */
  resolve: (name: string) => { canonicalId: string; canonicalName: string } | null;
  /** Rides registered as attraction variants (maintained): never flagged or aliased. */
  isRegisteredVariant: (rideId: number) => boolean;
  baseline: ReadonlyArray<QtBaselineRow>;
  existing: ReadonlyArray<ProvisionalAssociation>;
  rejections: ReadonlyArray<DiscoveryRejection>;
}

export interface QtDiscoveryResult extends EntertainmentDiscoveryResult {
  /** (ride id → canonical, name) observations to upsert into the baseline: rows that resolve through maintained data. */
  baselineUpserts: QtBaselineRow[];
}

/**
 * Stable-id Queue-Times identity discovery. Rows that resolve through maintained data refresh the id baseline. A row whose id
 * has a baseline for canonical X but whose NEW name resolves nowhere is a provisional alias for X (the stable id is the
 * identity evidence; the name alone is never fuzzy-matched). A new name that resolves to a DIFFERENT canonical attraction is
 * identity drift. Unmatched rows with no baseline are `new_catalog_candidate` only when currently open with a posted wait.
 */
export function discoverQueueTimesIdentities(input: QtDiscoveryInput): QtDiscoveryResult {
  const { parkId } = input;
  const out: QtDiscoveryResult = { associations: [], findings: [], baselineUpserts: [] };
  const base = new Map(input.baseline.map((b) => [b.entityId, b]));
  const prov = new Map(input.existing.filter((a) => a.parkId === parkId && a.provider === "queuetimes" && a.kind === "alias").map((a) => [a.entityId, a]));
  const seenIds = new Map<string, number>();
  for (const r of input.rides) seenIds.set(String(r.id), (seenIds.get(String(r.id)) ?? 0) + 1);
  for (const r of [...input.rides].sort((a, b) => a.id - b.id)) {
    if (!Number.isInteger(r.id) || typeof r.name !== "string" || r.name.trim() === "") continue;
    const id = String(r.id);
    if (input.isRegisteredVariant(r.id)) continue;
    if ((seenIds.get(id) ?? 0) > 1) continue; // a repeated id is ambiguous evidence
    const resolved = input.resolve(r.name);
    const mk = (type: DiscoveryFindingType, canonicalId: string | null, canonicalName: string | null, evidence: Record<string, unknown>) => out.findings.push(finding({
      type, category: "attraction", parkId, canonicalId, canonicalName, provider: "queuetimes", entityId: id, providerName: r.name, entityType: "RIDE", evidence, limitations: ["Queue-Times remains the wait/status authority; this is identity evidence only", ...PROVISIONAL_LIMITATIONS],
    }));
    if (resolved) {
      out.baselineUpserts.push({ entityId: id, canonicalId: resolved.canonicalId, providerName: r.name });
      const b = base.get(id);
      if (b && b.canonicalId !== resolved.canonicalId && !isRejected(input.rejections, parkId, "queuetimes", id, resolved.canonicalId)) {
        mk("identity_drift", resolved.canonicalId, resolved.canonicalName, { kind: "stable_id_now_resolves_elsewhere", previousCanonicalId: b.canonicalId, previousProviderName: b.providerName, providerName: r.name });
      }
      continue;
    }
    const b = base.get(id);
    if (b) {
      if (isRejected(input.rejections, parkId, "queuetimes", id, b.canonicalId)) continue;
      if (prov.has(id)) continue; // already associated (unchanged)
      out.associations.push({ parkId, category: "attraction", provider: "queuetimes", kind: "alias", canonicalId: b.canonicalId, canonicalName: b.canonicalId, entityId: id, entityType: "RIDE", providerName: r.name });
      mk("new_alias", b.canonicalId, null, { previousProviderName: b.providerName, providerName: r.name, basis: "stable Queue-Times ride id previously resolved to this canonical attraction; the new name resolves nowhere", applied: "Queue-Times proxy restores the baseline name for this id (provisional)" });
      continue;
    }
    if (isRejected(input.rejections, parkId, "queuetimes", id, null)) continue;
    if (r.is_open === true && typeof r.wait_time === "number" && r.wait_time > 0) {
      mk("new_catalog_candidate", null, null, { basis: "open Queue-Times ride with a posted wait and no canonical attraction match", catalogEntry: "never created automatically" });
    }
  }
  return out;
}

export interface QtAliasRow { entityId: string; baselineName: string; /** The (unresolved) provider name the alias was applied for. */ providerName: string; /** `attraction:<id>` */ canonicalId: string }
export interface QtAliasOptions {
  /** The MAINTAINED resolver (aliases, overlays included): a name it resolves is never rewritten. */
  resolve?: (name: string) => { canonicalId: string } | null;
  isRegisteredVariant?: (rideId: number) => boolean;
}

/**
 * Queue-Times proxy support: restore the BASELINE name for a ride with a provisional alias so the unchanged client normalizer
 * matches it. Pure; returns a new body (the input is untouched). Unknown shapes pass through. A provisional alias is applied ONLY
 * while it is still valid at request time:
 *  - the ride is not a registered attraction variant (seasonal variants keep their own handling);
 *  - the ride's CURRENT name is still the name the alias was recorded for (a later rename revalidates, never rewrites blindly);
 *  - the MAINTAINED resolver does not already resolve the current name (maintained mappings/aliases always win);
 *  - no other row already resolves to the same canonical attraction through maintained data, and no lower-id alias claims it
 *    (canonical de-duplication: one physical attraction never becomes two rows).
 * Only the `name` is restored; the original provider name is preserved in `dwp_provider_name` and status/wait/timestamps are untouched.
 */
export function applyProvisionalQueueTimesAliases<T>(body: T, aliases: ReadonlyArray<QtAliasRow> | null | undefined, opts: QtAliasOptions = {}): T {
  if (!aliases || aliases.length === 0 || !body || typeof body !== "object") return body;
  const b = body as unknown as { lands?: unknown; rides?: unknown };
  const all: QtRideLike[] = [];
  const collect = (arr: unknown) => { if (Array.isArray(arr)) for (const r of arr) if (r && typeof r === "object" && typeof (r as QtRideLike).id === "number" && typeof (r as QtRideLike).name === "string") all.push(r as QtRideLike); };
  if (Array.isArray(b.lands)) for (const l of b.lands) collect((l as { rides?: unknown })?.rides);
  collect(b.rides);
  const canon = (id: string) => id.replace(/^attraction:/, "");
  const resolve = opts.resolve ?? (() => null);
  const maintainedCanon = new Map<string, Set<number>>();
  for (const r of all) { const x = resolve(r.name); if (x) (maintainedCanon.get(canon(x.canonicalId)) ?? maintainedCanon.set(canon(x.canonicalId), new Set()).get(canon(x.canonicalId))!).add(r.id); }
  const byId = new Map(aliases.map((a) => [a.entityId, a]));
  // Keyed by the ROW itself (not its id): a same-id row elsewhere in the payload (lands vs top-level) with another name is never rewritten.
  const applied = new Map<QtRideLike, QtAliasRow>();
  const takenCanon = new Map<string, number>(); // canonical → the ride id that owns it (every eligible row of THAT id may be rewritten)
  for (const r of [...all].sort((x, y) => x.id - y.id)) {
    const a = byId.get(String(r.id));
    if (!a || opts.isRegisteredVariant?.(r.id)) continue;
    if (normProviderName(r.name) !== normProviderName(a.providerName)) continue;
    if (resolve(r.name)) continue;
    const c = canon(a.canonicalId);
    if ((maintainedCanon.get(c)?.size ?? 0) > 0 || (takenCanon.has(c) && takenCanon.get(c) !== r.id)) continue;
    takenCanon.set(c, r.id);
    applied.set(r, a);
  }
  if (applied.size === 0) return body;
  const fix = (rides: unknown): unknown => (Array.isArray(rides) ? rides.map((r) => {
    const a = r && typeof r === "object" ? applied.get(r as QtRideLike) : undefined;
    return a ? { ...(r as object), name: a.baselineName, dwp_provider_name: (r as QtRideLike).name, dwp_provisional_alias: true } : r;
  }) : rides);
  const next: Record<string, unknown> = { ...(body as object) };
  if (Array.isArray(b.lands)) next.lands = b.lands.map((l) => (l && typeof l === "object" ? { ...(l as object), rides: fix((l as { rides?: unknown }).rides) } : l));
  if (Array.isArray(b.rides)) next.rides = fix(b.rides);
  return next as T;
}

/**
 * Reconcile existing provisional Queue-Times aliases against the CURRENT payload (pure). A maintained resolver now resolving the
 * recorded name supersedes the alias (same canonical: no conflict; a different canonical also opens a conflict); a ride whose name
 * changed again to another unresolved name is `renamed` (the alias is re-pointed at the new name and re-opened for review: it never silently keeps applying); a registered variant
 * retires it. Aliases whose ride is absent from the payload are left alone (seasonal rows come and go).
 */
export type QtAliasAction =
  | { kind: "supersede"; association: ProvisionalAssociation; reason: "maintained_alias_resolves_name" | "registered_variant" }
  | { kind: "renamed"; association: ProvisionalAssociation; newProviderName: string }
  | { kind: "conflict"; association: ProvisionalAssociation; evidence: Record<string, unknown> };

export function planQueueTimesAliasReconciliation(input: {
  parkId: ParkId; aliases: ReadonlyArray<ProvisionalAssociation>; rides: ReadonlyArray<QtRideLike>;
  resolve: (name: string) => { canonicalId: string } | null; isRegisteredVariant: (rideId: number) => boolean;
}): QtAliasAction[] {
  const out: QtAliasAction[] = [];
  const rideById = new Map(input.rides.map((r) => [String(r.id), r]));
  for (const a of input.aliases) {
    if (a.parkId !== input.parkId || a.provider !== "queuetimes" || a.kind !== "alias") continue;
    const r = rideById.get(a.entityId);
    if (!r) continue;
    if (input.isRegisteredVariant(r.id)) { out.push({ kind: "supersede", association: a, reason: "registered_variant" }); continue; }
    const x = input.resolve(r.name);
    if (x) {
      out.push({ kind: "supersede", association: a, reason: "maintained_alias_resolves_name" });
      if (`attraction:${x.canonicalId.replace(/^attraction:/, "")}` !== a.canonicalId) out.push({ kind: "conflict", association: a, evidence: { reason: "the maintained resolver now resolves this ride name to a DIFFERENT attraction than the provisional alias", providerName: r.name, maintainedCanonicalId: x.canonicalId, provisionalCanonicalId: a.canonicalId } });
    } else if (normProviderName(r.name) !== normProviderName(a.providerName)) out.push({ kind: "renamed", association: a, newProviderName: r.name });
  }
  return out;
}

/** Queue-Times seasonal gap: an attraction overlay run CONFIRMED active today but no live row resolves to the attraction. */
export function discoverAttractionSeasonalGaps(args: {
  parkId: ParkId; today: string;
  /** Overlays whose window is confirmed inside [start, end] today (caller filters with the overlay module's own window rule). */
  activeOverlays: ReadonlyArray<{ id: string; canonicalId: string; overlayName: string }>;
  /** Canonical attraction ids that have at least one live Queue-Times row. */
  liveCanonicalIds: ReadonlySet<string>;
}): DiscoveryFinding[] {
  const out: DiscoveryFinding[] = [];
  for (const o of args.activeOverlays) {
    if (args.liveCanonicalIds.has(o.canonicalId)) continue;
    out.push(finding({
      type: "seasonal_data_missing", category: "attraction", parkId: args.parkId, canonicalId: `attraction:${o.canonicalId}`, canonicalName: o.overlayName,
      provider: "queuetimes", entityId: null, providerName: null, entityType: "RIDE",
      evidence: { overlayId: o.id, localDate: args.today, note: "a confirmed seasonal overlay window is active but no Queue-Times row resolves to the attraction" },
      limitations: ["no overlay eligibility, name, dates or closure is inferred from provider data", "Queue-Times may be temporarily incomplete"],
      dedupeKey: `seasonal_data_missing|attraction|${o.id}|${args.today.slice(0, 4)}`,
    }));
  }
  return out;
}

// ============================================
// RECONCILIATION (pure planners; the store applies them)
// ============================================

export interface ReconcileInput {
  parkId: ParkId;
  associations: ReadonlyArray<ProvisionalAssociation & { reviewStatus?: DiscoveryReviewStatus }>;
  /** Maintained entertainment mapping (current code). */
  maintainedEntertainment?: EntertainmentProviderMapping[];
  /** Maintained catalog (attraction/dining) mapping: canonicalId → provider ids. */
  maintainedCatalogRefs: ReadonlyMap<string, string[]>;
  /** Maintained-claimed provider ids (all categories), lowercase. */
  maintainedClaimedIds: ReadonlySet<string>;
}

export type ReconcileAction =
  | { kind: "supersede"; association: ProvisionalAssociation; reason: "maintained_mapping_same_entity" | "maintained_mapping_other_entity" | "entity_claimed_by_maintained" }
  | { kind: "conflict"; association: ProvisionalAssociation; evidence: Record<string, unknown> };

/** Maintained data supersedes provisional associations without duplication; collisions are flagged, never merged. */
export function planReconciliation(input: ReconcileInput): ReconcileAction[] {
  const out: ReconcileAction[] = [];
  const maintained = input.maintainedEntertainment ?? THEMEPARKS_ENTERTAINMENT_MAPPING;
  const entByKey = new Map(maintained.map((m) => [entertainmentMappingKey(m.parkId, m.dwpName), m]));
  for (const a of input.associations) {
    if (a.kind !== "mapping" || a.provider !== "themeparks") continue;
    let refs: string[] | null = null;
    if (a.category === "entertainment") {
      const m = entByKey.get(a.canonicalId);
      refs = m?.disposition === "mapped" ? m.provider.map((r) => r.entityId.toLowerCase()) : null;
    } else {
      const r = input.maintainedCatalogRefs.get(a.canonicalId);
      refs = r && r.length > 0 ? r.map((x) => x.toLowerCase()) : null;
    }
    const id = a.entityId.toLowerCase();
    if (refs) {
      if (refs.includes(id)) out.push({ kind: "supersede", association: a, reason: "maintained_mapping_same_entity" });
      else {
        out.push({ kind: "supersede", association: a, reason: "maintained_mapping_other_entity" });
        out.push({ kind: "conflict", association: a, evidence: { reason: "a maintained mapping now exists for this identity with a different entity", maintainedEntityIds: refs, provisionalEntityId: id } });
      }
    } else if (input.maintainedClaimedIds.has(id)) {
      out.push({ kind: "supersede", association: a, reason: "entity_claimed_by_maintained" });
      out.push({ kind: "conflict", association: a, evidence: { reason: "the provisionally mapped entity is now claimed by a maintained mapping of another identity", provisionalEntityId: id } });
    }
  }
  return out;
}
