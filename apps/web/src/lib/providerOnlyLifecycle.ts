/**
 * providerOnlyLifecycle.ts — Phase 14.8D lifecycle for PROVIDER-ONLY shows (All Entertainment `source: "provider_only"`).
 * PURE. Same engine family as the 14.5C curated lifecycle (same 21-of-30 threshold, resort-local day-end finality,
 * healthy-feed gate, restore-on-verified-performance) with provider-only specifics:
 *
 *  - Evidence: one row per provider entity × resort-local date in `entertainment_lifecycle_evidence`
 *    (`show_key = provider:{entityId}`), classes active | inactive | dormant | stale | (nothing).
 *    Outages, stale/partial/unhealthy feeds, previous-day payloads, OPERATING-without-times and unreadable
 *    timestamps produce NO row: unknown is never inactivity.
 *  - Ordinary non-performance days never accumulate persistent hiding: a clean inactive day counts only toward the
 *    existing 21 distinct qualifying days in the rolling 30 (after the latest cycle reset), exactly like curated shows.
 *  - STALE-RECORD SUPPRESSION (abandoned records): an entity with no performances, no published showtimes and a provider
 *    `lastUpdated` older than `PROVIDER_ONLY_STALE_RECORD_DAYS` is class `stale` for that day (stored `silent` with
 *    basis `stale_record`). Stale days NEVER count toward the 21-of-30 (a repeated stale timestamp cannot manufacture
 *    qualifying inactive days); they have their own conservative rule: ≥ `PROVIDER_ONLY_STALE_MIN_DAYS` distinct FINAL
 *    stale days in the rolling window after the cycle reset, with no verified performance in between, hides the record.
 *    A fresh provider touch (lastUpdated within the limit) ends staleness the same day.
 *  - Restore: a verified current performance (class `active`) newer than the cycle reset un-hides at once and resets the
 *    cycle (old evidence can never re-hide). The pages also un-hide immediately when their own response shows a performance.
 *  - Routine hides/restores are NOT audit events or findings (see providerDiscovery for mapping re-evaluation).
 * No catalog edit, no registry effect, no curated/seasonal/legacy interaction.
 */

import type { ParkId } from "@disney-wait-planner/shared";
import {
  LIFECYCLE_MIN_INACTIVE_DAYS,
  LIFECYCLE_WINDOW_DAYS,
  classifyShowDay,
  type ParkObservationHealth,
  type ShowDayObservation,
} from "./entertainmentLifecycleDetector";
import type { EntertainmentShowtimeEntry } from "./entertainmentShowtimes";
import { addDaysToLocalDate } from "./resortTime";

/** Provider `lastUpdated` older than this (days) marks the record stale for that day. */
export const PROVIDER_ONLY_STALE_RECORD_DAYS = 14;
/** Distinct final stale days (rolling window, after the cycle reset) that hide an abandoned record. */
export const PROVIDER_ONLY_STALE_MIN_DAYS = 7;
export const PROVIDER_ONLY_STALE_BASIS = "stale_record";

export const providerOnlyShowKey = (entityId: string): string => `provider:${entityId.toLowerCase()}`;
export const isProviderOnlyShowKey = (k: string): boolean => k.startsWith("provider:");

/**
 * One day's observation for a provider-only entry, or null (nothing is recorded: unknown). `health` must come from the
 * park-level gate (`assessParkHealth`); `payloadCurrent` = fetched on today's resort-local day and not stale-if-error.
 */
export function observeProviderOnlyDay(args: {
  parkId: ParkId;
  entityId: string;
  name: string;
  entry: EntertainmentShowtimeEntry;
  localDate: string;
  health: ParkObservationHealth;
  payloadCurrent: boolean;
  dayEnd: boolean;
  instant: Date;
}): ShowDayObservation | null {
  const { entry, health } = args;
  if (!args.payloadCurrent) return null;
  const base = { parkId: args.parkId, showKey: providerOnlyShowKey(args.entityId), showName: args.name, localDate: args.localDate, source: "live" as const };
  const o = classifyShowDay(entry, base, health, args.dayEnd);
  if (o.dayClass === "active") return o;
  // Negative evidence needs a healthy, complete feed: unhealthy coverage or a partial feed (entities discarded by validation) records nothing,
  // but a verified performance (above) is always accepted so restoration and the cycle reset never depend on park-wide coverage.
  if (!health.healthy || health.absenceReliable === false) return null;
  const ref = entry.provider.find((r) => r.entityId.toLowerCase() === args.entityId.toLowerCase());
  if (!ref || !ref.present) return null; // not in the feed: nothing to observe (and nothing to show)
  const updatedMs = ref.lastUpdated ? Date.parse(ref.lastUpdated) : NaN;
  if (Number.isNaN(updatedMs)) return null; // freshness unknowable: never negative evidence
  const ageDays = (args.instant.getTime() - updatedMs) / 86_400_000;
  const quiet = ref.rawShowtimeCount === 0 && ref.droppedShowtimeCount === 0 && ref.unrecognizedShowtimeCount === 0;
  if (ageDays >= PROVIDER_ONLY_STALE_RECORD_DAYS) {
    if (!quiet || entry.performances.length > 0) return null;
    return { ...base, dayClass: "silent", basis: PROVIDER_ONLY_STALE_BASIS, performanceCount: 0, final: args.dayEnd, limitations: [`provider record last updated ${Math.floor(ageDays)} days ago with no published showtimes; stale days never count toward the 21-of-30 rule`, ...(args.dayEnd ? [] : ["observed before the resort-local end-of-day window: provisional, never counted"])] };
  }
  // Fresh record: only verified negative classes count; ambiguous/silent/unknown record nothing.
  return o.dayClass === "inactive" || o.dayClass === "dormant" ? o : null;
}

