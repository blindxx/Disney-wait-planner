/**
 * catalogLifecycleDetector.ts — Phase 14.8A pure rules for the cross-catalog lifecycle monitor
 * (Attractions + Dining). No I/O. PROVISIONAL AUDIT FINDINGS ONLY: nothing here hides, retires, removes or edits
 * a catalog entry, and Entertainment (entertainmentLifecycle*.ts) is untouched.
 *
 * Evidence (one canonical catalog item × one resort-local date), `CatalogDayClass`:
 *  - operating     any mapped ref OPERATING. Always final; it wins over every negative class.
 *  - down          provider DOWN (and nothing operating): temporary breakdown. Never counts toward closure.
 *  - closed        every mapped ref CLOSED/REFURBISHMENT while the park is verifiably open and no maintained
 *                  planned closure explains it ("unexplained").
 *  - known_closure the same observation while `plannedClosures.ts` enforces a closure for that date
 *                  (isClosureStatusEnforced — the single source). Suppresses closure flags, never monitoring: an
 *                  OPERATING observation during a planned closure is still `operating` and recorded as a conflict
 *                  (early-reopening evidence for 14.8B).
 *  - silent        every mapped ref absent from a fresh, healthy, nothing-discarded live payload while the park
 *                  is open (provider silence ≠ closure).
 *  - unknown       everything else: failed/stale/partial/previous-day payloads, park not open (night / closed
 *                  park), missing status, partly absent multi-station refs, unmapped/unsupported items.
 * Negative classes (closed/known_closure/silent) are FINAL only when observed in the resort-local window
 * [15:00, 24:00) with the park open (`isCatalogFinalWindow`), so a morning breakdown or late opening never counts;
 * a later operating observation replaces them. Missing days are simply absent: absence never counts as closure.
 *
 * Findings (conservative; Entertainment's 21-of-30 auto-hide is deliberately NOT reused — nothing here hides):
 *  - sustained_closure     ≥ 14 final `closed` days in the last 21, none followed by an operating day, still
 *                          ongoing (latest closed day within 3 days). `known_closure` days never count, so a
 *                          refurbishment past its maintained end date starts counting as unexplained.
 *  - possible_discontinued ≥ 45 final `closed` days in the last 60 (same continuity rule), OR ≥ 30 final
 *                          `silent` days in the last 45 (no operating day since the first).
 *  - provider_silence      ≥ 10 final `silent` days in the last 30 and the latest day is not operating.
 *  - identity_drift        the same provider-drift kind on ≥ 2 distinct dates in the last 7 (entity missing /
 *                          type or parent changed). Attractions AND Dining; reliable `/children` only.
 * Recovery (provisional finding → resolved, with evidence): closure/silence types need ≥ 2 distinct operating
 * days after the finding's last confirmation; identity drift needs ≥ 2 reliable clean identity checks after its
 * last drift day. Dining has no closure evidence (sparse provider coverage; missing hours/reservations prove
 * nothing) — identity drift only. Findings are single-provider evidence (`independentConfirmation: false`):
 * ThemeParks.wiki and Queue-Times are correlated upstream and never confirm each other.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { PLANNED_CLOSURES, isClosureStatusEnforced, normalizeAttractionName, type ClosureEntry } from "./plannedClosures";
import { resortLocalHour } from "./entertainmentLifecycleDetector";
import { evaluateRefurbishment, isRefurbishmentFindingType } from "./refurbishmentIntelligence";
import { addDaysToLocalDate, getResortLocalDate } from "./resortTime";
import type { CatalogDriftFinding, MappedCatalogItem } from "./themeParksCatalogMapping";
import type { ThemeParksLive, ThemeParksResult } from "./themeParksApi";

// ============================================
// THRESHOLDS
// ============================================

export const CATALOG_RETENTION_DAYS = 90;
/** Resort-local hour from which a NEGATIVE observation may be final (park must also be open). */
export const CATALOG_FINAL_FROM_HOUR = 15;
export const CLOSURE_MIN_DAYS = 14;
export const CLOSURE_WINDOW_DAYS = 21;
export const CLOSURE_ONGOING_WITHIN_DAYS = 3;
export const DISCONTINUED_CLOSED_MIN_DAYS = 45;
export const DISCONTINUED_CLOSED_WINDOW_DAYS = 60;
export const DISCONTINUED_SILENT_MIN_DAYS = 30;
export const DISCONTINUED_SILENT_WINDOW_DAYS = 45;
export const SILENCE_MIN_DAYS = 10;
export const SILENCE_WINDOW_DAYS = 30;
export const DRIFT_MIN_DATES = 2;
export const DRIFT_WINDOW_DAYS = 7;
export const RECOVERY_MIN_DAYS = 2;
/** Live payload older than this (vs the observation instant) is not "current". */
export const CATALOG_LIVE_MAX_AGE_MS = 15 * 60_000;
/** Park-level health: enough provider attractions, with status, and at least this share operating, to call the park open. */
export const MIN_PARK_ATTRACTIONS = 10;
export const PARK_OPEN_MIN_SHARE = 0.4;

