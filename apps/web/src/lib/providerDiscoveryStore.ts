/**
 * providerDiscoveryStore.ts — Phase 14.8D Postgres persistence for provider discovery (schema: db-schema.sql, verified
 * by scripts/migrate-db.mjs). Server-only; pure decisions live in providerDiscovery.ts / providerOnlyLifecycle.ts.
 *
 * WRITE side (scheduled monitors only), always inside the monitor's per-park advisory-locked transaction:
 *  - associations: insert-or-ignore (one provisional mapping per entity and per canonical identity, enforced by partial
 *    unique indexes); supersession/rejection only change `status`; rows are never deleted;
 *  - findings: at most one OPEN row per (park, dedupe_key); a repeat refreshes `last_confirmed_date` (never backwards) and
 *    only rewrites evidence when it changed; `audit_status` is never touched here (the audit/operator owns it);
 *  - provider-only state: newer-evaluation-wins upsert, like the 14.5C state table.
 * READ side for requests: best-effort, bounded, cached, FAIL OPEN (`undefined` = unknown → nothing provisional applied,
 * nothing provider-only hidden). Never reads or writes catalogs, planner data or the 14.5C/14.8A tables except the shared
 * evidence table (`provider:` keys) through entertainmentLifecycleStore.upsertObservations.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import { getParkHoursPool } from "./db";
import {
  DISCOVERY_FINDING_GROUP,
  isRejected,
  type QtAliasRow,
  type DiscoveryCategory,
  type DiscoveryFinding,
  type DiscoveryFindingType,
  type DiscoveryProvider,
  type DiscoveryRejection,
  type DiscoveryReviewStatus,
  type ProvisionalAssociation,
  type QtBaselineRow,
} from "./providerDiscovery";
import { DISCOVERY_DECISIONS, repositoryRejections, type DiscoveryDecision } from "./providerDiscoveryDecisions";
import type { ProviderOnlyState } from "./providerOnlyLifecycle";
import { createPoolExecutor, type PersistExecutor, type Queryable } from "./parkHoursStore";

// ============================================
// ASSOCIATIONS
// ============================================

export type StoredAssociation = ProvisionalAssociation & { reviewStatus: DiscoveryReviewStatus; status: "provisional" | "superseded" | "rejected" };

const mapAssociation = (r: Record<string, unknown>): StoredAssociation => ({
  parkId: String(r.park_id) as ParkId, category: String(r.category) as DiscoveryCategory, provider: String(r.provider) as DiscoveryProvider,
  kind: String(r.kind) === "alias" ? "alias" : "mapping", canonicalId: String(r.canonical_id), canonicalName: String(r.canonical_name),
  entityId: String(r.entity_id), entityType: String(r.entity_type), providerName: String(r.provider_name),
  reviewStatus: (["confirmed", "rejected"].includes(String(r.review_status)) ? String(r.review_status) : "unreviewed") as DiscoveryReviewStatus,
  status: (["superseded", "rejected"].includes(String(r.status)) ? String(r.status) : "provisional") as StoredAssociation["status"],
});

export async function readAssociations(q: Queryable, parkId?: ParkId, onlyProvisional = true): Promise<StoredAssociation[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (parkId) { params.push(parkId); where.push(`park_id = $${params.length}`); }
  if (onlyProvisional) where.push("status = 'provisional'");
  const res = await q.query(
    `SELECT park_id, provider, entity_id, canonical_id, category, kind, canonical_name, entity_type, provider_name, status, review_status
     FROM provider_discovery_associations ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY park_id, canonical_id, entity_id`,
    params,
  );
  return res.rows.map(mapAssociation);
}

/** Idempotent. Returns true when a NEW provisional row was created (a repeat or a unique-index collision is a no-op). */
export async function insertAssociation(q: Queryable, a: ProvisionalAssociation, today: string): Promise<boolean> {
  const res = await q.query(
    `INSERT INTO provider_discovery_associations
       (park_id, provider, entity_id, canonical_id, category, kind, canonical_name, entity_type, provider_name, status, first_applied_date)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, 'provisional', $10::date
     WHERE NOT EXISTS (SELECT 1 FROM provider_discovery_associations WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id = $4)
       AND NOT EXISTS (SELECT 1 FROM provider_discovery_rejections WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id IN ('', $4))
     ON CONFLICT DO NOTHING RETURNING 1`,
    [a.parkId, a.provider, a.entityId.toLowerCase(), a.canonicalId, a.category, a.kind, a.canonicalName, a.entityType, a.providerName, today],
  );
  if ((res.rowCount ?? res.rows.length) > 0) return true;
  // A superseded ALIAS (the maintained resolver later stopped covering the name) may be re-applied for a new rename: reactivate the
  // same row for review. Rejected rows and rejections never reactivate; mappings are never reactivated (maintained mapping wins).
  if (a.kind !== "alias") return false;
  const re = await q.query(
    `UPDATE provider_discovery_associations SET status = 'provisional', provider_name = $5, review_status = 'unreviewed', superseded_reason = NULL, first_applied_date = $6::date, updated_at = NOW()
     WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id = $4 AND kind = 'alias' AND status = 'superseded'
       AND NOT EXISTS (SELECT 1 FROM provider_discovery_rejections WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id IN ('', $4)) RETURNING 1`,
    [a.parkId, a.provider, a.entityId.toLowerCase(), a.canonicalId, a.providerName, today],
  );
  return (re.rowCount ?? re.rows.length) > 0;
}

