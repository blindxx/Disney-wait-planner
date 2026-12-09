/**
 * GET /api/tom/seasonal-events?park=<ParkId>[&event=<id>][&date=YYYY-MM-DD][&year=YYYY]   (park and/or event required)
 *
 * Phase 15.1 — festivals, holiday seasons and select-night parties from the maintained seasonal registry (admission
 * requirement, historical + upcoming seasons, confirmed event nights, associated curated entertainment, registry state
 * for an optional resort-local date). No provider call. See lib/tomParkIntelligence.ts (getTomSeasonalEvents).
 *
 * Auth: required `x-dwp-catalog-api-key` (DWP_CATALOG_API_KEY). Errors: 500 / 401 / 400.
 */

import { NextRequest, NextResponse } from "next/server";
import { getTomSeasonalEvents } from "@/lib/tomParkIntelligence";
import { TOM_NO_STORE, guardTomRequest, tomErrorResponse } from "@/lib/tomApiAuth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = guardTomRequest(request, ["park", "event", "date", "year"]);
  if (denied) return denied;
  const p = request.nextUrl.searchParams;
  const result = getTomSeasonalEvents({ park: p.get("park") ?? undefined, event: p.get("event") ?? undefined, date: p.get("date") ?? undefined, year: p.get("year") ?? undefined });
  if (!result.ok) return tomErrorResponse(result.error, result.status);
  return NextResponse.json(result.data, { headers: TOM_NO_STORE });
}