export type CatalogDayClass = "operating" | "down" | "closed" | "known_closure" | "silent" | "unknown";
export const CATALOG_CLASS_RANK: Record<CatalogDayClass, number> = { unknown: 0, silent: 1, known_closure: 2, closed: 3, down: 4, operating: 5 };

export type CatalogFindingType =
  | "sustained_closure" | "possible_discontinued" | "provider_silence" | "identity_drift"
  // Phase 14.8B refurbishment/reopening intelligence (rules in refurbishmentIntelligence.ts)
  | "refurbishment_new" | "refurbishment_extension" | "early_reopening";

/** Audit category of a finding type (Phase 14.8B): lets consumers tell closure, refurbishment, coverage and identity findings apart. */
export type CatalogFindingGroup = "closure_status" | "refurbishment_reopening" | "provider_coverage" | "identity";
export const CATALOG_FINDING_GROUP: Record<CatalogFindingType, CatalogFindingGroup> = {
  sustained_closure: "closure_status", possible_discontinued: "closure_status", provider_silence: "provider_coverage", identity_drift: "identity",
  refurbishment_new: "refurbishment_reopening", refurbishment_extension: "refurbishment_reopening", early_reopening: "refurbishment_reopening",
};

export interface CatalogObservation {
  parkId: ParkId;
  itemKey: string;
  itemName: string;
  category: "attraction" | "dining";
  localDate: string;
  dayClass: CatalogDayClass;
  final: boolean;
  basis: string;
  source: "themeparks";
  limitations: string[];
  drift: { kind: string; detail: string } | null;
  /** A reliable `/children` identity check ran for this item on this date (drift null = clean). */
  identityChecked: boolean;
}

export interface StoredCatalogObservation {
  itemKey: string;
  localDate: string;
  dayClass: CatalogDayClass;
  final: boolean;
  basis: string | null;
  driftKind: string | null;
  identityChecked: boolean;
}

// ============================================
// DAY BOUNDARY / PARK HEALTH
// ============================================

export function isCatalogFinalWindow(resort: ResortId, instant: Date): boolean {
  return resortLocalHour(resort, instant) >= CATALOG_FINAL_FROM_HOUR;
}

export interface CatalogParkHealth {
  /** Fresh, current, non-stale, nothing-discarded payload with enough attractions. */
  healthy: boolean;
  /** healthy AND enough attractions are operating that the park is verifiably open now. */
  parkOpen: boolean;
  limitations: string[];
}

