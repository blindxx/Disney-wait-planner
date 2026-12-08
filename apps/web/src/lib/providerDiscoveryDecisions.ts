/**
 * providerDiscoveryDecisions.ts — Phase 14.8D repository-maintained review decisions for provider discovery.
 *
 * `apps/web/src/data/providerDiscoveryDecisions.json` is a Git-tracked MAINTENANCE file: a reviewer confirms or rejects an
 * automatic association / finding through a normal reviewed PR, with no manual production-database edit. It is not a catalog
 * and not a mapping: it only records a human decision about one provider entity (optionally for one canonical identity).
 *
 *  - `rejected`  → the match never recurs: discovery suppresses it (merged with the durable DB rejections), a provisional
 *                  association for it stops being honoured at runtime immediately (before the next monitor run), and the
 *                  next monitor run retires the association and resolves its open findings (idempotent).
 *  - `confirmed` → the association stays provisional and keeps working until a maintained mapping lands in a reviewed PR;
 *                  its findings are resolved and do not reopen.
 * Decisions never edit a catalog, maintained mapping, alias, registry or planned closure. `canonicalId: null` decides the
 * entity for every identity. Pure (no I/O).
 */

import type { ParkId } from "@disney-wait-planner/shared";
import decisionsJson from "../data/providerDiscoveryDecisions.json";
import type { DiscoveryCategory, DiscoveryProvider, DiscoveryRejection } from "./providerDiscovery";
import { THEMEPARKS_PARKS } from "./themeParksProviders";

export type DiscoveryDecisionKind = "confirmed" | "rejected";

