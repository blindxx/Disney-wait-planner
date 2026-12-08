/**
 * provisionalMapping.ts — Phase 14.8D effective entertainment mapping (maintained + provisional). PURE and import-light
 * (only the maintained mapping module) so the showtimes/All Entertainment builders can use it without import cycles.
 * See providerDiscovery.ts for how provisional associations are produced.
 */

import { LEGACY_ENTERTAINMENT_PROVIDER_MAPPING, THEMEPARKS_ENTERTAINMENT_MAPPING, entertainmentMappingKey, legacyProviderEntityIds, type EntertainmentProviderMapping } from "./themeParksEntertainmentMapping";
import type { ProvisionalAssociation } from "./providerDiscovery";

export const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Effective active entertainment mapping = maintained mapping, with provisional associations filling in ONLY
 * identities whose maintained disposition is not `mapped` and whose entity no maintained/legacy mapping claims.
 * A maintained `mapped` entry always wins, so a later maintained mapping silently supersedes a provisional one
 * (no duplicate entry, no duplicate card). Pure; the shipped maintained array is never mutated.
 */
export function effectiveEntertainmentMapping(
  provisional: ReadonlyArray<ProvisionalAssociation> | null | undefined,
  maintained: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  legacy: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
): EntertainmentProviderMapping[] {
  const usable = (provisional ?? []).filter((a) => a && a.category === "entertainment" && a.provider === "themeparks" && a.kind === "mapping" && typeof a.entityId === "string" && CANONICAL_UUID_RE.test(a.entityId));
  if (usable.length === 0) return maintained;
  const owned = new Set<string>();
  for (const m of maintained) if (m.disposition === "mapped") for (const r of m.provider) owned.add(r.entityId.toLowerCase());
  for (const id of legacyProviderEntityIds(legacy)) owned.add(id.toLowerCase());
  const byKey = new Map(maintained.map((m) => [entertainmentMappingKey(m.parkId, m.dwpName), m]));
  const idCount = new Map<string, number>();
  for (const a of usable) idCount.set(a.entityId, (idCount.get(a.entityId) ?? 0) + 1);
  const replace = new Map<string, EntertainmentProviderMapping>();
  const claimedNow = new Set<string>();
  for (const a of usable) {
    const key = a.canonicalId;
    const cur = byKey.get(key);
    if (cur?.disposition === "mapped") continue; // maintained wins
    if (owned.has(a.entityId) || (idCount.get(a.entityId) ?? 0) > 1 || claimedNow.has(a.entityId) || replace.has(key)) continue;
    if (!cur || cur.parkId !== a.parkId) continue; // only identities that exist in the maintained disposition list
    claimedNow.add(a.entityId);
    replace.set(key, { dwpName: cur.dwpName, parkId: cur.parkId, disposition: "mapped", provider: [{ entityId: a.entityId, entityType: "SHOW", providerName: a.providerName }] });
  }
  return replace.size === 0 ? maintained : maintained.map((m) => replace.get(entertainmentMappingKey(m.parkId, m.dwpName)) ?? m);
}

/** Provisional entity ids that the effective mapping actually honours (for the provider-only duplicate guard). */
export function effectiveProvisionalEntityIds(provisional: ReadonlyArray<ProvisionalAssociation> | null | undefined, legacy?: EntertainmentProviderMapping[]): Set<string> {
  const eff = effectiveEntertainmentMapping(provisional, undefined, legacy);
  const maintainedIds = new Set<string>();
  for (const m of THEMEPARKS_ENTERTAINMENT_MAPPING) if (m.disposition === "mapped") for (const r of m.provider) maintainedIds.add(r.entityId.toLowerCase());
  const out = new Set<string>();
  for (const m of eff) if (m.disposition === "mapped") for (const r of m.provider) if (!maintainedIds.has(r.entityId.toLowerCase())) out.add(r.entityId.toLowerCase());
  return out;
}