export async function retireAssociation(q: Queryable, a: Pick<ProvisionalAssociation, "parkId" | "provider" | "entityId" | "canonicalId">, status: "superseded" | "rejected", reason: string): Promise<void> {
  await q.query(
    `UPDATE provider_discovery_associations SET status = $5, superseded_reason = $6, updated_at = NOW()
     WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id = $4 AND status = 'provisional'`,
    [a.parkId, a.provider, a.entityId.toLowerCase(), a.canonicalId, status, reason],
  );
}

/** Re-point an alias at the ride's new (still unresolved) provider name and send it back to review. */
export async function renameAssociation(q: Queryable, a: Pick<ProvisionalAssociation, "parkId" | "provider" | "entityId" | "canonicalId">, newProviderName: string): Promise<void> {
  await q.query(
    `UPDATE provider_discovery_associations SET provider_name = $5, review_status = 'unreviewed', updated_at = NOW()
     WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id = $4 AND status = 'provisional' AND provider_name <> $5`,
    [a.parkId, a.provider, a.entityId.toLowerCase(), a.canonicalId, newProviderName],
  );
}

export async function setAssociationReview(q: Queryable, a: Pick<ProvisionalAssociation, "parkId" | "provider" | "entityId" | "canonicalId">, review: DiscoveryReviewStatus): Promise<void> {
  await q.query(
    `UPDATE provider_discovery_associations SET review_status = $5, updated_at = NOW()
     WHERE park_id = $1 AND provider = $2 AND entity_id = $3 AND canonical_id = $4 AND review_status <> $5`,
    [a.parkId, a.provider, a.entityId.toLowerCase(), a.canonicalId, review],
  );
}

// ============================================
// REJECTIONS
// ============================================

export async function readRejections(q: Queryable, parkId?: ParkId): Promise<DiscoveryRejection[]> {
  const res = await q.query(
    `SELECT park_id, provider, entity_id, canonical_id FROM provider_discovery_rejections ${parkId ? "WHERE park_id = $1" : ""}`,
    parkId ? [parkId] : [],
  );
  return res.rows.map((r) => ({ parkId: String(r.park_id) as ParkId, provider: String(r.provider) as DiscoveryProvider, entityId: String(r.entity_id), canonicalId: String(r.canonical_id) === "" ? null : String(r.canonical_id) }));
}

export async function insertRejection(q: Queryable, r: DiscoveryRejection, reason: string): Promise<void> {
  await q.query(
    `INSERT INTO provider_discovery_rejections (park_id, provider, entity_id, canonical_id, reason) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (park_id, provider, entity_id, canonical_id) DO NOTHING`,
    [r.parkId, r.provider, r.entityId.toLowerCase(), r.canonicalId ?? "", reason],
  );
}

// ============================================
// FINDINGS
// ============================================

