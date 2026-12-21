/**
 * tomAskAttribution.ts — Phase 15.3. Decides which provider credits `/api/tom/ask` returns in `meta.attributions`.
 *
 * Credit is shown only for PROVIDER-BACKED facts the answer actually used, as reported by Tom in `context_used`
 * (top-level or under `meta`), never from the mere availability of a route or context:
 *  - ThemeParks.wiki: schedule context sent with provider data AND signal "schedule" (12.7); "dwp_showtimes_lookup" (12.8.1);
 *    "dwp_entertainment" and "dwp_park_hours" (15.3 — Tom reports them only for responses with `meta.provider_backed === true`).
 *  - Queue-Times: signal "dwp_queue_times" AND "dwp_entertainment" (15.3 — Tom reports it when the entertainment response's
 *    `attributions` list Queue-Times, i.e. a party-meet wait was present). It never stands alone and park hours never imply it.
 *  - Registry/official-only signals (dwp_seasonal_events, dwp_performances, published_schedule) NEVER attribute any provider.
 * The list is deduplicated (one entry per provider); the legacy single `meta.attribution` stays the ThemeParks credit.
 */

import { scheduleUsedByAnswer, showtimesLookupUsedByAnswer, type TomScheduleContext } from "./tomScheduleContext";
import { TOM_ENTERTAINMENT_USED_SIGNAL, TOM_PARK_HOURS_USED_SIGNAL, TOM_PERFORMANCES_USED_SIGNAL, TOM_SEASONAL_EVENTS_USED_SIGNAL } from "./tomParkIntelligence";
import { getProviderAttribution, normalizeAttributions, type TomProviderAttribution } from "./tomProviderAttribution";

/** Tom reports it (next to dwp_entertainment) when the entertainment response credited Queue-Times. */
export const TOM_QUEUE_TIMES_USED_SIGNAL = "dwp_queue_times";

function usedSignals(upstream: unknown): Set<string> {
  const out = new Set<string>();
  if (!upstream || typeof upstream !== "object") return out;
  const body = upstream as Record<string, unknown>;
  const meta = body.meta && typeof body.meta === "object" ? (body.meta as Record<string, unknown>) : {};
  for (const l of [body.context_used, meta.context_used]) if (Array.isArray(l)) for (const s of l) if (typeof s === "string") out.add(s);
  return out;
}

export function resolveAskAttributions(schedule: TomScheduleContext | null, upstream: unknown): TomProviderAttribution[] {
  const used = usedSignals(upstream);
  const ids: string[] = [];
  if (scheduleUsedByAnswer(schedule, upstream) || showtimesLookupUsedByAnswer(upstream) || used.has(TOM_ENTERTAINMENT_USED_SIGNAL) || used.has(TOM_PARK_HOURS_USED_SIGNAL)) ids.push("themeparks");
  if (used.has(TOM_ENTERTAINMENT_USED_SIGNAL) && used.has(TOM_QUEUE_TIMES_USED_SIGNAL)) ids.push("queue-times");
  return normalizeAttributions(ids.map((provider) => ({ provider })));
}

/** DEV checks (run manually; returns failing labels). */
export function runDevTomAskAttributionCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const names = (u: unknown, s: TomScheduleContext | null = null) => resolveAskAttributions(s, u).map((a) => a.name).join();
  const sig = (...c: string[]) => ({ answer: "x", context_used: c });

  check("15.3: dwp_entertainment → ThemeParks.wiki only", names(sig(TOM_ENTERTAINMENT_USED_SIGNAL)) === "ThemeParks.wiki");
  check("15.3: dwp_park_hours → ThemeParks.wiki only (no Queue-Times)", names(sig(TOM_PARK_HOURS_USED_SIGNAL)) === "ThemeParks.wiki");
  check("15.3: signal under meta.context_used works the same", names({ meta: { context_used: [TOM_ENTERTAINMENT_USED_SIGNAL] } }) === "ThemeParks.wiki");
  check("15.3: entertainment + dwp_queue_times → ThemeParks.wiki and Queue-Times, each once", names(sig(TOM_ENTERTAINMENT_USED_SIGNAL, TOM_QUEUE_TIMES_USED_SIGNAL, TOM_PARK_HOURS_USED_SIGNAL, TOM_ENTERTAINMENT_USED_SIGNAL)) === "ThemeParks.wiki,Queue-Times");
  check("15.3: dwp_queue_times alone / with park hours never credits Queue-Times", names(sig(TOM_QUEUE_TIMES_USED_SIGNAL)) === "" && names(sig(TOM_QUEUE_TIMES_USED_SIGNAL, TOM_PARK_HOURS_USED_SIGNAL)) === "ThemeParks.wiki");
  check("15.3: registry/official-only signals never attribute (dwp_seasonal_events, dwp_performances, published_schedule)",
    names(sig(TOM_SEASONAL_EVENTS_USED_SIGNAL, TOM_PERFORMANCES_USED_SIGNAL, "published_schedule")) === "" && names(sig(TOM_SEASONAL_EVENTS_USED_SIGNAL, TOM_PERFORMANCES_USED_SIGNAL)) === "");
  check("15.3: official-only signals next to a provider signal credit only the provider ones", names(sig(TOM_PERFORMANCES_USED_SIGNAL, TOM_PARK_HOURS_USED_SIGNAL)) === "ThemeParks.wiki");
  check("15.3: existing signals unchanged — dwp_showtimes_lookup credits ThemeParks; bare 'schedule' without provider-backed context does not", names(sig("dwp_showtimes_lookup")) === "ThemeParks.wiki" && names(sig("schedule")) === "");
  check("15.3: no signal / malformed upstream → none", names({ answer: "x" }) === "" && names(null) === "" && names({ context_used: "dwp_entertainment" }) === "" && names({ meta: "x" }) === "" && names({ context_used: [5, null] }) === "");
  check("15.3: canonical credits come from the registry", resolveAskAttributions(null, sig(TOM_ENTERTAINMENT_USED_SIGNAL, TOM_QUEUE_TIMES_USED_SIGNAL)).every((a) => a.url === getProviderAttribution(a.provider)?.url));
  return failures;
}
