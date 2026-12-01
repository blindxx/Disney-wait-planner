/**
 * refurbishmentIntelligence.ts — Phase 14.8B refurbishment / reopening intelligence. Pure, no I/O.
 *
 * `plannedClosures.ts` stays the ONLY maintained closure authority. Nothing here edits it, invents a reopening
 * date, or hides/retires a catalog entry. Two independent halves:
 *
 * 1. DISPLAY (guest-facing, request path; consumed by liveWaitApi.ts) — `resolveClosureDisplay`.
 *    For an entry whose closure is status-ENFORCED (isClosureStatusEnforced, unchanged):
 *      - PERMANENT            → always CLOSED ("Closed"); NEVER overridden, never labelled "Refurbishment".
 *      - TEMPORARY            → CLOSED labelled "Refurbishment" (maintained evidence), unless FRESH verified operating
 *                               evidence exists: Queue-Times is_open === true AND wait > 0 AND a parseable
 *                               `last_updated` no older than EARLY_REOPEN_LIVE_MAX_AGE_MS (and not in the future).
 *                               That falls through to live status for the response only; the record is never touched.
 *    Stale, missing-timestamp, mock/fallback (no live row), wait-0 or is_open-without-wait rows never count: one
 *    snapshot cannot "confirm" a reopening. Not enforced (upcoming / TEMPORARY past end) → live status as before.
 *
 * 2. AUDIT (monitor, provisional findings only; consumed by catalogLifecycleDetector.evaluateCatalogItem) —
 *    `evaluateRefurbishment`, over stored ThemeParks evidence (single provider; never independent confirmation):
 *      - refurbishment_new        provider REFURBISHMENT on ≥ 7 final days in 14 with NO maintained record.
 *      - refurbishment_extension  maintained TEMPORARY record whose end date has PASSED while the provider still
 *                                 reports it closed on ≥ 2 distinct final days after that end date (overdue reopening).
 *      - early_reopening          maintained TEMPORARY record still enforced, provider OPERATING on ≥ 2 distinct final
 *                                 days within 7 (latest within 2 days) with no later closed observation. A single
 *                                 day is isolated, a later closed/known_closure day is contradictory → held, no finding.
 *    Known (enforced) refurbishments never raise new/extension flags (their days are `known_closure`). PERMANENT
 *    records never raise early_reopening (permanent precedence). Findings state facts and dates the evidence shows
 *    and always `reopeningDate: null`: no provider publishes one and none is invented.
 */

import type { ClosureEntry } from "./plannedClosures";
import { isClosureStatusEnforced, parseClosureDateRange } from "./plannedClosures";
import { addDaysToLocalDate } from "./resortTime";
import type { CatalogFindingType, OpenFindingRef, PlannedClosureContext, StoredCatalogObservation } from "./catalogLifecycleDetector";

// ============================================
// 1. DISPLAY
// ============================================

export const EARLY_REOPEN_LIVE_MAX_AGE_MS = 20 * 60_000;
export const EARLY_REOPEN_FUTURE_SKEW_MS = 5 * 60_000;
export const REFURBISHMENT_LABEL = "Refurbishment";

export interface LiveOperatingSignal {
  is_open?: boolean;
  wait_time?: number | null;
  last_updated?: string | null;
}

/** Fresh, verified operating evidence: open, positive wait, and a current provider timestamp. */
export function isFreshOperatingSignal(live: LiveOperatingSignal | undefined, now: Date): boolean {
  if (!live || live.is_open !== true) return false;
  if (typeof live.wait_time !== "number" || !(live.wait_time > 0)) return false;
  const t = typeof live.last_updated === "string" ? Date.parse(live.last_updated) : NaN;
  if (Number.isNaN(t)) return false;
  const age = now.getTime() - t;
  return age <= EARLY_REOPEN_LIVE_MAX_AGE_MS && age >= -EARLY_REOPEN_FUTURE_SKEW_MS;
}

export type ClosureDisplay =
  | { kind: "not_enforced" }
  | { kind: "permanent_closed" }
  | { kind: "refurbishment" }
  | { kind: "early_reopening" };

export function resolveClosureDisplay(
  entry: Pick<ClosureEntry, "dateRange" | "closureType"> | undefined,
  now: Date,
  live: LiveOperatingSignal | undefined,
): ClosureDisplay {
  if (!entry) return { kind: "not_enforced" };
  const type = entry.closureType ?? "TEMPORARY";
  if (!isClosureStatusEnforced(entry.dateRange, now, type)) return { kind: "not_enforced" };
  if (type === "PERMANENT") return { kind: "permanent_closed" };
  return isFreshOperatingSignal(live, now) ? { kind: "early_reopening" } : { kind: "refurbishment" };
}

// ============================================
// 2. AUDIT
// ============================================

export type RefurbishmentFindingType = "refurbishment_new" | "refurbishment_extension" | "early_reopening";
export const REFURBISHMENT_FINDING_TYPES: readonly RefurbishmentFindingType[] = ["refurbishment_new", "refurbishment_extension", "early_reopening"];
export const isRefurbishmentFindingType = (t: string): t is RefurbishmentFindingType => (REFURBISHMENT_FINDING_TYPES as readonly string[]).includes(t);