/** Open (or refresh) a finding. Returns true when a NEW finding opened. Unchanged repeats only move `last_confirmed_date` forward. */
export async function confirmDiscoveryFinding(q: Queryable, f: DiscoveryFinding, today: string): Promise<boolean> {
  const upd = await q.query(
    `UPDATE provider_discovery_findings
       SET last_confirmed_date = GREATEST(last_confirmed_date, $3::date),
           evidence = CASE WHEN evidence IS DISTINCT FROM $4::jsonb THEN $4::jsonb ELSE evidence END,
           limitations = CASE WHEN limitations IS DISTINCT FROM $5::jsonb THEN $5::jsonb ELSE limitations END,
           updated_at = CASE WHEN evidence IS DISTINCT FROM $4::jsonb OR last_confirmed_date < $3::date THEN NOW() ELSE updated_at END
     WHERE park_id = $1 AND dedupe_key = $2 AND status = 'open' RETURNING 1`,
    [f.parkId, f.dedupeKey, today, JSON.stringify(f.evidence), JSON.stringify(f.limitations)],
  );
  if ((upd.rowCount ?? upd.rows.length) > 0) return false;
  const ins = await q.query(
    `INSERT INTO provider_discovery_findings
       (park_id, dedupe_key, first_detected_date, finding_type, category, provider, canonical_id, canonical_name, entity_id, provider_name, entity_type, status, last_confirmed_date, evidence, limitations)
     SELECT $1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, 'open', $3::date, $12::jsonb, $13::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM provider_discovery_findings WHERE park_id = $1 AND dedupe_key = $2 AND status = 'resolved' AND resolution = ANY (ARRAY['confirmed_by_audit', 'rejected_by_audit', 'confirmed_by_repository', 'rejected_by_repository']))
     ON CONFLICT DO NOTHING RETURNING 1`,
    [f.parkId, f.dedupeKey, today, f.type, f.category, f.provider, f.canonicalId, f.canonicalName, f.entityId, f.providerName, f.entityType, JSON.stringify(f.evidence), JSON.stringify(f.limitations)],
  );
  if ((ins.rowCount ?? ins.rows.length) > 0) return true;
  // Same-day re-detection of a finding that was resolved earlier today (e.g. an alias superseded and renamed within one day): the
  // primary key (park, key, first_detected_date) would collide, so the same-day row is re-opened instead. Findings resolved by a
  // review decision are never re-opened.
  const re = await q.query(
    `UPDATE provider_discovery_findings SET status = 'open', resolved_date = NULL, resolution = NULL, last_confirmed_date = $3::date, evidence = $4::jsonb, limitations = $5::jsonb, updated_at = NOW()
     WHERE park_id = $1 AND dedupe_key = $2 AND first_detected_date = $3::date AND status = 'resolved'
       AND COALESCE(resolution, '') <> ALL (ARRAY['confirmed_by_audit', 'rejected_by_audit', 'confirmed_by_repository', 'rejected_by_repository'])
       AND NOT EXISTS (SELECT 1 FROM provider_discovery_findings WHERE park_id = $1 AND dedupe_key = $2 AND status = 'open') RETURNING 1`,
    [f.parkId, f.dedupeKey, today, JSON.stringify(f.evidence), JSON.stringify(f.limitations)],
  );
  return (re.rowCount ?? re.rows.length) > 0;
}

export async function resolveDiscoveryFinding(q: Queryable, parkId: ParkId, dedupeKey: string, today: string, resolution: string): Promise<void> {
  await q.query(
    `UPDATE provider_discovery_findings SET status = 'resolved', resolved_date = $3::date, resolution = $4, updated_at = NOW()
     WHERE park_id = $1 AND status = 'open' AND (dedupe_key = $2 OR left(dedupe_key, length($2) + 8) = $2 || '|rename:')`,
    [parkId, dedupeKey, today, resolution],
  );
}

/** Dedupe keys of every OPEN finding of a park: the cap counts only NEW keys (an open key just refreshes). */
export async function readOpenFindingKeys(q: Queryable, parkId: ParkId): Promise<Set<string>> {
  const res = await q.query("SELECT dedupe_key FROM provider_discovery_findings WHERE park_id = $1 AND status = 'open'", [parkId]);
  return new Set(res.rows.map((r) => String(r.dedupe_key)));
}