export function assessCatalogParkHealth(live: ThemeParksResult<ThemeParksLive> | null, instant: Date, parkEntityId: string, resort?: ResortId): CatalogParkHealth {
  const limitations: string[] = [];
  if (!live) return { healthy: false, parkOpen: false, limitations: ["live payload unavailable"] };
  if (!live.ok) return { healthy: false, parkOpen: false, limitations: [`provider unavailable (${live.error.kind})`] };
  if (live.meta.origin === "stale") limitations.push("live payload is stale-if-error");
  if (Math.abs(instant.getTime() - live.meta.fetchedAt) > CATALOG_LIVE_MAX_AGE_MS) limitations.push("live payload is not current");
  // A snapshot fetched on the previous resort-local date must never become the new date's evidence.
  if (resort && getResortLocalDate(resort, new Date(live.meta.fetchedAt)) !== getResortLocalDate(resort, instant)) limitations.push("live payload was fetched on a different resort-local day");
  if (live.data.entityId !== parkEntityId) limitations.push("live payload is for a different park");
  if (live.data.droppedEntries > 0) limitations.push(`${live.data.droppedEntries} provider records were discarded during validation`);
  const attractions = live.data.entries.filter((e) => e.entityType === "ATTRACTION" && e.status);
  if (attractions.length < MIN_PARK_ATTRACTIONS) limitations.push(`only ${attractions.length} provider attractions with a status (need ${MIN_PARK_ATTRACTIONS})`);
  const healthy = limitations.length === 0;
  const operating = attractions.filter((e) => e.status === "OPERATING").length;
  const parkOpen = healthy && operating / attractions.length >= PARK_OPEN_MIN_SHARE;
  if (healthy && !parkOpen) limitations.push("park not verifiably open (too few attractions operating)");
  return { healthy, parkOpen, limitations };
}

// ============================================
// PLANNED-CLOSURE RECONCILIATION (single source: plannedClosures.ts)
// ============================================

export interface PlannedClosureContext {
  entry: ClosureEntry;
  /** isClosureStatusEnforced for the date — the same predicate live-status enforcement uses. */
  enforced: boolean;
}

export function getPlannedClosureContext(parkId: ParkId, attractionName: string, localDate: string): PlannedClosureContext | null {
  const entry = PLANNED_CLOSURES.get(`${parkId}:${normalizeAttractionName(attractionName)}`);
  if (!entry) return null;
  return { entry, enforced: isClosureStatusEnforced(entry.dateRange, new Date(`${localDate}T12:00:00`), entry.closureType ?? "TEMPORARY") };
}

// ============================================
// OBSERVATION
// ============================================

const CLOSED_STATUSES = new Set(["CLOSED", "REFURBISHMENT"]);

export interface ObserveInput {
  parkId: ParkId;
  resort: ResortId;
  instant: Date;
  /** Mapped items for the park (getMappedCatalogItems). */
  items: MappedCatalogItem[];
  live: ThemeParksResult<ThemeParksLive> | null;
  health: CatalogParkHealth;
  /** Reliable drift findings for the park, or null when the identity check could not run reliably. */
  drift: CatalogDriftFinding[] | null;
  /** Test seam: planned-closure lookup (default: the maintained plannedClosures.ts). */
  plannedClosureFor?: (parkId: ParkId, attractionName: string, localDate: string) => PlannedClosureContext | null;
}

