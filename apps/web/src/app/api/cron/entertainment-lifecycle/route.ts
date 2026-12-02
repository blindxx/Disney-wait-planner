/**
 * GET /api/cron/entertainment-lifecycle — Phase 14.5C scheduled lifecycle monitor.
 *
 * Invoked by Vercel Schedules (`entertainment-lifecycle-wdw` / `-dlr` in apps/web/vercel.json, UTC, GET) TWICE
 * daily, each run covering all six parks: 03:00 UTC (WDW) and 06:00 UTC (Disneyland Resort). A schedule starts
 * within its jitter window AFTER the scheduled minute (1 min default on Pro, always 15 min on Hobby), so each run
 * lands in the resort-local end-of-day window [22:00, 24:00) across DST with margin: WDW 03:00–03:59Z =
 * 22:00–22:59 EST / 23:00–23:59 EDT; DLR 06:00–06:59Z = 22:00–22:59 PST / 23:00–23:59 PDT. A run delivered late
 * (Vercel may catch up a missed occurrence) is judged by the resort-local time it actually observes: inside a park's window it is
 * final, outside it provisional (fail-safe), never wrongly final.
 * The `?window=` query is ignored by the handler; it only keeps the two registrations' paths distinct. A park's negative observations only
 * count as final when made in ITS window (the other run's are provisional), so a
 * partial resort-local day is never final negative evidence. Sends
 * `Authorization: Bearer $CRON_SECRET`. Same fail-CLOSED auth as
 * /api/cron/park-hours: CRON_SECRET unset → 500, bad/missing header → 401, both
 * before any provider or database call. Idempotent and safe to invoke more often.
 * See lib/entertainmentLifecycleMonitor.ts.
 *
 * Status: 200 all six parks ok; 207 partial; 502 none ok; 409 a run is already
 * active on this instance. Body = per-park report (no secrets, no raw provider or
 * database error text). Env: CRON_SECRET, DATABASE_URL (server-only).
 */

import { NextRequest, NextResponse } from "next/server";
import { runEntertainmentLifecycleMonitor } from "../../../../lib/entertainmentLifecycleMonitor";
import { authorizeCronRequest } from "../../../../lib/parkHoursRefresh";

export const dynamic = "force-dynamic";
/** Hobby-compatible ceiling; the monitor's own budget (45 s) finishes inside it. */
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function GET(request: NextRequest) {
  const auth = authorizeCronRequest(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (auth === "unconfigured") return NextResponse.json({ error: "Cron is not configured" }, { status: 500, headers: NO_STORE });
  if (auth === "unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });

  const report = await runEntertainmentLifecycleMonitor();
  if (!report) return NextResponse.json({ error: "A lifecycle run is already running" }, { status: 409, headers: NO_STORE });
  const status = report.ok ? 200 : report.counts.ok === 0 ? 502 : 207;
  return NextResponse.json(report, { status, headers: NO_STORE });
}