/** Dedupe keys resolved by a REVIEW decision (audit or repository): such findings never reopen, so they must not spend the per-run budget. */
export async function readReviewResolvedFindingKeys(q: Queryable, parkId: ParkId): Promise<Set<string>> {
  const res = await q.query("SELECT DISTINCT dedupe_key FROM provider_discovery_findings WHERE park_id = $1 AND status = 'resolved' AND resolution = ANY (ARRAY['confirmed_by_audit', 'rejected_by_audit', 'confirmed_by_repository', 'rejected_by_repository'])", [parkId]);
  return new Set(res.rows.map((r) => String(r.dedupe_key)));
}

/** Dedupe keys of every finding ever recorded for the park (any status): used to heal an association that lacks its audit finding. */
export async function readAllFindingKeys(q: Queryable, parkId: ParkId): Promise<Set<string>> {
  const res = await q.query("SELECT DISTINCT dedupe_key FROM provider_discovery_findings WHERE park_id = $1", [parkId]);
  return new Set(res.rows.map((r) => String(r.dedupe_key)));
}

/**
 * Apply a repository decision to the OPEN findings of one entity (idempotent: only open rows change). `canonicalId` null covers
 * every identity. Sets `audit_status` so the audit/snapshot shows the decision, and a resolution that blocks reopening.
 */
export async function resolveFindingsForDecision(q: Queryable, d: { parkId: ParkId; provider: DiscoveryProvider; category: DiscoveryCategory; entityId: string; canonicalId: string | null; decision: "confirmed" | "rejected" }, today: string): Promise<number> {
  const res = await q.query(
    `UPDATE provider_discovery_findings SET status = 'resolved', resolved_date = $5::date, resolution = $6, audit_status = $7, updated_at = NOW()
     WHERE park_id = $1 AND provider = $2 AND category = $3 AND lower(entity_id) = $4 AND status = 'open'
       AND ($8::text IS NULL OR canonical_id = $8::text)
       AND finding_type <> 'seasonal_data_missing'`,
    [d.parkId, d.provider, d.category, d.entityId.toLowerCase(), today, `${d.decision}_by_repository`, d.decision, d.canonicalId],
  );
  return res.rowCount ?? 0;
}

export interface ReviewedFindingRef { dedupeKey: string; type: DiscoveryFindingType; category: DiscoveryCategory; provider: DiscoveryProvider; canonicalId: string | null; entityId: string | null; auditStatus: DiscoveryReviewStatus }

/** OPEN findings the audit has marked confirmed/rejected (input to reconciliation). */
export async function readReviewedFindings(q: Queryable, parkId: ParkId): Promise<ReviewedFindingRef[]> {
  const res = await q.query(
    `SELECT dedupe_key, finding_type, category, provider, canonical_id, entity_id, audit_status FROM provider_discovery_findings
     WHERE park_id = $1 AND status = 'open' AND audit_status IN ('confirmed', 'rejected')`,
    [parkId],
  );
  return res.rows.map((r) => ({
    dedupeKey: String(r.dedupe_key), type: String(r.finding_type) as DiscoveryFindingType, category: String(r.category) as DiscoveryCategory,
    provider: String(r.provider) as DiscoveryProvider, canonicalId: r.canonical_id == null ? null : String(r.canonical_id), entityId: r.entity_id == null ? null : String(r.entity_id),
    auditStatus: String(r.audit_status) as DiscoveryReviewStatus,
  }));
}

// ============================================
// QUEUE-TIMES / STABLE-ID BASELINE
// ============================================

export async function readBaseline(q: Queryable, parkId: ParkId, provider: DiscoveryProvider): Promise<QtBaselineRow[]> {
  const res = await q.query("SELECT entity_id, canonical_id, provider_name FROM provider_identity_baseline WHERE park_id = $1 AND provider = $2", [parkId, provider]);
  return res.rows.map((r) => ({ entityId: String(r.entity_id), canonicalId: String(r.canonical_id), providerName: String(r.provider_name) }));
}