/** Pure: one observation per mapped item. Unmapped/unsupported items never produce any (nothing is inferred). */
export function observeCatalogParkDay(input: ObserveInput): CatalogObservation[] {
  const { parkId, resort, instant, items, live, health } = input;
  const localDate = getResortLocalDate(resort, instant);
  const finalWindow = isCatalogFinalWindow(resort, instant);
  const byId = new Map<string, { status: string | null }>();
  if (live?.ok) for (const e of live.data.entries) byId.set(e.entityId, { status: e.status });
  const driftByItem = new Map<string, CatalogDriftFinding>();
  for (const d of input.drift ?? []) if (!driftByItem.has(d.itemKey)) driftByItem.set(d.itemKey, d);

  const out: CatalogObservation[] = [];
  for (const it of items) {
    const limitations: string[] = [];
    let dayClass: CatalogDayClass = "unknown";
    let basis = "no_closure_evidence";
    let final = true;
    if (it.category === "attraction") {
      limitations.push(...health.limitations);
      if (health.healthy) {
        const present = it.provider.map((r) => byId.get(r.entityId)).filter((x): x is { status: string | null } => !!x);
        const allPresent = present.length === it.provider.length;
        const statuses = present.map((p) => p.status);
        const planned = (input.plannedClosureFor ?? getPlannedClosureContext)(parkId, it.name, localDate);
        if (statuses.includes("OPERATING")) {
          dayClass = "operating";
          basis = planned?.enforced ? "operating_during_planned_closure" : "operating";
        } else if (!health.parkOpen) {
          basis = "park_not_open";
        } else if (present.length === 0) {
          dayClass = "silent"; basis = "absent_from_healthy_feed"; final = finalWindow;
        } else if (!allPresent) {
          basis = "partial_station_coverage"; limitations.push("some mapped station entities are absent from the live payload");
        } else if (statuses.every((s) => s !== null && CLOSED_STATUSES.has(s))) {
          if (planned?.enforced) { dayClass = "known_closure"; basis = "planned_closure"; }
          else { dayClass = "closed"; basis = statuses.includes("REFURBISHMENT") ? "provider_refurbishment_unplanned" : "provider_closed"; }
          final = finalWindow;
        } else if (statuses.includes("DOWN")) {
          dayClass = "down"; basis = "provider_down";
        } else {
          basis = "status_missing_or_unrecognized";
        }
        if (final === false && dayClass !== "unknown") limitations.push("negative observation made before the resort-local final window; provisional");
      }
    } else {
      limitations.push("dining is monitored for provider identity only; provider restaurant status is not closure evidence");
    }
    // `unknown` carries no evidence: never final, so it can never replace a stored (even provisional) observation.
    if (dayClass === "unknown") final = false;
    const drift = driftByItem.get(it.itemKey);
    out.push({
      parkId, itemKey: it.itemKey, itemName: it.name, category: it.category, localDate, dayClass, final, basis, source: "themeparks",
      limitations, drift: drift ? { kind: drift.kind, detail: drift.detail } : null, identityChecked: input.drift !== null,
    });
  }
  return out;
}

// ============================================
// EVALUATION
// ============================================

export interface OpenFindingRef { firstDetectedDate: string; lastConfirmedDate: string }

export interface DetectedFinding {
  type: CatalogFindingType;
  evidence: Record<string, unknown>;
  limitations: string[];
}

export interface CatalogEvaluation {
  /** Conditions currently met (open new / refresh last_confirmed_date). */
  confirm: DetectedFinding[];
  /** Open findings whose recovery condition is met. */
  resolve: Array<{ type: CatalogFindingType; evidence: Record<string, unknown> }>;
  /** Refurbishment signals deliberately not raised (isolated / contradictory / permanent precedence). Never persisted. */
  held: string[];
}

const SINGLE_PROVIDER_LIMITATIONS = [
  "single-provider evidence (ThemeParks.wiki); ThemeParks.wiki and Queue-Times are correlated upstream and not independent confirmation",
  "provisional audit finding: no catalog entry is hidden, retired, removed or edited automatically",
];

function windowStart(today: string, days: number): string {
  return addDaysToLocalDate(today, -(days - 1)) ?? today;
}

function finalDates(obs: StoredCatalogObservation[], cls: CatalogDayClass, from: string, to: string): string[] {
  return obs.filter((o) => o.dayClass === cls && o.final && o.localDate >= from && o.localDate <= to).map((o) => o.localDate).sort();
}

/**
 * Dates (ascending) of final `cls` days in the window that belong to the CURRENT episode: only days after the latest
 * operating day count, so an earlier episode (before a reopening) can neither inflate nor suppress a new one.
 * `interrupted` is kept for callers and is always false now that interrupted evidence is excluded instead.
 */
