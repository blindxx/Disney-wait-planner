/**
 * catalogLifecycleStore.ts — Phase 14.8A Postgres persistence for the cross-catalog lifecycle monitor
 * (schema: db-schema.sql, verified by scripts/migrate-db.mjs). Server-only; pure decisions live in
 * catalogLifecycleDetector.ts. Mirrors entertainmentLifecycleStore.ts patterns:
 *  - everything the monitor writes happens inside ONE transaction holding a per-park advisory lock
 *    (distinct key from the entertainment lifecycle), so overlapping deliveries serialize ("busy");
 *  - `upsertCatalogObservations` is idempotent and order-independent: `operating` always replaces; otherwise a
 *    FINAL row replaces a provisional one, and between equally-final rows the stronger class wins; a repeat
 *    only bumps the counter. A provisional or unknown observation can never erase a final one;
 *  - findings have a natural key (park, item, type, first detected date) and at most one OPEN row per
 *    (park, item, type) (partial unique index), so a repeated delivery is a no-op;
 *  - `audit_status` is never touched here. Nothing in this module reads or writes catalogs, planner data or
 *    entertainment tables.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import { getParkHoursPool } from "./db";
import {
  CATALOG_CLASS_RANK,
  type CatalogFindingType,
  type CatalogObservation,
  type DetectedFinding,
  type OpenFindingRef,
  type StoredCatalogObservation,
  type CatalogDayClass,
} from "./catalogLifecycleDetector";
import { createPoolExecutor, type Queryable } from "./parkHoursStore";

export async function tryCatalogLifecycleLock(q: Queryable, parkId: ParkId): Promise<boolean> {
  const res = await q.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [`dwp:catalog-lifecycle:${parkId}`]);
  return res.rows[0]?.ok === true;
}

const REPLACES = `(EXCLUDED.class_rank = 5 OR (e.class_rank < 5 AND ((EXCLUDED.is_final AND NOT e.is_final)
                   OR (EXCLUDED.is_final = e.is_final AND EXCLUDED.class_rank > e.class_rank))))`;

export async function upsertCatalogObservations(q: Queryable, observations: CatalogObservation[]): Promise<void> {
  for (const o of observations) {
    await q.query(
      `INSERT INTO catalog_lifecycle_evidence AS e
         (park_id, item_key, local_date, category, item_name, day_class, class_rank, is_final, basis, source, limitations, drift_kind, drift_detail, identity_checked)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)
       ON CONFLICT (park_id, item_key, local_date) DO UPDATE SET
         item_name = EXCLUDED.item_name,
         day_class = CASE WHEN ${REPLACES} THEN EXCLUDED.day_class ELSE e.day_class END,
         basis = CASE WHEN ${REPLACES} THEN EXCLUDED.basis ELSE e.basis END,
         limitations = CASE WHEN ${REPLACES} THEN EXCLUDED.limitations ELSE e.limitations END,
         is_final = CASE WHEN ${REPLACES} THEN EXCLUDED.is_final ELSE e.is_final END,
         class_rank = CASE WHEN ${REPLACES} THEN EXCLUDED.class_rank ELSE e.class_rank END,
         drift_kind = COALESCE(EXCLUDED.drift_kind, e.drift_kind),
         drift_detail = COALESCE(EXCLUDED.drift_detail, e.drift_detail),
         identity_checked = e.identity_checked OR EXCLUDED.identity_checked,
         observation_count = e.observation_count + 1,
         last_observed_at = NOW()`,
      [o.parkId, o.itemKey, o.localDate, o.category, o.itemName, o.dayClass, CATALOG_CLASS_RANK[o.dayClass], o.final, o.basis, o.source,
        JSON.stringify(o.limitations), o.drift?.kind ?? null, o.drift?.detail ?? null, o.identityChecked],
    );
  }
}

export async function readCatalogEvidence(q: Queryable, parkId: ParkId, from: string, to: string): Promise<StoredCatalogObservation[]> {
  const res = await q.query(
    `SELECT item_key, to_char(local_date, 'YYYY-MM-DD') AS d, day_class, is_final, basis, drift_kind, identity_checked
     FROM catalog_lifecycle_evidence WHERE park_id = $1 AND local_date >= $2::date AND local_date <= $3::date`,
    [parkId, from, to],
  );
  return res.rows.map((r) => ({
    itemKey: String(r.item_key), localDate: String(r.d), dayClass: String(r.day_class) as CatalogDayClass, final: r.is_final !== false,
    basis: r.basis == null ? null : String(r.basis), driftKind: r.drift_kind == null ? null : String(r.drift_kind), identityChecked: r.identity_checked === true,
  }));
}

export async function pruneCatalogEvidence(q: Queryable, parkId: ParkId, before: string): Promise<void> {
  await q.query("DELETE FROM catalog_lifecycle_evidence WHERE park_id = $1 AND local_date < $2::date", [parkId, before]);
}

export async function readOpenFindings(q: Queryable, parkId: ParkId): Promise<Map<string, Map<CatalogFindingType, OpenFindingRef>>> {
  const res = await q.query(
    `SELECT item_key, finding_type, to_char(first_detected_date, 'YYYY-MM-DD') AS first_d, to_char(last_confirmed_date, 'YYYY-MM-DD') AS last_d
     FROM catalog_lifecycle_findings WHERE park_id = $1 AND status = 'open'`,
    [parkId],
  );
  const out = new Map<string, Map<CatalogFindingType, OpenFindingRef>>();
  for (const r of res.rows) {
    const m = out.get(String(r.item_key)) ?? new Map<CatalogFindingType, OpenFindingRef>();
    m.set(String(r.finding_type) as CatalogFindingType, { firstDetectedDate: String(r.first_d), lastConfirmedDate: String(r.last_d) });
    out.set(String(r.item_key), m);
  }
  return out;
}

/**
 * Open a finding (or refresh the open one). Returns true when a NEW finding was opened. The refresh only moves
 * `last_confirmed_date` forward (a delayed earlier run can never move it back), so repeats are idempotent.
 */
