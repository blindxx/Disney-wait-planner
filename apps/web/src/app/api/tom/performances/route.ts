/**
 * GET /api/tom/performances?park=<ParkId>[&show=<name>][&date=YYYY-MM-DD][&days=1-14][&full=1]
 *
 * Phase 15.1 — official published performance schedules (times, performers/narrators, date-specific
 * performing / not_performing / unknown availability, next confirmed date, optional full schedule). Disney-owned
 * sources only; no provider call. See lib/tomParkIntelligence.ts (getTomPublishedPerformances).
 *
 * Auth: required `x-dwp-catalog-api-key` (DWP_CATALOG_API_KEY). Errors: 500 / 401 / 400.
 */

import { NextRequest, NextResponse } from "next/server";
import { getTomPublishedPerformances } from "@/lib/tomParkIntelligence";
import { TOM_NO_STORE, guardTomRequest, tomErrorResponse } from "@/lib/tomApiAuth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = guardTomRequest(request, ["park", "show", "date", "days", "full"]);
  if (denied) return denied;
  const p = request.nextUrl.searchParams;
  const result = getTomPublishedPerformances({ park: p.get("park") ?? undefined, show: p.get("show") ?? undefined, date: p.get("date") ?? undefined, days: p.get("days") ?? undefined, full: p.get("full") ?? undefined });
  if (!result.ok) return tomErrorResponse(result.error, result.status);
  return NextResponse.json(result.data, { headers: TOM_NO_STORE });
}
