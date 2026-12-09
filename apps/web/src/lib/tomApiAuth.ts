/**
 * tomApiAuth.ts — Phase 15.1 shared server-to-server auth + response helpers for the planner-independent Tom
 * intelligence routes (/api/tom/{entertainment,seasonal-events,performances,park-hours}).
 *
 * Same credential and semantics as /api/tom/showtimes and /api/catalog/query: REQUIRED `x-dwp-catalog-api-key`
 * header checked against DWP_CATALOG_API_KEY with a timing-safe comparison (500 when unset, 401 when missing/wrong).
 * No new env var; never NEXT_PUBLIC_*. Existing routes keep their own copy (unchanged).
 */

import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export type TomAuthResult = { ok: true } | { ok: false; status: 401 | 500; error: string };

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Pure check (DEV-testable): blank/unset expected key is never a credential. */
export function checkTomCatalogKey(provided: string | null, expected: string | undefined): TomAuthResult {
  if (!expected) return { ok: false, status: 500, error: "Tom intelligence API is not configured" };
  if (!provided || !safeEqual(provided, expected)) return { ok: false, status: 401, error: "Unauthorized" };
  return { ok: true };
}

export function tomErrorResponse(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message, meta: { ok: false } }, { status });
}

/** Auth gate + repeated-parameter guard: each query parameter may appear at most once (repeats are ambiguous, never guessed). */
export function guardTomRequest(request: NextRequest, singleParams: readonly string[]): NextResponse | null {
  const auth = checkTomCatalogKey(request.headers.get("x-dwp-catalog-api-key"), process.env.DWP_CATALOG_API_KEY);
  if (!auth.ok) return tomErrorResponse(auth.error, auth.status);
  const params = request.nextUrl.searchParams;
  for (const name of singleParams) if (params.getAll(name).length > 1) return tomErrorResponse(`Parameter '${name}' may appear only once`, 400);
  return null;
}

export const TOM_NO_STORE = { "Cache-Control": "no-store, max-age=0" } as const;