/** The baseline name follows the id only while it still resolves through maintained data (`providerName` of the newest resolving row). */
export async function upsertBaseline(q: Queryable, parkId: ParkId, provider: DiscoveryProvider, rows: ReadonlyArray<QtBaselineRow>, today: string): Promise<void> {
  for (const r of rows) {
    await q.query(
      `INSERT INTO provider_identity_baseline (park_id, provider, entity_id, canonical_id, provider_name, first_seen_date, last_seen_date)
       VALUES ($1, $2, $3, $4, $5, $6::date, $6::date)
       ON CONFLICT (park_id, provider, entity_id) DO UPDATE SET
         canonical_id = EXCLUDED.canonical_id, provider_name = EXCLUDED.provider_name,
         last_seen_date = GREATEST(provider_identity_baseline.last_seen_date, EXCLUDED.last_seen_date)`,
      [parkId, provider, r.entityId, r.canonicalId, r.providerName, today],
    );
  }
}

// ============================================
// PROVIDER-ONLY LIFECYCLE STATE
// ============================================

export interface StoredProviderOnlyState extends ProviderOnlyState { entityId: string; providerName: string; inactiveDays: number; staleDays: number; evaluatedLocalDate: string | null }

const d = (v: unknown): string | null => (v == null ? null : String(v));

export async function readProviderOnlyStates(q: Queryable, parkId: ParkId): Promise<Map<string, StoredProviderOnlyState>> {
  const res = await q.query(
    `SELECT entity_id, provider_name, status, reason, to_char(cycle_reset_date, 'YYYY-MM-DD') AS cycle_reset_date, to_char(last_active_date, 'YYYY-MM-DD') AS last_active_date,
            to_char(hidden_local_date, 'YYYY-MM-DD') AS hidden_local_date, hide_count, restore_count, inactive_days, stale_days, to_char(evaluated_local_date, 'YYYY-MM-DD') AS evaluated_local_date
     FROM provider_only_lifecycle_state WHERE park_id = $1`,
    [parkId],
  );
  const out = new Map<string, StoredProviderOnlyState>();
  for (const r of res.rows) {
    out.set(String(r.entity_id), {
      entityId: String(r.entity_id), providerName: String(r.provider_name), status: r.status === "hidden" ? "hidden" : "visible",
      reason: r.reason === "inactive" || r.reason === "stale_record" ? r.reason : null,
      cycleResetDate: d(r.cycle_reset_date), lastActiveDate: d(r.last_active_date), hiddenLocalDate: d(r.hidden_local_date),
      hideCount: Number(r.hide_count), restoreCount: Number(r.restore_count), inactiveDays: Number(r.inactive_days), staleDays: Number(r.stale_days),
      evaluatedLocalDate: d(r.evaluated_local_date),
    });
  }
  return out;
}

/** Newer-evaluation-wins (a delayed run for an earlier date never overwrites a later evaluation). */
export async function writeProviderOnlyState(q: Queryable, parkId: ParkId, s: StoredProviderOnlyState): Promise<boolean> {
  const res = await q.query(
    `INSERT INTO provider_only_lifecycle_state AS st
       (park_id, entity_id, provider_name, status, reason, cycle_reset_date, last_active_date, hidden_local_date, hide_count, restore_count, inactive_days, stale_days, evaluated_local_date, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8::date, $9, $10, $11, $12, $13::date, NOW())
     ON CONFLICT (park_id, entity_id) DO UPDATE SET
       provider_name = EXCLUDED.provider_name, status = EXCLUDED.status, reason = EXCLUDED.reason, cycle_reset_date = EXCLUDED.cycle_reset_date,
       last_active_date = EXCLUDED.last_active_date, hidden_local_date = EXCLUDED.hidden_local_date, hide_count = EXCLUDED.hide_count,
       restore_count = EXCLUDED.restore_count, inactive_days = EXCLUDED.inactive_days, stale_days = EXCLUDED.stale_days,
       evaluated_local_date = EXCLUDED.evaluated_local_date, updated_at = NOW()
     WHERE st.evaluated_local_date IS NULL OR st.evaluated_local_date <= EXCLUDED.evaluated_local_date`,
    [parkId, s.entityId.toLowerCase(), s.providerName, s.status, s.reason, s.cycleResetDate, s.lastActiveDate, s.hiddenLocalDate, s.hideCount, s.restoreCount, s.inactiveDays, s.staleDays, s.evaluatedLocalDate],
  );
  return (res.rowCount ?? 0) > 0;
}

// ============================================
// AUDIT READ (server-key-protected route)
// ============================================