export const REFURB_NEW_MIN_DAYS = 7;
export const REFURB_NEW_WINDOW_DAYS = 14;
export const REFURB_ONGOING_WITHIN_DAYS = 3;
export const EXTENSION_MIN_DAYS = 2;
export const EARLY_REOPEN_MIN_DAYS = 2;
export const EARLY_REOPEN_WINDOW_DAYS = 7;
export const EARLY_REOPEN_LATEST_WITHIN_DAYS = 2;
export const REFURB_RECOVERY_MIN_DAYS = 2;

const PROVISIONAL_LIMITATIONS = [
  "single-provider evidence (ThemeParks.wiki); ThemeParks.wiki and Queue-Times are correlated upstream and not independent confirmation",
  "provisional audit finding: plannedClosures.ts is never edited automatically and no catalog entry is hidden or retired",
  "no provider publishes a reopening date; none is inferred",
];

export interface RefurbishmentFinding {
  type: RefurbishmentFindingType;
  evidence: Record<string, unknown>;
  limitations: string[];
}

export interface RefurbishmentEvaluation {
  confirm: RefurbishmentFinding[];
  resolve: Array<{ type: RefurbishmentFindingType; evidence: Record<string, unknown> }>;
  /** Signals deliberately NOT raised (isolated / contradictory / permanent precedence). Never persisted. */
  held: string[];
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
const windowStart = (today: string, days: number): string => addDaysToLocalDate(today, -(days - 1)) ?? today;
const distinct = (xs: string[]): string[] => [...new Set(xs)].sort();
const lastOf = (xs: string[]): string => xs[xs.length - 1] ?? "";

export function evaluateRefurbishment(input: {
  today: string;
  observations: StoredCatalogObservation[];
  open: ReadonlyMap<CatalogFindingType, OpenFindingRef>;
  plannedClosure: PlannedClosureContext | null | undefined;
}): RefurbishmentEvaluation {
  const { today, observations, open } = input;
  const planned = input.plannedClosure ?? null;
  const closureType = planned?.entry.closureType ?? "TEMPORARY";
  const range = planned?.entry.dateRange ? parseClosureDateRange(planned.entry.dateRange) : null;
  const maintainedEnd = range?.end ?? null;
  const endedTemporary = !!planned && closureType === "TEMPORARY" && !planned.enforced && maintainedEnd !== null && today > maintainedEnd;
  const activeTemporary = !!planned && closureType === "TEMPORARY" && planned.enforced;
  const final = observations.filter((o) => o.final);
  const lastOperating = lastOf(distinct(final.filter((o) => o.dayClass === "operating").map((o) => o.localDate)));
  const plannedSummary = planned ? { dateRange: planned.entry.dateRange ?? null, closureType, enforcedToday: planned.enforced } : null;

  const confirm: RefurbishmentFinding[] = [];
  const met = new Set<RefurbishmentFindingType>();
  const held: string[] = [];

  // --- refurbishment_new: provider REFURBISHMENT, no maintained record at all ---
  if (!planned) {
    const from = windowStart(today, REFURB_NEW_WINDOW_DAYS);
    const days = distinct(final.filter((o) => o.dayClass === "closed" && o.basis === "provider_refurbishment_unplanned" && o.localDate >= from && o.localDate <= today && o.localDate > lastOperating).map((o) => o.localDate));
    if (days.length >= REFURB_NEW_MIN_DAYS && daysBetween(lastOf(days), today) <= REFURB_ONGOING_WITHIN_DAYS) {
      met.add("refurbishment_new");
      confirm.push({ type: "refurbishment_new", evidence: {
        category: "unlisted_refurbishment", providerRefurbishmentFinalDays: days.length, windowDays: REFURB_NEW_WINDOW_DAYS, firstDate: days[0], lastDate: lastOf(days),
        maintainedRecord: false, reopeningDate: null,
        note: "provider reports REFURBISHMENT and plannedClosures.ts has no record; planned-closure maintenance scope (extended/multi-month closures) decides whether to add one",
      }, limitations: PROVISIONAL_LIMITATIONS });
    }
  }

  // --- refurbishment_extension: maintained TEMPORARY end date passed, provider still closed ---
  if (endedTemporary && maintainedEnd) {
    const days = distinct(final.filter((o) => o.dayClass === "closed" && o.localDate > maintainedEnd && o.localDate <= today && o.localDate > lastOperating).map((o) => o.localDate));
    if (days.length >= EXTENSION_MIN_DAYS && daysBetween(lastOf(days), today) <= REFURB_ONGOING_WITHIN_DAYS) {
      met.add("refurbishment_extension");
      confirm.push({ type: "refurbishment_extension", evidence: {
        category: "overdue_reopening", maintainedRecord: plannedSummary, maintainedEnd, daysPastMaintainedEnd: daysBetween(maintainedEnd, today),
        providerClosedFinalDaysAfterEnd: days.length, firstDate: days[0], lastDate: lastOf(days), reopeningDate: null,
        note: "maintained end date has passed and the provider still reports the attraction closed; the maintained record needs a manual review (extension or data error)",
      }, limitations: PROVISIONAL_LIMITATIONS });
    }
  }

  // --- early_reopening: enforced TEMPORARY closure contradicted by repeated provider OPERATING ---
  if (planned && closureType === "PERMANENT" && planned.enforced) {
    const ops = final.filter((o) => o.dayClass === "operating" && o.basis === "operating_during_planned_closure" && o.localDate >= windowStart(today, EARLY_REOPEN_WINDOW_DAYS));
    if (ops.length > 0) held.push("permanent_closure_precedence: operating observations never create an early-reopening finding for a PERMANENT closure");
  }
  if (activeTemporary) {
    const from = windowStart(today, EARLY_REOPEN_WINDOW_DAYS);
    const opDays = distinct(final.filter((o) => o.dayClass === "operating" && o.basis === "operating_during_planned_closure" && o.localDate >= from && o.localDate <= today).map((o) => o.localDate));
    const lastOp = lastOf(opDays);
    const closedAfter = distinct(final.filter((o) => (o.dayClass === "known_closure" || o.dayClass === "closed") && lastOp !== "" && o.localDate > lastOp).map((o) => o.localDate));
    if (opDays.length === 0) {
      // nothing to report
    } else if (closedAfter.length > 0) {
      held.push(`contradictory_provider_observations: closed on ${closedAfter.length} day(s) after the latest operating day ${lastOp}`);
    } else if (opDays.length < EARLY_REOPEN_MIN_DAYS) {
      held.push("isolated_operating_signal: a single operating day is not a verified reopening");
    } else if (daysBetween(lastOp, today) > EARLY_REOPEN_LATEST_WITHIN_DAYS) {
      held.push("stale_operating_signal: latest operating day is too old to confirm a current reopening");
    } else {
      met.add("early_reopening");
      confirm.push({ type: "early_reopening", evidence: {
        category: "early_reopening", maintainedRecord: plannedSummary, maintainedEnd, operatingFinalDays: opDays.length, windowDays: EARLY_REOPEN_WINDOW_DAYS,
        firstOperatingDate: opDays[0], lastOperatingDate: lastOp, daysBeforeMaintainedEnd: maintainedEnd ? daysBetween(today, maintainedEnd) : null, reopeningDate: null,
        note: "provider reports the attraction operating while plannedClosures.ts still enforces a TEMPORARY closure; the record is unchanged and needs a manual review",
      }, limitations: PROVISIONAL_LIMITATIONS });
    }
  }

  // --- recovery of open refurbishment findings ---
  const resolve: RefurbishmentEvaluation["resolve"] = [];
  const operatingSince = (since: string) => distinct(final.filter((o) => o.dayClass === "operating" && o.localDate > since && o.localDate <= today).map((o) => o.localDate));
  const closedSince = (since: string) => distinct(final.filter((o) => (o.dayClass === "known_closure" || o.dayClass === "closed") && o.localDate > since && o.localDate <= today).map((o) => o.localDate));
  for (const [type, ref] of open) {
    if (!isRefurbishmentFindingType(type) || met.has(type)) continue;
    if (type === "refurbishment_new") {
      if (planned) resolve.push({ type, evidence: { recovery: "maintained_record_added", plannedClosure: plannedSummary } });
      else { const op = operatingSince(ref.lastConfirmedDate); if (op.length >= REFURB_RECOVERY_MIN_DAYS) resolve.push({ type, evidence: { recovery: "operating_again", operatingDays: op.length, firstOperatingDate: op[0], lastOperatingDate: lastOf(op) } }); }
    } else if (type === "refurbishment_extension") {
      const op = operatingSince(ref.lastConfirmedDate);
      if (!planned) resolve.push({ type, evidence: { recovery: "maintained_record_removed" } });
      else if (planned.enforced || (maintainedEnd !== null && today <= maintainedEnd)) resolve.push({ type, evidence: { recovery: "maintained_record_updated", plannedClosure: plannedSummary } });
      else if (op.length >= REFURB_RECOVERY_MIN_DAYS) resolve.push({ type, evidence: { recovery: "reopened_after_overdue", operatingDays: op.length, firstOperatingDate: op[0], lastOperatingDate: lastOf(op) } });
    } else {
      const closed = closedSince(ref.lastConfirmedDate);
      if (!activeTemporary) resolve.push({ type, evidence: { recovery: "maintained_closure_no_longer_enforced", plannedClosure: plannedSummary } });
      else if (closed.length >= REFURB_RECOVERY_MIN_DAYS) resolve.push({ type, evidence: { recovery: "closure_observed_again", closedDays: closed.length, firstClosedDate: closed[0], lastClosedDate: lastOf(closed) } });
    }
  }
  return { confirm, resolve, held };
}
