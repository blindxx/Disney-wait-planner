/**
 * GET /api/tom/entertainment?park=<ParkId>[&show=<name>]
 *
 * Phase 15.1 — planner-independent, server-to-server full-entertainment intelligence for Tom: today's (resort-local)
 * curated + provider-only + legacy-comeback entries with showtimes, operating hours/status, locations, seasonal/party
 * associations, official published schedule, lifecycle/seasonal visibility (with reasons for what is hidden) and
 * event-exclusive party meets/offerings. Composition and contract live in lib/tomParkIntelligence.ts; every rule is the
 * pages' own (no second visibility system). Park is a structured canonical ParkId; Tom owns question understanding.
 *
 * Auth: required `x-dwp-catalog-api-key` (DWP_CATALOG_API_KEY, timing-safe). Errors: 500 not configured, 401
 * unauthorized, 400 invalid input. Provider failure/timeout is a 200 with `error` set (never fabricated).
 */

import { NextRequest, NextResponse } from "next/server";
import { getTomEntertainment } from "@/lib/tomParkIntelligence";
import { TOM_NO_STORE, guardTomRequest, tomErrorResponse } from "@/lib/tomApiAuth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = guardTomRequest(request, ["park", "show"]);
  if (denied) return denied;
  const params = request.nextUrl.searchParams;
  const result = await getTomEntertainment(params.get("park") ?? undefined, params.get("show") ?? undefined);
  if (!result.ok) return tomErrorResponse(result.error, result.status);
  return NextResponse.json(result.data, { headers: TOM_NO_STORE });
}