export interface StoredDiscoveryFinding {
  parkId: string; dedupeKey: string; type: DiscoveryFindingType; group: string | null; category: string; provider: string;
  canonicalId: string | null; canonicalName: string | null; entityId: string | null; providerName: string | null; entityType: string | null;
  status: "open" | "resolved"; firstDetectedDate: string; lastConfirmedDate: string; resolvedDate: string | null;
  evidence: unknown; limitations: unknown; resolution: string | null; auditStatus: string;
}

export interface DiscoveryFindingsPage { findings: StoredDiscoveryFinding[]; total: number; limit: number }

export const DISCOVERY_FINDINGS_MAX_LIMIT = 1000;
/** Resolved findings stay visible to the audit this long (open findings are always returned). */
export const DISCOVERY_FINDINGS_RESOLVED_DAYS = 30;

export async function queryDiscoveryFindingsPage(q: Queryable, opts: { limit?: number } = {}): Promise<DiscoveryFindingsPage> {
  const limit = Math.max(1, Math.min(DISCOVERY_FINDINGS_MAX_LIMIT, Math.floor(opts.limit ?? 200)));
  const where = `(status = 'open' OR resolved_date >= (CURRENT_DATE - ${DISCOVERY_FINDINGS_RESOLVED_DAYS}))`;
  const total = await q.query(`SELECT COUNT(*) AS n FROM provider_discovery_findings WHERE ${where}`);
  const res = await q.query(
    `SELECT park_id, dedupe_key, finding_type, category, provider, canonical_id, canonical_name, entity_id, provider_name, entity_type, status,
            to_char(first_detected_date, 'YYYY-MM-DD') AS first_d, to_char(last_confirmed_date, 'YYYY-MM-DD') AS last_d, to_char(resolved_date, 'YYYY-MM-DD') AS resolved_d,
            evidence, limitations, resolution, audit_status
     FROM provider_discovery_findings WHERE ${where}
     ORDER BY (status = 'open') DESC, last_confirmed_date DESC, park_id, dedupe_key LIMIT $1`,
    [limit],
  );
  return {
    limit, total: Number(total.rows[0]?.n ?? 0),
    findings: res.rows.map((r) => ({
      parkId: String(r.park_id), dedupeKey: String(r.dedupe_key), type: String(r.finding_type) as DiscoveryFindingType,
      group: DISCOVERY_FINDING_GROUP[String(r.finding_type) as DiscoveryFindingType] ?? null, category: String(r.category), provider: String(r.provider),
      canonicalId: r.canonical_id == null ? null : String(r.canonical_id), canonicalName: r.canonical_name == null ? null : String(r.canonical_name),
      entityId: r.entity_id == null ? null : String(r.entity_id), providerName: r.provider_name == null ? null : String(r.provider_name), entityType: r.entity_type == null ? null : String(r.entity_type),
      status: r.status === "resolved" ? "resolved" as const : "open" as const, firstDetectedDate: String(r.first_d), lastConfirmedDate: String(r.last_d), resolvedDate: r.resolved_d == null ? null : String(r.resolved_d),
      evidence: r.evidence, limitations: r.limitations, resolution: r.resolution == null ? null : String(r.resolution), auditStatus: String(r.audit_status),
    })),
  };
}

/** Fail-open: undefined = unavailable (never "no findings"). */
export async function readDiscoveryFindingsPage(opts: { limit?: number } = {}): Promise<DiscoveryFindingsPage | undefined> {
  try {
    if (!process.env.DATABASE_URL) return undefined;
    return await createPoolExecutor(getParkHoursPool()).run((q) => queryDiscoveryFindingsPage(q, opts));
  } catch {
    return undefined;
  }
}

// ============================================
// REQUEST-PATH READS (fail open, bounded)
// ============================================

export interface DiscoveryRuntimeState {
  /** Provisional ThemeParks MAPPING associations (entertainment: honoured by the effective mapping; catalog: audit monitor). */
  associations: ProvisionalAssociation[];
  /** Provider-only entity ids persisted as stale/inactive-hidden (lowercase). */
  providerOnlyHidden: Record<string, string[]>;
}