function continuousDates(obs: StoredCatalogObservation[], cls: CatalogDayClass, today: string, windowDays: number): { dates: string[]; interrupted: boolean } {
  const from = windowStart(today, windowDays);
  const lastOperating = obs.filter((o) => o.dayClass === "operating" && o.localDate >= from && o.localDate <= today).map((o) => o.localDate).sort().pop() ?? "";
  const dates = finalDates(obs, cls, from, today).filter((d) => d > lastOperating);
  return { dates, interrupted: false };
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function evaluateCatalogItem(input: {
  today: string;
  category: "attraction" | "dining";
  observations: StoredCatalogObservation[];
  open: ReadonlyMap<CatalogFindingType, OpenFindingRef>;
  plannedClosure?: PlannedClosureContext | null;
}): CatalogEvaluation {
  const { today, category, observations, open } = input;
  const confirm: DetectedFinding[] = [];
  const met = new Set<CatalogFindingType>();
  const planned = input.plannedClosure ? {
    dateRange: input.plannedClosure.entry.dateRange ?? null, closureType: input.plannedClosure.entry.closureType ?? "TEMPORARY", enforcedToday: input.plannedClosure.enforced,
  } : null;
  const knownClosureDays = observations.filter((o) => o.dayClass === "known_closure" && o.final && o.localDate >= windowStart(today, CATALOG_RETENTION_DAYS)).length;

  if (category === "attraction") {
    // A maintained planned closure that is enforced today explains the closure: no closure confirmation or refresh
    // (observations are still recorded as known_closure, so monitoring continues).
    const explainedToday = input.plannedClosure?.enforced === true;
    const c = continuousDates(observations, "closed", today, CLOSURE_WINDOW_DAYS);
    const lastClosed = c.dates[c.dates.length - 1];
    if (!explainedToday && !c.interrupted && c.dates.length >= CLOSURE_MIN_DAYS && lastClosed && daysBetween(lastClosed, today) <= CLOSURE_ONGOING_WITHIN_DAYS) {
      met.add("sustained_closure");
      confirm.push({ type: "sustained_closure", evidence: {
        closedFinalDays: c.dates.length, windowDays: CLOSURE_WINDOW_DAYS, firstClosedDate: c.dates[0], lastClosedDate: lastClosed,
        unexplainedBy: "plannedClosures.ts", plannedClosure: planned, knownClosureDaysInRetention: knownClosureDays,
        note: planned && !planned.enforcedToday ? "a maintained planned closure exists but no longer covers these dates (overdue/ended)" : "no maintained planned closure covers these dates",
      }, limitations: [...SINGLE_PROVIDER_LIMITATIONS, "down/known-closure/unknown days are excluded; only final closed days count"] });
    }
    const d = continuousDates(observations, "closed", today, DISCONTINUED_CLOSED_WINDOW_DAYS);
    const s = continuousDates(observations, "silent", today, DISCONTINUED_SILENT_WINDOW_DAYS);
    const lastD = d.dates[d.dates.length - 1];
    const lastS = s.dates[s.dates.length - 1];
    const closedLong = !d.interrupted && d.dates.length >= DISCONTINUED_CLOSED_MIN_DAYS && !!lastD && daysBetween(lastD, today) <= CLOSURE_ONGOING_WITHIN_DAYS;
    const silentLong = !s.interrupted && s.dates.length >= DISCONTINUED_SILENT_MIN_DAYS && !!lastS && daysBetween(lastS, today) <= CLOSURE_ONGOING_WITHIN_DAYS;
    if ((closedLong && !explainedToday) || silentLong) {
      met.add("possible_discontinued");
      confirm.push({ type: "possible_discontinued", evidence: closedLong && !explainedToday
        ? { basis: "sustained_unexplained_closure", closedFinalDays: d.dates.length, windowDays: DISCONTINUED_CLOSED_WINDOW_DAYS, firstDate: d.dates[0], lastDate: lastD, plannedClosure: planned }
        : { basis: "sustained_provider_silence", silentFinalDays: s.dates.length, windowDays: DISCONTINUED_SILENT_WINDOW_DAYS, firstDate: s.dates[0], lastDate: lastS },
      limitations: [...SINGLE_PROVIDER_LIMITATIONS, "a possible discontinuation is a review prompt, never confirmation; an official announcement is required before any catalog change"] });
    }
    const q = continuousDates(observations, "silent", today, SILENCE_WINDOW_DAYS);
    // Only silence newer than the latest operating day counts: a recovered episode cannot reopen from its own history.
    const lastOperating = observations.filter((o) => o.dayClass === "operating" && o.localDate <= today).map((o) => o.localDate).sort().pop() ?? "";
    const freshSilence = q.dates.filter((d) => d > lastOperating);
    if (freshSilence.length >= SILENCE_MIN_DAYS) {
      met.add("provider_silence");
      confirm.push({ type: "provider_silence", evidence: { silentFinalDays: freshSilence.length, windowDays: SILENCE_WINDOW_DAYS, firstDate: freshSilence[0], lastDate: freshSilence[freshSilence.length - 1] },
        limitations: [...SINGLE_PROVIDER_LIMITATIONS, "provider silence alone is not closure evidence"] });
    }
  }

  // identity drift (attractions and dining)
  const driftFrom = windowStart(today, DRIFT_WINDOW_DAYS);
  const driftRows = observations.filter((o) => o.driftKind && o.localDate >= driftFrom && o.localDate <= today);
  const byKind = new Map<string, string[]>();
  for (const r of driftRows) byKind.set(r.driftKind as string, [...(byKind.get(r.driftKind as string) ?? []), r.localDate]);
  for (const [kind, dates] of byKind) {
    const distinct = [...new Set(dates)].sort();
    const lastDriftDate = distinct[distinct.length - 1];
    const cleanSince = new Set(observations.filter((o) => o.identityChecked && !o.driftKind && o.localDate > lastDriftDate && o.localDate <= today).map((o) => o.localDate)).size;
    // Identity re-confirmed ≥ 2 times after the last drift sighting: the drift has recovered (not re-flagged from the window).
    if (distinct.length >= DRIFT_MIN_DATES && cleanSince < RECOVERY_MIN_DAYS && !met.has("identity_drift")) {
      met.add("identity_drift");
      confirm.push({ type: "identity_drift", evidence: { driftKind: kind, dates: distinct, windowDays: DRIFT_WINDOW_DAYS },
        limitations: [...SINGLE_PROVIDER_LIMITATIONS, "provider name changes alone (seasonal renames) are not drift; identity only (entity missing / type / parent)"] });
    }
  }

  // Phase 14.8B refurbishment/reopening findings (attractions only; own recovery rules)
  const resolve: CatalogEvaluation["resolve"] = [];
  const held: string[] = [];
  if (category === "attraction") {
    const r = evaluateRefurbishment({ today, observations, open, plannedClosure: input.plannedClosure });
    for (const f of r.confirm) { met.add(f.type); confirm.push(f); }
    resolve.push(...r.resolve);
    held.push(...r.held);
  }

  // recovery for open findings whose condition is no longer met
  for (const [type, ref] of open) {
    if (met.has(type) || isRefurbishmentFindingType(type)) continue;
    if (type === "identity_drift") {
      const lastDrift = observations.filter((o) => o.driftKind).map((o) => o.localDate).sort().pop() ?? ref.lastConfirmedDate;
      const clean = [...new Set(observations.filter((o) => o.identityChecked && !o.driftKind && o.localDate > lastDrift && o.localDate <= today).map((o) => o.localDate))].sort();
      if (clean.length >= RECOVERY_MIN_DAYS) resolve.push({ type, evidence: { recovery: "identity_confirmed_again", cleanChecks: clean.length, firstCleanDate: clean[0], lastCleanDate: clean[clean.length - 1] } });
    } else {
      const since = ref.lastConfirmedDate;
      const op = [...new Set(observations.filter((o) => o.dayClass === "operating" && o.localDate > since && o.localDate <= today).map((o) => o.localDate))].sort();
      if (op.length >= RECOVERY_MIN_DAYS) resolve.push({ type, evidence: { recovery: "operating_again", operatingDays: op.length, firstOperatingDate: op[0], lastOperatingDate: op[op.length - 1], afterConfirmedDate: since } });
    }
  }
  return { confirm, resolve, held };
}
