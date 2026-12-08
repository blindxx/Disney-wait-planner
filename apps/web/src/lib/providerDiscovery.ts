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

/** Per run, per park, per category: findings beyond this are dropped deterministically (they re-surface next run, de-duplicated). */
export const DISCOVERY_MAX_FINDINGS_PER_PARK_RUN = 40;
/** Names that denote character meets / roaming entertainment: excluded from new-candidate flags (catalog taxonomy). */
const MEET_NAME_RE = /\b(meet|greeting|greetings|character)\b/i;

export const slug = (s: string): string => s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const finding = (f: Omit<DiscoveryFinding, "dedupeKey"> & { dedupeKey?: string }): DiscoveryFinding => ({
  ...f,
  dedupeKey: f.dedupeKey ?? [f.type, f.category, f.provider, f.canonicalId ?? "-", f.entityId ?? "-"].join("|"),
});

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
      for (const c of fresh) {
        if (c.reason || isRejected(input.rejections, parkId, "themeparks", c.id, canon)) continue;
        if (liveIds.has(prov.entityId.toLowerCase())) mk("mapping_conflict", c, { reason: "second entity matches an identity that already has a provisional mapping", provisionalEntityId: prov.entityId });
        else mk("replacement_uuid_candidate", c, { provisionalEntityId: prov.entityId, note: "the provisionally mapped entity is absent from the healthy feed; the provisional association was NOT overwritten" });
      }
      continue;
    }
    if (m?.disposition === "mapped") {
      // Maintained identity: names that resolve here but are NOT its refs are flagged, never mapped or overwritten.
      const refIds = m.provider.map((r) => r.entityId.toLowerCase());
      const refsGone = refIds.every((id) => !liveIds.has(id));
      for (const c of fresh) {
        if (input.rejections && isRejected(input.rejections, parkId, "themeparks", c.id, canon)) continue;
        if (c.reason) { mk("mapping_candidate_ambiguous", c, { reason: c.reason, maintainedEntityIds: refIds }); continue; }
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
  out.findings = out.findings.slice(0, DISCOVERY_MAX_FINDINGS_PER_PARK_RUN);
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

export interface CatalogItemRef { itemKey: string; name: string; category: "attraction" | "dining"; /** maintained disposition */ mapped: boolean; refIds: string[]; /** Maintained `unmapped` reason that records a deliberate ambiguity decision: discovery never overrides it. */ heldReason?: string }

export interface ChildDiscoveryInput {
  parkId: ParkId;
  /** `/children` of the park (caller: reliable, non-stale, nothing dropped). */
  children: ReadonlyArray<{ entityId: string; name: string; entityType: string; parentId: string | null }>;
  items: ReadonlyArray<CatalogItemRef>;
  existing: ReadonlyArray<ProvisionalAssociation>;
  rejections: ReadonlyArray<DiscoveryRejection>;
  /** Every maintained mapped provider id (attractions + dining), lowercase. */
  claimedIds: ReadonlySet<string>;
}

const TYPE_FOR: Record<"attraction" | "dining", string> = { attraction: "ATTRACTION", dining: "RESTAURANT" };

/** Exact normalized-name discovery for UNMAPPED attraction/dining catalog items against the park's children. Never fuzzy. */
export function discoverCatalogChildAssociations(input: ChildDiscoveryInput): EntertainmentDiscoveryResult {
  const { parkId } = input;
  const parkUuid = THEMEPARKS_PARKS[parkId].entityId.toLowerCase();
  const out: EntertainmentDiscoveryResult = { associations: [], findings: [] };
  const existingByKey = new Map(input.existing.filter((a) => a.parkId === parkId && a.provider === "themeparks" && a.kind === "mapping").map((a) => [a.canonicalId, a]));
  const claimed = new Set([...input.claimedIds].map((x) => x.toLowerCase()));
  for (const a of existingByKey.values()) claimed.add(a.entityId.toLowerCase());
  const usedNow = new Set<string>();
  for (const it of [...input.items].sort((a, b) => a.itemKey.localeCompare(b.itemKey))) {
    if (it.mapped || existingByKey.has(it.itemKey)) continue;
    const want = normProviderName(it.name);
    const type = TYPE_FOR[it.category];
    const named = input.children.filter((c) => normProviderName(c.name) === want);
    const sameType = named.filter((c) => c.entityType === type);
    const mk = (t: DiscoveryFindingType, c: { entityId: string; name: string; entityType: string } | null, evidence: Record<string, unknown>) => out.findings.push(finding({
      type: t, category: it.category, parkId, canonicalId: it.itemKey, canonicalName: it.name, provider: "themeparks",
      entityId: c?.entityId.toLowerCase() ?? null, providerName: c?.name ?? null, entityType: c?.entityType ?? null, evidence, limitations: PROVISIONAL_LIMITATIONS,
    }));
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
  out.findings = out.findings.slice(0, DISCOVERY_MAX_FINDINGS_PER_PARK_RUN);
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
  out.findings = out.findings.slice(0, DISCOVERY_MAX_FINDINGS_PER_PARK_RUN);
  return out;
}

/**
 * Queue-Times proxy support: restore the BASELINE name for rides with a provisional alias so the unchanged client
 * normalizer matches them. Pure; returns a new body (the input is untouched). Unknown shapes pass through.
 */
export function applyProvisionalQueueTimesAliases<T>(body: T, aliases: ReadonlyArray<{ entityId: string; baselineName: string }> | null | undefined): T {
  if (!aliases || aliases.length === 0 || !body || typeof body !== "object") return body;
  const byId = new Map(aliases.map((a) => [a.entityId, a.baselineName]));
  const fix = (rides: unknown): unknown => (Array.isArray(rides) ? rides.map((r) => {
    if (r && typeof r === "object" && typeof (r as QtRideLike).id === "number" && byId.has(String((r as QtRideLike).id))) return { ...(r as object), name: byId.get(String((r as QtRideLike).id)) };
    return r;
  }) : rides);
  const b = body as unknown as { lands?: unknown; rides?: unknown };
  const next: Record<string, unknown> = { ...(body as object) };
  if (Array.isArray(b.lands)) next.lands = b.lands.map((l) => (l && typeof l === "object" ? { ...(l as object), rides: fix((l as { rides?: unknown }).rides) } : l));
  if (Array.isArray(b.rides)) next.rides = fix(b.rides);
  return next as T;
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
