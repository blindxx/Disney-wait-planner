/**
 * GET /api/catalog/lifecycle-audit
 *
 * Phase 14.5C read-only, server-key-protected feed for the later scheduled
 * research audit (14.5E): every automatically hidden show, unresolved candidates
 * (provider-silence / registry-conflict flags) and the unreviewed decision
 * events with their evidence and coverage limitations. Same auth pattern as
 * /api/catalog/query: `x-dwp-catalog-api-key`, timing-safe, always required, but
 * checked via `authorizeLifecycleAudit` (lifecycleAuditAuth.ts): the dedicated
 * DWP_LIFECYCLE_AUDIT_API_KEY or, for backward compatibility, DWP_CATALOG_API_KEY
 * (this endpoint only; other catalog routes keep DWP_CATALOG_API_KEY alone). Never writes; the audit proposes registry changes through a
 * normal commit/PR (candidates are never auto-promoted).
 *
 * Phase 14.5E-B1 (additive, auth unchanged): optional `?limit=` (1..1000, default
 * 200) for the unreviewed-event page, and completeness metadata in `meta`
 * (`generatedAt`, `eventLimit`, `eventsReturned`, `unreviewedTotal`,
 * `eventsTruncated`) so the GitHub Actions snapshot bridge can detect truncation
 * and stale/cached responses. Existing fields are unchanged.
 *
 * Phase 14.8B (additive): `catalogFindings` — the PROVISIONAL cross-catalog (Attractions/Dining) findings from
 * catalogLifecycleStore (open + resolved in the last 30 days), each with its audit `group`
 * (closure_status | refurbishment_reopening | provider_coverage | identity), `provisional: true`,
 * evidence and limitations; and `meta.catalog` = { available, limit, returned, total, truncated }. When the
 * catalog read fails, `catalogFindings` is [] and `meta.catalog.available` is false (never reported as "no findings");
 * the snapshot bridge refuses to publish such a response. Entertainment fields and auth are unchanged.
 *
 * Phase 14.8D (additive): `discoveryFindings` — provider-discovery findings (auto_mapping_applied, mapping_candidate_ambiguous,
 * mapping_conflict, identity_drift, replacement_uuid_candidate, new_alias, new_catalog_candidate, seasonal_data_missing) from
 * providerDiscoveryStore (every OPEN finding plus those resolved in the last 30 days), each with its `group`, `provisional: true`
 * and `reviewStatus` (= audit_status), and `meta.discovery` = { available, limit, returned, total, truncated }. An unavailable
 * discovery read is `available: false` with `discoveryFindings: []` — NEVER "no findings"; the snapshot bridge refuses to
 * publish it, and a truncated page publishes `complete: false`.
 */

import { NextRequest, NextResponse } from "next/server";
import { getParkHoursPool } from "@/lib/db";
import { CATALOG_FINDING_GROUP } from "@/lib/catalogLifecycleDetector";
import { readCatalogFindingsPage } from "@/lib/catalogLifecycleStore";
import { readDiscoveryFindingsPage } from "@/lib/providerDiscoveryStore";
import { LIFECYCLE_AUDIT_MAX_LIMIT, readLifecycleAudit } from "@/lib/entertainmentLifecycleStore";
import { createPoolExecutor } from "@/lib/parkHoursStore";
import { authorizeLifecycleAudit } from "@/lib/lifecycleAuditAuth";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function GET(request: NextRequest) {
  const auth = authorizeLifecycleAudit(request.headers.get("x-dwp-catalog-api-key"), { DWP_LIFECYCLE_AUDIT_API_KEY: process.env.DWP_LIFECYCLE_AUDIT_API_KEY, DWP_CATALOG_API_KEY: process.env.DWP_CATALOG_API_KEY });
  if (auth === "not_configured") return NextResponse.json({ error: "Catalog API is not configured", meta: { ok: false } }, { status: 500, headers: NO_STORE });
  if (auth !== "ok") return NextResponse.json({ error: "Unauthorized", meta: { ok: false } }, { status: 401, headers: NO_STORE });
  if (!process.env.DATABASE_URL) return NextResponse.json({ error: "Lifecycle store is unavailable", meta: { ok: false } }, { status: 503, headers: NO_STORE });
  const rawLimit = request.nextUrl.searchParams.get("limit");
  let limit = 200;
  if (rawLimit !== null) {
    const n = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || n < 1 || n > LIFECYCLE_AUDIT_MAX_LIMIT) return NextResponse.json({ error: "Invalid limit", meta: { ok: false } }, { status: 400, headers: NO_STORE });
    limit = n;
  }
  try {
    const report = await createPoolExecutor(getParkHoursPool()).run((q) => readLifecycleAudit(q, limit));
    const eventsReturned = report.unreviewedEvents.length;
    const page = await readCatalogFindingsPage({ limit });
    const catalogFindings = (page?.findings ?? []).map((f) => ({
      ...f, group: CATALOG_FINDING_GROUP[f.type] ?? null, provisional: true, independentConfirmation: false,
    }));
    const dPage = await readDiscoveryFindingsPage({ limit });
    const discoveryFindings = (dPage?.findings ?? []).map((f) => ({ ...f, provisional: true, independentConfirmation: false, reviewStatus: f.auditStatus }));
    return NextResponse.json({
      ...report,
      catalogFindings,
      discoveryFindings,
      meta: {
        catalog: { available: page !== undefined, limit, returned: catalogFindings.length, total: page?.total ?? 0, truncated: page ? page.total > catalogFindings.length : false },
        discovery: { available: dPage !== undefined, limit, returned: discoveryFindings.length, total: dPage?.total ?? 0, truncated: dPage ? dPage.total > discoveryFindings.length : false },
        ok: true, generatedAt: new Date().toISOString(), eventLimit: report.eventLimit, eventsReturned, unreviewedTotal: report.unreviewedTotal, eventsTruncated: report.unreviewedTotal > eventsReturned },
    }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "Lifecycle store is unavailable", meta: { ok: false } }, { status: 503, headers: NO_STORE });
  }
}