/** One bounded read of everything requests need (entertainmentLifecycleStore's refresh calls it in its own best-effort transaction). */
export async function readDiscoveryRuntimeState(q: Queryable, decisions: ReadonlyArray<DiscoveryDecision> = DISCOVERY_DECISIONS): Promise<DiscoveryRuntimeState> {
  const a = await q.query(
    `SELECT park_id, provider, entity_id, canonical_id, category, kind, canonical_name, entity_type, provider_name, status, review_status
     FROM provider_discovery_associations WHERE status = 'provisional' AND provider = 'themeparks' AND kind = 'mapping' AND category = 'entertainment'`,
  );
  const h = await q.query("SELECT park_id, entity_id FROM provider_only_lifecycle_state WHERE status = 'hidden'");
  const providerOnlyHidden: Record<string, string[]> = {};
  for (const r of h.rows) (providerOnlyHidden[String(r.park_id)] ??= []).push(String(r.entity_id).toLowerCase());
  // Repository rejections apply immediately (before the next monitor run retires the row): a rejected match is never honoured.
  const repoRej = repositoryRejections(decisions);
  const associations = a.rows.map(mapAssociation).filter((x) => !isRejected(repoRej, x.parkId, x.provider, x.entityId, x.canonicalId));
  return { associations, providerOnlyHidden };
}

const QT_TTL_MS = 60_000;
const QT_DEADLINE_MS = 800;
let qtCache: { at: number; byPark: Map<string, QtAliasRow[]> } | null = null;
let qtBlockedUntil = 0;

export function resetQueueTimesAliasCache(): void { qtCache = null; qtBlockedUntil = 0; }

/**
 * Provisional Queue-Times ALIASES for the proxy (`/api/waits/queue-times`): stable ride id → the baseline name that resolved
 * through maintained data. Bounded (800 ms), cached 60 s, fail-open: any problem returns [] (no rewrite).
 */
export async function getProvisionalQueueTimesAliases(qtParkId: string, opts: { clock?: () => number; executor?: PersistExecutor; qtToPark?: (qtParkId: string) => string | null } = {}): Promise<QtAliasRow[]> {
  try {
    const clock = opts.clock ?? Date.now;
    const parkKey = opts.qtToPark ? opts.qtToPark(qtParkId) : qtParkId;
    if (!parkKey) return [];
    if ((!qtCache || clock() - qtCache.at >= QT_TTL_MS) && clock() >= qtBlockedUntil) {
      const executor = opts.executor ?? (process.env.DATABASE_URL ? createPoolExecutor(getParkHoursPool()) : null);
      if (!executor) return [];
      const work = executor.run(async (q) => {
        const res = await q.query(
          `SELECT a.park_id, a.entity_id, a.canonical_id, a.provider_name, b.provider_name AS baseline_name FROM provider_discovery_associations a
           JOIN provider_identity_baseline b ON b.park_id = a.park_id AND b.provider = a.provider AND b.entity_id = a.entity_id
           WHERE a.status = 'provisional' AND a.provider = 'queuetimes' AND a.kind = 'alias'`,
        );
        return res.rows;
      }).catch(() => null);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const rows = await Promise.race([work, new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), QT_DEADLINE_MS); })]);
      if (timer) clearTimeout(timer);
      if (rows === "timeout") { try { executor.abort(); } catch { /* best effort */ } qtCache = null; qtBlockedUntil = clock() + 60_000; return []; }
      if (!rows) { qtCache = null; qtBlockedUntil = clock() + 60_000; return []; }
      const byPark = new Map<string, QtAliasRow[]>();
      const repoRej = repositoryRejections();
      for (const r of rows) {
        if (isRejected(repoRej, String(r.park_id) as ParkId, "queuetimes", String(r.entity_id), String(r.canonical_id))) continue;
        (byPark.get(String(r.park_id)) ?? byPark.set(String(r.park_id), []).get(String(r.park_id))!).push({ entityId: String(r.entity_id), baselineName: String(r.baseline_name), providerName: String(r.provider_name), canonicalId: String(r.canonical_id) });
      }
      qtCache = { at: clock(), byPark };
    }
    // An EXPIRED cache is never served (a refresh that failed or is in backoff means the store is unreadable: no provisional aliases).
    return qtCache && clock() - qtCache.at < QT_TTL_MS ? (qtCache.byPark.get(parkKey) ?? []) : [];
  } catch {
    return [];
  }
}
