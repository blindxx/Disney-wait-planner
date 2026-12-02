/**
 * GET /api/cron/catalog-lifecycle — Phase 14.8A cross-catalog lifecycle monitor (Attractions + Dining).
 *
 * Phase 14.8B: scheduled daily as the Vercel Schedule `catalog-lifecycle` in apps/web/vercel.json at `0 23 * * *` UTC (CATALOG_CRON_SCHEDULE): 23:00 UTC is
 * 18:00 EST / 19:00 EDT (WDW) and 15:00 PST / 16:00 PDT (Disneyland), inside [15:00, 24:00) at both resorts all
 * year, and a delivery anywhere within the schedule's jitter window (≤ 15 min) stays inside it. Vercel Schedules (GET path
 * target) send `Authorization: Bearer $CRON_SECRET`; it can also be called manually the same way. Same fail-CLOSED auth as the other cron routes:
 * CRON_SECRET unset → 500, bad/missing header → 401, both before any provider or database call. Idempotent.
 * Writes provisional audit findings only — never hides, retires or edits anything. A negative observation is
 * final only when made while the park is open in the resort-local window [15:00, 24:00); a future scheduler
 * must run in that window. Status: 200 all parks ok; 207 partial; 502 none ok; 409 a run is already active.
 * Body = per-park report (no secrets, no raw provider or database error text). See lib/catalogLifecycleMonitor.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { runCatalogLifecycleMonitor } from "../../../../lib/catalogLifecycleMonitor";
import { authorizeCronRequest } from "../../../../lib/parkHoursRefresh";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function GET(request: NextRequest) {
  const auth = authorizeCronRequest(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (auth === "unconfigured") return NextResponse.json({ error: "Cron is not configured" }, { status: 500, headers: NO_STORE });
  if (auth === "unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });

  const report = await runCatalogLifecycleMonitor();
  if (!report) return NextResponse.json({ error: "A catalog lifecycle run is already running" }, { status: 409, headers: NO_STORE });
  const status = report.ok ? 200 : report.counts.ok === 0 ? 502 : 207;
  return NextResponse.json(report, { status, headers: NO_STORE });
}
