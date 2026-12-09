/**
 * GET /api/tom/park-hours?park=<ParkId>[&date=YYYY-MM-DD][&days=1-7]
 *
 * Phase 15.1 — exact resort-local-date park hours for Tom: regular windows plus every additional provider window
 * (early entry, extended evening, ticketed events …) labelled only by the provider's own description, with
 * closed / not_yet_available / unavailable kept distinct. Reuses getParkHoursForDate (/api/park-hours?date= is
 * unchanged). See lib/tomParkIntelligence.ts (getTomParkHours).
 *
 * Auth: required `x-dwp-catalog-api-key` (DWP_CATALOG_API_KEY). Errors: 500 / 401 / 400. Provider failure is a 200
 * with per-day status 'unavailable'.
 */

import { NextRequest, NextResponse } from "next/server";
import { getTomParkHours } from "@/lib/tomParkIntelligence";
import { TOM_NO_STORE, guardTomRequest, tomErrorResponse } from "@/lib/tomApiAuth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = guardTomRequest(request, ["park", "date", "days"]);
  if (denied) return denied;
  const p = request.nextUrl.searchParams;
  const result = await getTomParkHours({ park: p.get("park") ?? undefined, date: p.get("date") ?? undefined, days: p.get("days") ?? undefined });
  if (!result.ok) return tomErrorResponse(result.error, result.status);
  return NextResponse.json(result.data, { headers: TOM_NO_STORE });
}