export interface DiscoveryDecision {
  decision: DiscoveryDecisionKind;
  parkId: ParkId;
  provider: DiscoveryProvider;
  category: DiscoveryCategory;
  /** ThemeParks: lowercase canonical UUID. Queue-Times: the numeric ride id as a string. */
  entityId: string;
  /** Park-qualified canonical identity the decision is about; null = the entity for every identity. */
  canonicalId: string | null;
  decidedOn: string;
  reason: string;
  /** Sourced evidence: a public URL or a repository ref (e.g. a PR). */
  source: { url?: string; ref?: string };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROVIDERS: DiscoveryProvider[] = ["themeparks", "queuetimes"];
const CATEGORIES: DiscoveryCategory[] = ["entertainment", "attraction", "dining"];

export const decisionKey = (d: Pick<DiscoveryDecision, "parkId" | "provider" | "category" | "entityId" | "canonicalId">): string =>
  [d.parkId, d.provider, d.category, d.entityId.toLowerCase(), d.canonicalId ?? ""].join("|");

export function validateDiscoveryDecisions(decisions: ReadonlyArray<DiscoveryDecision>, parks: ReadonlyArray<string> = Object.keys(THEMEPARKS_PARKS)): string[] {
  const errors: string[] = [];
  const seen = new Map<string, DiscoveryDecisionKind>();
  const byEntity = new Map<string, Set<DiscoveryDecisionKind>>();
  decisions.forEach((d, i) => {
    const at = `decision[${i}]`;
    if (d.decision !== "confirmed" && d.decision !== "rejected") errors.push(`${at}: decision must be confirmed|rejected`);
    if (!parks.includes(d.parkId)) errors.push(`${at}: unknown park ${String(d.parkId)}`);
    if (!PROVIDERS.includes(d.provider)) errors.push(`${at}: unknown provider`);
    if (!CATEGORIES.includes(d.category)) errors.push(`${at}: unknown category`);
    if (d.provider === "themeparks" && !UUID_RE.test(String(d.entityId))) errors.push(`${at}: ThemeParks entityId must be a lowercase canonical UUID`);
    if (d.provider === "queuetimes" && !/^\d+$/.test(String(d.entityId))) errors.push(`${at}: Queue-Times entityId must be a numeric ride id`);
    if (d.provider === "queuetimes" && d.category !== "attraction") errors.push(`${at}: Queue-Times decisions are attraction decisions`);
    if (d.canonicalId !== null && (typeof d.canonicalId !== "string" || !d.canonicalId.startsWith(d.category === "entertainment" ? `${d.parkId}:` : `${d.category}:`))) errors.push(`${at}: canonicalId must be null or a ${d.category} identity key`);
    if (!DATE_RE.test(String(d.decidedOn))) errors.push(`${at}: decidedOn must be YYYY-MM-DD`);
    if (typeof d.reason !== "string" || d.reason.trim().length < 10) errors.push(`${at}: a reason is required`);
    if (!d.source || (!d.source.url && !d.source.ref)) errors.push(`${at}: sourced evidence (source.url or source.ref) is required`);
    if (d.source?.url && !/^https:\/\//.test(d.source.url)) errors.push(`${at}: source.url must be https`);
    const k = decisionKey(d);
    if (seen.has(k)) errors.push(`${at}: duplicate decision for ${k}`);
    seen.set(k, d.decision);
    const ek = [d.parkId, d.provider, d.entityId.toLowerCase()].join("|");
    (byEntity.get(ek) ?? byEntity.set(ek, new Set()).get(ek)!).add(d.decision);
  });
  // A confirmed and a rejected decision for the same entity must not coexist unless both name distinct identities.
  for (const d of decisions) {
    if (d.canonicalId !== null) continue;
    const set = byEntity.get([d.parkId, d.provider, d.entityId.toLowerCase()].join("|"));
    if (set && set.size > 1) errors.push(`entity ${d.entityId}: contradictory identity-wide decisions`);
  }
  return errors;
}

const raw = (decisionsJson as { decisions: DiscoveryDecision[] }).decisions;
export const DISCOVERY_DECISIONS: ReadonlyArray<DiscoveryDecision> = raw.map((d) => ({ ...d, entityId: String(d.entityId).toLowerCase(), canonicalId: d.canonicalId ?? null }));

export const decisionsForPark = (parkId: ParkId, decisions: ReadonlyArray<DiscoveryDecision> = DISCOVERY_DECISIONS): DiscoveryDecision[] => decisions.filter((d) => d.parkId === parkId);

/** Repository rejections as the same shape the DB rejections use (merged by `mergeRejections`). */
export const repositoryRejections = (decisions: ReadonlyArray<DiscoveryDecision> = DISCOVERY_DECISIONS, parkId?: ParkId): DiscoveryRejection[] =>
  decisions.filter((d) => d.decision === "rejected" && (!parkId || d.parkId === parkId)).map((d) => ({ parkId: d.parkId, provider: d.provider, entityId: d.entityId, canonicalId: d.canonicalId }));

export function mergeRejections(db: ReadonlyArray<DiscoveryRejection>, repo: ReadonlyArray<DiscoveryRejection> = repositoryRejections()): DiscoveryRejection[] {
  const seen = new Set<string>();
  const out: DiscoveryRejection[] = [];
  for (const r of [...db, ...repo]) {
    const k = `${r.parkId}|${r.provider}|${r.entityId.toLowerCase()}|${r.canonicalId ?? ""}`;
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  return out;
}

/** Does a decision cover this entity (+ identity)? A decision with `canonicalId: null` covers every identity. */
export const decisionCovers = (d: DiscoveryDecision, x: { parkId: ParkId; provider: DiscoveryProvider; entityId: string | null; canonicalId: string | null }): boolean =>
  d.parkId === x.parkId && d.provider === x.provider && x.entityId !== null && d.entityId === x.entityId.toLowerCase() && (d.canonicalId === null || d.canonicalId === x.canonicalId);

export const isDecided = (x: { parkId: ParkId; provider: DiscoveryProvider; entityId: string | null; canonicalId: string | null }, decisions: ReadonlyArray<DiscoveryDecision> = DISCOVERY_DECISIONS): DiscoveryDecision | undefined =>
  decisions.find((d) => decisionCovers(d, x));

export function runDevDiscoveryDecisionCases(): string[] {
  const failures: string[] = [];
  const check = (l: string, ok: boolean) => { if (!ok) failures.push(l); };
  const base: DiscoveryDecision = { decision: "rejected", parkId: "epcot", provider: "themeparks", category: "entertainment", entityId: "11111111-2222-4333-8444-555555555555", canonicalId: "epcot:x", decidedOn: "2026-12-09", reason: "wrong show: different production", source: { ref: "blindxx/Disney-wait-planner#999" } };
  check("shipped decisions file validates", validateDiscoveryDecisions(DISCOVERY_DECISIONS).length === 0);
  check("a well-formed decision validates", validateDiscoveryDecisions([{ ...base, canonicalId: null }]).length === 0);
  check("missing source/reason/bad id/bad date/unknown park are rejected", validateDiscoveryDecisions([{ ...base, source: {} }, { ...base, entityId: "x", reason: "" }, { ...base, decidedOn: "12/9" }, { ...base, parkId: "nope" as ParkId }]).length >= 5);
  check("duplicates are rejected", validateDiscoveryDecisions([base, base]).some((e) => e.includes("duplicate")));
  check("contradictory identity-wide decisions are rejected", validateDiscoveryDecisions([{ ...base, canonicalId: null }, { ...base, canonicalId: null, decision: "confirmed", category: "entertainment" }]).length > 0);
  check("a Queue-Times decision needs a numeric id and the attraction category", validateDiscoveryDecisions([{ ...base, provider: "queuetimes", category: "attraction", entityId: "123", canonicalId: null }]).length === 0 && validateDiscoveryDecisions([{ ...base, provider: "queuetimes", entityId: "abc" }]).length > 0);
  check("canonical id must match the category", validateDiscoveryDecisions([{ ...base, canonicalId: "dining:epcot:x" }]).length > 0);
  check("decisionCovers: null identity covers all, specific identity only itself", decisionCovers({ ...base, canonicalId: null }, { parkId: "epcot", provider: "themeparks", entityId: base.entityId.toUpperCase(), canonicalId: "z" }) && !decisionCovers(base, { parkId: "epcot", provider: "themeparks", entityId: base.entityId, canonicalId: "other" }));
  check("mergeRejections de-duplicates DB + repository rejections", mergeRejections([{ parkId: "epcot", provider: "themeparks", entityId: base.entityId, canonicalId: null }], [{ parkId: "epcot", provider: "themeparks", entityId: base.entityId, canonicalId: null }]).length === 1);
  check("only rejected decisions become rejections", repositoryRejections([base, { ...base, decision: "confirmed", entityId: "11111111-2222-4333-8444-555555555556" }]).length === 1);
  return failures;
}