export async function confirmFinding(
  q: Queryable,
  args: { parkId: ParkId; itemKey: string; category: string; itemName: string; today: string; finding: DetectedFinding; open: OpenFindingRef | undefined },
): Promise<boolean> {
  const { parkId, itemKey, category, itemName, today, finding, open } = args;
  if (open) {
    await q.query(
      `UPDATE catalog_lifecycle_findings
         SET last_confirmed_date = GREATEST(last_confirmed_date, $5::date), evidence = $6::jsonb, limitations = $7::jsonb, updated_at = NOW()
       WHERE park_id = $1 AND item_key = $2 AND finding_type = $3 AND first_detected_date = $4::date AND status = 'open'`,
      [parkId, itemKey, finding.type, open.firstDetectedDate, today, JSON.stringify(finding.evidence), JSON.stringify(finding.limitations)],
    );
    return false;
  }
  const res = await q.query(
    `INSERT INTO catalog_lifecycle_findings
       (park_id, item_key, finding_type, first_detected_date, category, item_name, status, last_confirmed_date, evidence, limitations)
     VALUES ($1, $2, $3, $4::date, $5, $6, 'open', $4::date, $7::jsonb, $8::jsonb)
     ON CONFLICT DO NOTHING RETURNING 1`,
    [parkId, itemKey, finding.type, today, category, itemName, JSON.stringify(finding.evidence), JSON.stringify(finding.limitations)],
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

export async function resolveFinding(
  q: Queryable,
  args: { parkId: ParkId; itemKey: string; type: CatalogFindingType; today: string; evidence: Record<string, unknown> },
): Promise<void> {
  await q.query(
    `UPDATE catalog_lifecycle_findings
       SET status = 'resolved', resolved_date = $4::date, resolution_evidence = $5::jsonb, updated_at = NOW()
     WHERE park_id = $1 AND item_key = $2 AND finding_type = $3 AND status = 'open'`,
    [args.parkId, args.itemKey, args.type, args.today, JSON.stringify(args.evidence)],
  );
}

export interface StoredCatalogFinding {
  parkId: string; itemKey: string; category: string; itemName: string; type: CatalogFindingType; status: "open" | "resolved";
  firstDetectedDate: string; lastConfirmedDate: string; resolvedDate: string | null; evidence: unknown; limitations: unknown; resolutionEvidence: unknown; auditStatus: string;
}

export const CATALOG_FINDINGS_MAX_LIMIT = 1000;
export const CATALOG_FINDINGS_RESOLVED_DAYS = 30;

export interface CatalogFindingsPage { findings: StoredCatalogFinding[]; total: number; limit: number }

/** Query body shared by the fail-open reader and the audit route (which must NOT fail open). Throws on any DB problem. */
export async function queryCatalogFindingsPage(q: Queryable, opts: { openOnly?: boolean; limit?: number } = {}): Promise<CatalogFindingsPage> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200), 1), CATALOG_FINDINGS_MAX_LIMIT);
  // Open findings plus those resolved recently (their resolution evidence is audit history).
  const where = opts.openOnly ? "status = 'open'" : `(status = 'open' OR resolved_date >= CURRENT_DATE - ${CATALOG_FINDINGS_RESOLVED_DAYS})`;
  const res = await q.query(
    `SELECT park_id, item_key, category, item_name, finding_type, status,
            to_char(first_detected_date, 'YYYY-MM-DD') AS first_d, to_char(last_confirmed_date, 'YYYY-MM-DD') AS last_d,
            to_char(resolved_date, 'YYYY-MM-DD') AS resolved_d, evidence, limitations, resolution_evidence, audit_status
     FROM catalog_lifecycle_findings WHERE ${where} ORDER BY updated_at DESC, park_id, item_key, finding_type, first_detected_date LIMIT ${limit}`,
    [],
  );
  const total = await q.query(`SELECT COUNT(*) AS n FROM catalog_lifecycle_findings WHERE ${where}`, []);
  return {
    limit,
    total: Number(total.rows[0]?.n ?? 0),
    findings: res.rows.map((r) => ({
      parkId: String(r.park_id), itemKey: String(r.item_key), category: String(r.category), itemName: String(r.item_name),
      type: String(r.finding_type) as CatalogFindingType, status: r.status === "resolved" ? "resolved" as const : "open" as const,
      firstDetectedDate: String(r.first_d), lastConfirmedDate: String(r.last_d), resolvedDate: r.resolved_d == null ? null : String(r.resolved_d),
      evidence: r.evidence, limitations: r.limitations, resolutionEvidence: r.resolution_evidence, auditStatus: String(r.audit_status),
    })),
  };
}

/** Read side (Phase 14.8B: used by the lifecycle audit). Fail-open: any problem returns undefined ("unknown", never "none"). */
export async function readCatalogFindings(opts: { openOnly?: boolean; limit?: number } = {}): Promise<StoredCatalogFinding[] | undefined> {
  const page = await readCatalogFindingsPage(opts);
  return page?.findings;
}

/** Like readCatalogFindings but with the total, so callers can detect truncation. undefined = unavailable. */
export async function readCatalogFindingsPage(opts: { openOnly?: boolean; limit?: number } = {}): Promise<CatalogFindingsPage | undefined> {
  try {
    if (!process.env.DATABASE_URL) return undefined;
    return await createPoolExecutor(getParkHoursPool()).run((q) => queryCatalogFindingsPage(q, opts));
  } catch {
    return undefined;
  }
}