export interface ProviderOnlyState {
  status: "visible" | "hidden";
  cycleResetDate: string | null;
  lastActiveDate: string | null;
  hiddenLocalDate: string | null;
  hideCount: number;
  restoreCount: number;
  /** Why the record is hidden (null while visible). */
  reason: "inactive" | "stale_record" | null;
}

export const EMPTY_PROVIDER_ONLY_STATE: ProviderOnlyState = { status: "visible", cycleResetDate: null, lastActiveDate: null, hiddenLocalDate: null, hideCount: 0, restoreCount: 0, reason: null };

export interface ProviderOnlyObservation { localDate: string; dayClass: "active" | "inactive" | "dormant" | "silent" | "unknown"; basis?: string | null; final?: boolean }

export interface ProviderOnlyEvaluation {
  state: ProviderOnlyState;
  inactiveDays: number;
  staleDays: number;
  /** "hide" | "restore" transitions this evaluation made (never audit events). */
  transition: "hide" | "restore" | null;
  changed: boolean;
}

const RANK: Record<string, number> = { unknown: 0, silent: 1, dormant: 2, inactive: 3, active: 4 };

export function evaluateProviderOnlyLifecycle(input: { today: string; observations: ReadonlyArray<ProviderOnlyObservation>; state: ProviderOnlyState | null }): ProviderOnlyEvaluation {
  const prev = input.state ?? EMPTY_PROVIDER_ONLY_STATE;
  const next: ProviderOnlyState = { ...prev };
  const windowStart = addDaysToLocalDate(input.today, -(LIFECYCLE_WINDOW_DAYS - 1)) ?? input.today;
  const best = new Map<string, { cls: string; stale: boolean; final: boolean }>();
  for (const o of input.observations) {
    if (o.localDate > input.today) continue;
    const final = o.final !== false;
    const cur = best.get(o.localDate);
    const better = !cur || (o.dayClass === "active" && cur.cls !== "active") ||
      (cur.cls !== "active" && ((final && !cur.final) || (final === cur.final && RANK[o.dayClass] > RANK[cur.cls])));
    if (better) best.set(o.localDate, { cls: o.dayClass, stale: o.dayClass === "silent" && o.basis === PROVIDER_ONLY_STALE_BASIS, final: o.dayClass === "active" ? true : final });
  }
  let lastActive = prev.lastActiveDate;
  for (const [d, v] of best) if (v.cls === "active" && (!lastActive || d > lastActive)) lastActive = d;
  next.lastActiveDate = lastActive;
  const newActive = lastActive !== null && (prev.cycleResetDate === null || lastActive > prev.cycleResetDate);
  const after = (match: (v: { cls: string; stale: boolean; final: boolean }) => boolean): string[] => {
    const out: string[] = [];
    for (const [d, v] of best) if (v.final && match(v) && d >= windowStart && (!next.cycleResetDate || d > next.cycleResetDate)) out.push(d);
    return out;
  };
  let transition: ProviderOnlyEvaluation["transition"] = null;
  if (newActive && lastActive) {
    if (prev.status === "hidden") { next.status = "visible"; next.restoreCount = prev.restoreCount + 1; next.reason = null; next.hiddenLocalDate = null; transition = "restore"; }
    next.cycleResetDate = lastActive;
  }
  const inactive = after((v) => v.cls === "inactive" || v.cls === "dormant");
  const stale = after((v) => v.stale);
  if (next.status === "visible") {
    if (inactive.length >= LIFECYCLE_MIN_INACTIVE_DAYS) { next.status = "hidden"; next.reason = "inactive"; next.hiddenLocalDate = input.today; next.hideCount = prev.hideCount + 1; transition = "hide"; }
    else if (stale.length >= PROVIDER_ONLY_STALE_MIN_DAYS) { next.status = "hidden"; next.reason = "stale_record"; next.hiddenLocalDate = input.today; next.hideCount = prev.hideCount + 1; transition = "hide"; }
  }
  return { state: next, inactiveDays: inactive.length, staleDays: stale.length, transition, changed: JSON.stringify(next) !== JSON.stringify(prev) };
}

/** Provider-only entity ids to hide: persisted hidden ids minus entities with a verified performance in the SAME response. */
export function getProviderOnlyHiddenIds(hidden: readonly string[] | null | undefined, performingIds?: ReadonlySet<string> | null): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(hidden)) return out; // unknown → nothing hidden (fail open)
  for (const id of hidden) if (typeof id === "string" && !performingIds?.has(id.toLowerCase())) out.add(id.toLowerCase());
  return out;
}

/** All Entertainment: drop persisted-hidden PROVIDER-ONLY entries (curated entries are never touched here). */
export function filterProviderOnlyHiddenEntries<T extends { source: string; showtime: { provider: ReadonlyArray<{ entityId: string }>; performances: unknown[] } }>(entries: readonly T[], hidden: readonly string[] | null | undefined): T[] {
  if (!Array.isArray(hidden) || hidden.length === 0) return entries.slice();
  const performing = new Set<string>();
  for (const e of entries) if (e.source === "provider_only" && e.showtime.performances.length > 0) for (const r of e.showtime.provider) performing.add(r.entityId.toLowerCase());
  const ids = getProviderOnlyHiddenIds(hidden, performing);
  if (ids.size === 0) return entries.slice();
  return entries.filter((e) => !(e.source === "provider_only" && e.showtime.provider.some((r) => ids.has(r.entityId.toLowerCase()))));
}
