"use client";

/*
Async State Safety Notes
This component coordinates local plan editing with cloud synchronization.
Critical invariants:
• Debounced sync must never write stale state across auth/session transitions.
• Sync scheduling must respect the `initialized`, `syncReady`, and
  `sessionStatus === "authenticated"` gates.
• Pending sync operations must not overwrite newer edits.
• Plan item IDs must remain globally unique even after localStorage
  hydration or cloud plan hydration.
• Hydration ordering (local → cloud) must not cause ID reuse.
Reviewers should carefully check any changes affecting:
- debounce timing
- sync scheduling
- hydration logic
- plan item ID generation
- session/auth state transitions
*/

import { useState, useEffect, useMemo, useRef } from "react";
import {
  buildDayPlanExportPayload,
  buildPlannerBackupPayload,
  parseDayPlanImportPayload,
  parsePlannerBackupFile,
  type DayExportItem,
  type DayPlanImportResult,
  type LightningBackupItem,
  type PlannerBackupPayload,
  type PlannerItemType,
} from "@/lib/plansTransfer";
import {
  mockAttractionWaits,
  type AttractionWait,
  type ParkId,
  type ResortId,
} from "@disney-wait-planner/shared";
import {
  normalizeEditTimeLabel,
  parseLine,
  formatTimeLabel,
  stripTrailingTimeTokens,
} from "@/lib/timeUtils";
import { detectTimeConflicts } from "@/lib/timeConflicts";
import PlannerParkHours from "@/components/PlannerParkHours";
import PlannerPublishedSchedule from "@/components/PlannerPublishedSchedule";
import ThemeParksAttribution from "@/components/ThemeParksAttribution";
import {
  computeCrossDayChecks,
  inferDayPark,
  pickWinningDays,
  pickWinningDayMeta,
  pickWinningDayParks,
  pickWinningItems,
  pruneOrphanedDayRecord,
  shouldApplyPrunedDayRecord,
  reconcilePlannerSnapshot,
  resolveIdentityKey,
  PARK_TO_RESORT,
  PARK_LABELS,
  isValidParkId,
  RIDE_TO_PARK_DLR,
  RIDE_TO_PARK_WDW,
} from "@/lib/crossDayChecks";
import { getWaitBadgeProps, getFallbackStatusLabel } from "@/lib/waitBadge";
import {
  inferPlannerItemType,
  getDiningSuggestions,
  isDiningName,
} from "@/lib/diningSuggestions";
import { partitionEntertainmentSuggestions } from "@/lib/seasonalEntertainment";
import {
  getEntertainmentAvailabilityType,
  isEntertainmentName,
} from "@/lib/entertainmentSuggestions";
import {
  getExperienceSuggestions,
  isExperienceName,
} from "@/lib/experienceSuggestions";
import {
  getPlannerItemMetadata,
  resolvePlannerItemEffectiveType,
  type PlannerItemMetadata,
  type PlannerItemLifecycle,
} from "@/lib/plannerItemMetadata";
import {
  resolveRefurbishmentLine,
  LEGACY_ATTRACTION_WARNING,
} from "@/lib/plannerWarnings";
import { applyMaintainedClosureDisplay, getWaitDatasetForResort, LIVE_ENABLED } from "@/lib/liveWaitApi";
import { expandVariantWaitRows, getVariantSuggestionNames } from "@/lib/attractionVariants";
import {
  normalizeKey,
  ALIASES_DLR,
  ALIASES_WDW,
  lookupWait,
  stripAnnotations,
  tokenize,
  containsWholeWordSequence,
} from "@/lib/plansMatching";
import { AttractionSuggestInput } from "@/components/AttractionSuggestInput";
import { getSettingsDefaults } from "@/lib/settingsDefaults";
import { inferPlansContext } from "@/lib/plansContextInference";
import { resolveAttractionIdentityKey } from "@/lib/legacyAttractions";
import {
  bootstrapProfiles,
  getActiveProfileKeys,
  getActiveProfile,
  getActiveProfileId,
  buildNamespacedKey,
  resolveAccountScopedKey,
  adoptLegacyProfileValueIfSafe,
  PROFILE_NAME_CHANGED_EVENT,
  PROFILES_LIST_KEY,
} from "@/lib/profileStorage";
import { useSession } from "next-auth/react";
import {
  setSyncProfileId,
  setSyncUserId,
  setSyncPlansQualified,
  scheduleSync,
  pullPlanner,
  registerUnloadSync,
  cancelScheduledSync,
  getConfirmedState,
  hasHydrationProvenanceMatch,
  hasSurvivingEditFact,
  evaluateLocalContentWithheld,
  selectPendingOpBatch,
  reconcilePendingOperations,
  commitLocalDomainRaw,
  commitOrdinaryLocalEdit,
  isLocalDomainCommitSuccess,
  commitDomainHydration,
  beginPullContext,
  isPullContextCurrent,
  readLatestDurableValue,
  recordObservedServerRevision,
  STALE_OPERATION_REJECTED_EVENT,
  type StaleOperationRejectedDetail,
  type DomainHydrationCommitResult,
} from "@/lib/syncHelper";
import {
  capturePreFetchDomainSnapshot,
  resolvePostFetchDomainBaseline,
  decideStaleResponseRecovery,
  isExactCloudValue,
  type DomainPreFetchSnapshot,
  type DomainBaselineOutcome,
  type ConfirmedPlannerState,
  type ConfirmedDomainResult,
} from "@/lib/syncPayload";

type PlanItem = {
  id: string;
  name: string;
  timeLabel: string;
  dayId: string; // Phase 8.0
  type: PlannerItemType; // Phase 9.0 — defaults to "attraction"
};

type Mode = "view" | "add" | "edit" | "import" | "edit-day";

// Phase 8.7 — park-sectioned duplicate type
type ParkSection = { parkLabel: string; dayIds: string[] };
type CrossDayDuplicate = {
  identityKey: string;       // canonical key without resort prefix
  displayName: string;
  parkSections: ParkSection[];
  totalDays: number;         // distinct days across all park sections
  hasTimeConflict: boolean;  // same time appears on multiple days for this attraction
  itemType: PlannerItemType; // Phase 9.3.3 — for grouped display (Attractions/Dining/Entertainment/Experience)
};
// Phase 8.7 — lightning vs plan conflict
type LightningPlanConflict = {
  id: string;
  attractionName: string;
  planDayId: string;
  planTime: string;
  lightningTime: string;
};

let nextId = 1;
function makeId() {
  return String(nextId++);
}

/** Advance nextId past any IDs already present in a hydrated item list. */
function reseedNextId(items: { id: string }[]): void {
  const maxId = items.reduce((max, item) => {
    const n = parseInt(item.id, 10);
    return isNaN(n) ? max : Math.max(max, n);
  }, 0);
  if (maxId >= nextId) nextId = maxId + 1;
}

// ===== NAME POLISH HELPERS =====

/**
 * Strip a trailing "(en dash)" debug marker from an activity name, then trim.
 * "Snack / Rest (en dash)" → "Snack / Rest"
 * "Lunch (Plaza Inn)"      → unchanged
 * "Blah (en dash) extra"   → unchanged (not at end)
 */
function stripEnDashSuffix(name: string): string {
  return name.replace(/\s*\(en dash\)$/, "").trim();
}

/**
 * Minimal CSV row splitter that handles double-quoted fields with embedded
 * commas and escaped quotes (""). Returns an array of trimmed cell strings.
 * Malformed input (e.g. unterminated quote) returns whatever was parsed so far.
 */
function parseCSVRow(line: string): string[] {
  const cells: string[] = [];
  let i = 0;
  while (i <= line.length) {
    if (i === line.length) {
      // trailing comma produced an empty last cell — push and stop
      if (cells.length > 0) cells.push("");
      break;
    }
    if (line[i] === '"') {
      // Quoted field
      i++; // skip opening quote
      let cell = "";
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            cell += '"'; // escaped quote
            i += 2;
          } else {
            i++; // skip closing quote
            break;
          }
        } else {
          cell += line[i++];
        }
      }
      cells.push(cell.trim());
      if (line[i] === ",") i++; // skip comma after quoted field
    } else {
      // Unquoted field
      const end = line.indexOf(",", i);
      if (end === -1) {
        cells.push(line.slice(i).trim());
        break;
      } else {
        cells.push(line.slice(i, end).trim());
        i = end + 1;
      }
    }
  }
  return cells;
}

// ===== LOCALSTORAGE PERSISTENCE =====

const STORAGE_KEY = "dwp.myPlans";
const SCHEMA_VERSION = 1;

// Phase 9.3.4 — strip trailing time-like text (e.g. "9pm", "9:00 PM",
// "21:00") from a name before type inference only, so old imported items
// like "Fantasmic 9pm" resolve by their activity name instead of failing
// to match because the time text rode along. Display names and stored
// times are never touched — this is used solely as a lookup key.
function stripTrailingTimeForInference(name: string): string {
  return name
    .replace(/\s*\b\d{1,2}(:\d{2})?\s*(am|pm)\b\s*$/i, "")
    .replace(/\s*\b\d{1,2}:\d{2}\s*$/, "")
    .trim();
}

// EXP.2 — resolving the imported/restored/hydrated type for an item (upgrading
// stale/missing types via name-based inference, trusting an explicit stored
// type, and applying the narrow historical Entertainment→Experience
// reclassification override for Savi's Workshop/Droid Depot/Olaf Draws!) is
// now the single shared resolvePlannerItemEffectiveType() in
// plannerItemMetadata.ts — see its own doc comment for the full precedence.
// The two near-identical local resolvers formerly here (resolveImportedPlannerItemType,
// resolveHydratedPlannerItemType) were removed in favor of that shared resolver.

// Phase 9.0 — ensure every loaded item has a valid type field.
function normalizePlanItem(raw: unknown): PlanItem {
  const r = raw as Record<string, unknown>;
  return {
    id: r.id as string,
    name: r.name as string,
    timeLabel: r.timeLabel as string,
    dayId: r.dayId as string,
    // No resort available at hydration time — mirrors the previous
    // resolveHydratedPlannerItemType's resort-agnostic behavior.
    type: resolvePlannerItemEffectiveType(r.type, r.name as string),
  };
}

function loadFromStorage(key: string = STORAGE_KEY): PlanItem[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // v1 shape: { version: 1, items: [...] }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof parsed.version === "number" &&
      Array.isArray(parsed.items)
    ) {
      if (parsed.version === 1) {
        return (parsed.items as unknown[]).map(normalizePlanItem);
      }
      // Unknown future version — start empty
      return [];
    }
    // v0 shape: raw array (unversioned legacy)
    if (Array.isArray(parsed)) {
      const migrated = { version: SCHEMA_VERSION, items: parsed };
      try {
        localStorage.setItem(key, JSON.stringify(migrated));
      } catch {
        // best-effort migration write — ignore quota errors
      }
      return (parsed as unknown[]).map(normalizePlanItem);
    }
    // Corrupt or unrecognised — start empty
    return [];
  } catch {
    return [];
  }
}

/**
 * SH.2.1 P3 — parses the SAME v1/v0-array plan-item shapes loadFromStorage()
 * recognizes, but from an already-read raw string rather than reading
 * localStorage itself, and WITHOUT loadFromStorage's one-time v0->v1
 * migration write side-effect: irrelevant here, since every edit-fact
 * value (readLatestDurableValue()'s edit-aware source — see
 * loadEffectiveDurablePlanItems() below) is always written by
 * commitLocalDomainRawSync/commitLocalDomainRaw in the current v1 shape,
 * and a stale legacy v0 canonical key would already have been migrated the
 * first time any ordinary loadFromStorage() call touched it.
 */
function parseDurablePlanItemsRaw(raw: string | null): PlanItem[] {
  try {
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof parsed.version === "number" &&
      Array.isArray(parsed.items)
    ) {
      return parsed.version === 1 ? (parsed.items as unknown[]).map(normalizePlanItem) : [];
    }
    if (Array.isArray(parsed)) return (parsed as unknown[]).map(normalizePlanItem);
    return [];
  } catch {
    return [];
  }
}

/**
 * SH.2.1 P3 — THE authority-bearing read for the Plans domain: canonical
 * key value + unresolved local-edit facts → effective durable local value
 * (see resolveEffectiveDurableRaw's own doc in syncPayload.ts for the full
 * rationale and the P1 this closes). Built directly on
 * readLatestDurableValue() (syncHelper.ts) — the SAME primitive
 * buildPayloadFromStorage() already uses for the unload/push path — so
 * this page's pull-lifecycle decisions and the unload/push path now agree
 * on exactly one definition of "current local value" for this domain.
 *
 * Use this — never loadFromStorage() directly — for any sync/conflict
 * decision touching the Plans domain: the pre-fetch frozen snapshot, the
 * post-fetch "current" candidate compared against baseline, and therefore
 * changed-locally/winner-selection itself.
 *
 * SH.2.1 P1 fix (this round, Codex finding #1) — ALSO the correct read for
 * mount-time UI hydration: rendering canonical bytes alone (the previous
 * behavior) could show the user a stale value when an unresolved local-edit
 * fact — left behind by the documented cross-tab hydration race — is
 * actually newer, letting further offline/unauthenticated editing build on
 * top of the wrong base and permanently supersede the fact that should have
 * won. There is exactly one definition of "current local value" now;
 * loadFromStorage() remains correct only for reads that are genuinely
 * canonical-key-scoped and never feed UI state or a sync/conflict decision
 * (the cross-day-duplicate/backup/export helpers elsewhere in this file).
 */
function loadEffectiveDurablePlanItems(key: string): PlanItem[] {
  return parseDurablePlanItemsRaw(readLatestDurableValue(key));
}

// SH.2 architecture (Codex P1, 12th round; primitive replaced 16th round) —
// routes through the shared commitLocalDomainRawSync primitive (see its own
// doc in syncHelper.ts) instead of a bare setItem: this is an ORDINARY
// user-edit writer, so it always wins (never rejected — a live edit is
// always the freshest intent). Codex P1 fix (16th round) — SYNCHRONOUS, not
// fire-and-forget: the old forceCommitLocalDomainRaw() acquired the SAME
// per-key Web Lock pull hydration uses, so if another tab held that lock
// this write could be silently QUEUED behind it — possibly never running at
// all if the page closed first, losing the edit both locally and in the
// cloud (the actual P1 Codex found). commitLocalDomainRawSync() never
// touches any lock; by the time this call returns, the write is already
// durable (or has definitively failed) — see LOCAL-FIRST DURABILITY
// CONTRACT in syncHelper.ts's own doc for the full rationale. Callers that
// DO need CAS-gated, conflict-aware commit (pull hydration) call
// commitLocalDomainRaw directly instead.
//
// SH.4.1a Codex P1 follow-up — routes through commitOrdinaryLocalEdit()
// (syncHelper.ts), a thin wrapper around commitLocalDomainRawSync() that
// ALSO establishes this profile's local-content-owner marker for the
// currently authenticated identity the instant this write durably
// succeeds — see its own doc for the full rationale (this is what closes
// the gap where an authenticated edit made during a failed/offline
// initial pull previously left the owner marker null indefinitely).
//
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` is REQUIRED
// (no default): ownership is stamped only when this call represents a
// genuine user-originated edit, never a mount/effect-driven persistence
// pass over already-hydrated (possibly foreign) bytes — see
// commitOrdinaryLocalEdit's own doc in syncHelper.ts for the full USER-
// ORIGINATED EDIT EVIDENCE rationale. The two callers of this function
// that persist non-user state (the mount effect's own migration self-heal,
// and the generic auto-persist effect when it fires from a hydration-
// driven `items` change rather than a user edit) pass `false`.
function saveToStorage(items: PlanItem[], key: string = STORAGE_KEY, isUserEdit: boolean): void {
  commitOrdinaryLocalEdit(key, JSON.stringify({ version: SCHEMA_VERSION, items }), isUserEdit);
}

// ===== DAY MANAGEMENT (Phase 8.0 / 8.0.1 / 8.0.2) =====

// Phase 8.0.5 — 1-based, no leading zeros: day-1, day-2, day-10 are valid;
// day-0, day-01, day-00 are not.
const VALID_DAY_ID_RE = /^day-([1-9]\d*)$/;

/**
 * Normalize any raw value to a canonical day ID (Phase 8.0.2).
 * - Non-string or empty/whitespace-only → "day-1"
 * - Trimmed value must match ^day-\d+$ or → "day-1"
 * - " day-3 " → "day-3" (trimmed before check)
 * - "banana" / "day-two" / "" → "day-1"
 */
function normalizeDayId(raw: unknown): string {
  if (typeof raw !== "string") return "day-1";
  const trimmed = raw.trim();
  return VALID_DAY_ID_RE.test(trimmed) ? trimmed : "day-1";
}

/**
 * Parse numeric suffix from a canonical day ID.
 * Uses VALID_DAY_ID_RE (^day-([1-9]\d*)$) so non-canonical values like
 * day-0 / day-01 return Infinity and sort after all valid day IDs.
 */
function parseDayNum(id: string): number {
  const m = VALID_DAY_ID_RE.exec(id);
  return m ? parseInt(m[1], 10) : Infinity;
}

/**
 * Sort comparator: canonical day IDs order by numeric suffix.
 * Uses direct comparison (not subtraction) so Infinity - Infinity = NaN
 * can never occur. Malformed values sort after all valid day IDs.
 */
function daySort(a: string, b: string): number {
  const aNum = parseDayNum(a);
  const bNum = parseDayNum(b);
  if (aNum === bNum) return a < b ? -1 : a > b ? 1 : 0;
  return aNum < bNum ? -1 : 1;
}

/**
 * Normalize dayId on every item.
 * Handles missing, empty, or non-string dayId values (Phase 8.0.1).
 * Returns the same array reference when no normalization is needed (idempotent).
 */
function migrateDayIds(items: PlanItem[]): PlanItem[] {
  const needsMigration = items.some(
    (it) => normalizeDayId(it.dayId as unknown) !== (it.dayId as unknown)
  );
  if (!needsMigration) return items;
  return items.map((it) => ({
    ...it,
    dayId: normalizeDayId(it.dayId as unknown),
  }));
}

/**
 * Parse a raw Lightning storage string down to its `items` array, or []
 * for a missing/malformed value — mirrors the same lightweight parse
 * already used elsewhere on this page (e.g. lightningClearAllStats) for
 * reading Lightning's storage without this page's own item typing.
 */
function parseLightningRawItems(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as Record<string, unknown>).items)
    ) {
      return (parsed as Record<string, unknown>).items as unknown[];
    }
  } catch {
    // malformed — treat as no items, same tier as every other opportunistic
    // read of this opaque sibling dataset on this page.
  }
  return [];
}

// ===== DAY METADATA (Phase 8.1 — labels + dates) =====

type DayMeta = {
  label?: string; // Optional user-set label, e.g. "Magic Kingdom Day"
  date?: string;  // Optional ISO date (YYYY-MM-DD), informational only
};

/**
 * Strict calendar-date validator for YYYY-MM-DD strings (Phase 8.1.1).
 * Rejects impossible month/day combinations and JS Date rollover cases.
 * "2025-02-30", "2025-13-01", "9000-00-00" all return false.
 * Uses local Date constructor to avoid timezone shift.
 */
function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split("-");
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const d = parseInt(parts[2], 10);
  // Quick range guard before Date construction (year floor: 2000+)
  if (y < 2000 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  // Cross-check: JS Date normalises overflow (Feb 30 → Mar 2). If the
  // resulting date's fields don't match the inputs, the date was invalid.
  const date = new Date(y, m - 1, d);
  return (
    date.getFullYear() === y &&
    date.getMonth() === m - 1 &&
    date.getDate() === d
  );
}

/**
 * Format an ISO date string (YYYY-MM-DD) as a short friendly date.
 * Returns "" when the value fails strict calendar validation.
 * Uses local Date construction to avoid timezone shift.
 * "2025-05-12" → "Mon, May 12"
 */
function formatDayDate(iso: string): string {
  if (!isValidIsoCalendarDate(iso)) return "";
  try {
    const parts = iso.split("-");
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const d = parseInt(parts[2], 10);
    const date = new Date(y, m - 1, d);
    return date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

/**
 * Derive the display string for a day pill (Phase 8.1.1 — date-only fix).
 * - label + date → "Magic Kingdom Day — Mon, May 12"
 * - label only   → "Magic Kingdom Day"
 * - date only    → "Day 1 — Mon, May 12"
 * - neither      → "Day 1"
 *
 * `days` is the current persisted planner order — required so the default
 * "Day N" fallback below is positional (Phase 11.2), not derived from the
 * dayId's own numeric suffix.
 */
function dayDisplayLabel(dayId: string, meta: Record<string, DayMeta>, days: string[]): string {
  const m = meta[dayId];
  const label = m?.label?.trim();
  const date = m?.date;
  // Use custom label if set, otherwise fall back to "Day N"
  const baseLabel = label || dayLabelFromId(dayId, days);
  if (date) {
    const formatted = formatDayDate(date);
    if (formatted) return `${baseLabel} — ${formatted}`;
  }
  return baseLabel;
}

// Codex follow-up (P1, reviewed commit 0c45e32) — parsing/sanitization
// extracted from loadDayMeta() below so it can be applied to EITHER a plain
// canonical read (loadDayMeta's own contract, unchanged) OR the effective
// DURABLE raw value (readLatestDurableValue() — canonical, or a surviving
// newer local-edit fact when one exists) that the cloud-pull reconciliation
// prune now uses instead. See that prune's own updated doc for why: pruning
// against canonical-only bytes could compute a next value that DISCARDS a
// still-unresolved newer edit fact's content, and commitLocalDomainRaw()'s
// own baselineEditFactIds retirement (syncHelper.ts) would then durably
// delete that fact in the SAME commit — permanently losing the edit.
function parseDayMetaRaw(raw: string | null): Record<string, DayMeta> {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, DayMeta> = {};
    for (const [dayId, rawMeta] of Object.entries(parsed as Record<string, unknown>)) {
      // Ignore any key that isn't a valid canonical day ID
      if (!VALID_DAY_ID_RE.test(dayId)) continue;
      if (typeof rawMeta !== "object" || rawMeta === null) continue;
      const entry = rawMeta as Record<string, unknown>;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const rawDate = typeof entry.date === "string" ? entry.date.trim() : "";
      // Only accept strict calendar-valid dates; silently discard anything else
      const date = isValidIsoCalendarDate(rawDate) ? rawDate : "";
      if (label || date) {
        result[dayId] = {
          ...(label ? { label } : {}),
          ...(date ? { date } : {}),
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function loadDayMeta(key: string): Record<string, DayMeta> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return {};
  }
  return parseDayMetaRaw(raw);
}

// Codex follow-up (P2, reviewed commit 9942288) — routed through
// commitLocalDomainRawSync (same primitive saveDays()/saveToStorage() use)
// instead of a plain localStorage.setItem. An ordinary edit is still never
// rejected (commitLocalDomainRawSync always treats it as the user's
// freshest intent — see that function's own doc in syncHelper.ts), so
// existing callers of saveDayMeta() see no behavior change. What changes is
// that every ordinary write now ALSO publishes a durable, append-only
// local-edit fact for this key — the SAME fact log commitLocalDomainRaw()
// (used by the cloud-pull reconciliation prune below) already re-scans as
// part of its own commit gate. Before this fix, an ordinary dayMeta edit
// and the prune's CAS-protected write were on two different serialization
// disciplines entirely (one unprotected, one lock+CAS-protected) with no
// shared signal between them; a concurrent edit whose own canonical write
// hadn't landed yet (but nothing else had changed) could still be missed by
// the prune's raw-byte CAS alone. Publishing edit facts here closes that
// gap using the exact mechanism SH.2 already built for plans/lightning/days
// — no new concurrency primitive introduced.
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` required; see
// saveToStorage's own doc above for the full rationale.
function saveDayMeta(meta: Record<string, DayMeta>, key: string, isUserEdit: boolean): void {
  commitOrdinaryLocalEdit(key, JSON.stringify(meta), isUserEdit);
}

/**
 * Default "Day N" label for a day with no custom label set.
 * Phase 11.2 — positional, not derived from the dayId's own numeric suffix:
 * N is this day's 1-based position within the current planner order (`days`),
 * so moving a high-suffix ID to the front displays it as "Day 1" while its
 * stable identity (dayId) never changes. Falls back to the raw id if it
 * isn't present in `days` (should not normally happen).
 */
function dayLabelFromId(dayId: string, days: string[]): string {
  const idx = days.indexOf(dayId);
  return idx === -1 ? dayId : `Day ${idx + 1}`;
}

/**
 * SH.2.1 P3 — parses the SAME sanitize/dedupe/day-1-baseline rules the days
 * domain always applies, from an already-read raw string rather than
 * reading localStorage itself.
 */
function parseDaysRaw(raw: string | null): string[] {
  try {
    if (!raw) return ["day-1"];
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      // Phase 11.2 — preserve the persisted planner order (position is now
      // authoritative for display; dayId stays permanent identity only).
      // Normalize each entry through strict canonical check and dedupe, but
      // do NOT numerically re-sort — a stored reorder must survive reload.
      const seen = new Set<string>();
      const sanitized: string[] = [];
      for (const raw of parsed as unknown[]) {
        const id = normalizeDayId(raw);
        if (!seen.has(id)) {
          seen.add(id);
          sanitized.push(id);
        }
      }
      // Defensive baseline: guarantee "day-1" is present even if corrupted/
      // legacy storage omitted it. Appended rather than forced to the front
      // so it never overrides a genuinely persisted order.
      if (!seen.has("day-1")) sanitized.push("day-1");
      return sanitized;
    }
    return ["day-1"];
  } catch {
    return ["day-1"];
  }
}

/**
 * SH.2.1 P3 — THE authority-bearing read for the days domain (shared by
 * Plans and Lightning — see resolveEffectiveDurableRaw's own doc in
 * syncPayload.ts for the full rationale). Use this — never a raw canonical
 * localStorage.getItem() — for any sync/conflict decision: the pre-fetch
 * frozen snapshot, the post-fetch "current" candidate, changed-locally/
 * winner selection, mount-time UI hydration, and the cross-tab 'storage'
 * listener's own days update (all fixed across SH.2.1's rounds — canonical
 * bytes alone can be stale relative to a surviving local-edit fact, the
 * documented cross-tab hydration race). This is now the ONLY reader of the
 * days domain anywhere on this page; the canonical-only loadDays() this
 * replaced was removed once its last remaining caller (the storage
 * listener) was routed through this function instead.
 */
function loadEffectiveDurableDays(key: string): string[] {
  return parseDaysRaw(readLatestDurableValue(key));
}

/**
 * SH.3.2 — the dayMeta domain's own authority-bearing read, mirroring
 * loadEffectiveDurableDays() exactly (see its own doc above for the full
 * rationale): reuses parseDayMetaRaw() — SH.3.1's already-extracted
 * sanitizer — against the effective DURABLE raw value (canonical + any
 * surviving local-edit fact) rather than a plain canonical read, so this
 * page's dayMeta sync/conflict decisions see the same durable local
 * authority every other synced domain already does.
 */
function loadEffectiveDurableDayMeta(key: string): Record<string, DayMeta> {
  return parseDayMetaRaw(readLatestDurableValue(key));
}

/**
 * SH.3.3 — the dayParks domain's own authority-bearing read, mirroring
 * loadEffectiveDurableDayMeta() exactly (see its own doc above for the full
 * rationale): reuses parseDayParksRaw() — SH.3.1's already-extracted
 * sanitizer — against the effective DURABLE raw value (canonical + any
 * surviving local-edit fact) rather than a plain canonical read, so this
 * page's dayParks sync/conflict decisions see the same durable local
 * authority every other synced domain already does.
 */
function loadEffectiveDurableDayParks(key: string): Record<string, string> {
  return parseDayParksRaw(readLatestDurableValue(key));
}

// SH.2 architecture (Codex P1, 12th round; primitive replaced 16th round) —
// same commitLocalDomainRawSync routing as saveToStorage above; see its own
// doc there and in syncHelper.ts.
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` required; see
// saveToStorage's own doc above for the full rationale. The mount effect's
// own self-heal merge (below) is the one non-user caller of this function.
function saveDays(days: string[], key: string, isUserEdit: boolean): void {
  commitOrdinaryLocalEdit(key, JSON.stringify(days), isUserEdit);
}

function loadActiveDayId(key: string): string {
  // Phase 8.0.4 — route through strict normalizeDayId so invalid stored
  // values (arbitrary strings, whitespace, non-string) become "day-1".
  try {
    return normalizeDayId(localStorage.getItem(key));
  } catch {
    return "day-1";
  }
}

function saveActiveDayId(dayId: string, key: string): void {
  // Phase 8.0.4 — normalize before write so storage stays canonical.
  try {
    localStorage.setItem(key, normalizeDayId(dayId));
  } catch {}
}

// ===== AUTO-SORT =====

const SORT_KEY = "dwp.autoSort";

function loadSortPref(): boolean {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (!raw) return false;
    return JSON.parse(raw) === true;
  } catch {
    return false;
  }
}

/**
 * Extract the sort key (minutes from midnight) for a timeLabel.
 * Ranges use the start time. Untimed / free-text items sink to the bottom.
 */
function sortKey(timeLabel: string): number {
  if (!timeLabel) return Infinity;
  // Range "H:MM-H:MM" → sort by start
  const rangeMatch = timeLabel.match(/^(\d{1,2}:\d{2})-\d{1,2}:\d{2}$/);
  const token = rangeMatch ? rangeMatch[1] : timeLabel;
  const m = token.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return Infinity;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

/** Return a new array sorted earliest → latest. Stable for equal start times. */
function sortPlanItems(items: PlanItem[]): PlanItem[] {
  return items.slice().sort((a, b) => sortKey(a.timeLabel) - sortKey(b.timeLabel));
}

// ===== WAIT OVERLAY HELPERS =====

/** Resort labels shown in the toggle — matches Wait Times page. */
const RESORT_LABELS: Record<ResortId, string> = {
  DLR: "Disneyland Resort",
  WDW: "Walt Disney World",
};

// SH.3.3 Codex follow-up — PARK_LABELS (friendly park name for the park-line
// display on plan cards) is the single maintained source of truth in
// parkMetadata.ts, imported above via crossDayChecks.ts's re-export — same
// treatment PARK_TO_RESORT already got (see the comment below). This page
// previously held its own independently-maintained copy of the literal.

/** Ordered list of parks per resort — drives the park selector UI. */
const RESORT_PARKS: Record<ResortId, ParkId[]> = {
  DLR: ["disneyland", "dca"],
  WDW: ["mk", "epcot", "hs", "ak"],
};

// ===== RESORT PERSISTENCE =====

const STORAGE_RESORT_KEY = "dwp.selectedResort";
const STORAGE_PARK_KEY = "dwp.selectedPark";

// Parks that belong to each resort — used to derive resort from a stored
// park. Single maintained source: PARK_TO_RESORT is imported from
// crossDayChecks.ts rather than kept as a second copy here.

// ===== PHASE 8.4 — PER-DAY PARK CONTEXT =====

/** Short display labels for day park indicator badges. */
const DAY_PARK_SHORT: Record<string, string> = {
  disneyland: "DL",
  dca: "DCA",
  mk: "MK",
  epcot: "EPCOT",
  hs: "HS",
  ak: "AK",
};

// Normalized attraction name → parkId lookup maps (RIDE_TO_PARK_DLR/WDW) and
// resolveIdentityKey are imported from crossDayChecks.ts — the single
// maintained source for this attraction identity/park data — rather than
// rebuilt here as a second copy.

/**
 * Phase 9.6 — true when name resolves to a known attraction in the given
 * resort's ride list (exact/alias/containment), mirroring tryResolve() in
 * crossDayChecks.ts. Used (alongside isDiningName/isEntertainmentName) to
 * detect whether a manually-entered activity is "known" — i.e. whether the
 * custom type selector should be hidden in favor of automatic inference.
 *
 * Active-first, legacy-fallback: the active RIDE_TO_PARK_* checks below are
 * unchanged; only when they find no match at all (exact, alias, or
 * containment) does this fall back to resolveAttractionIdentityKey
 * (legacyAttractions.ts) — the same authoritative active-then-legacy
 * resolver crossDayChecks.ts uses — so a recognized legacy attraction (e.g.
 * "Splash Mountain", "Ellen's Energy Adventure") is treated as known here
 * too, instead of showing the unknown-activity/type-override state. An
 * ambiguous active containment match stays a hard "not known" (unchanged),
 * mirroring crossDayChecks.ts's own tryResolve fallback rule exactly.
 */
function isKnownAttractionName(name: string, resort: ResortId): boolean {
  const aliases = resort === "DLR" ? ALIASES_DLR : ALIASES_WDW;
  const rideMap = resort === "DLR" ? RIDE_TO_PARK_DLR : RIDE_TO_PARK_WDW;
  const key = resolveIdentityKey(name, aliases);
  if (rideMap.has(key)) return true;
  const tokens = tokenize(key);
  if (tokens.length >= 2) {
    let hit = false;
    let matchCount = 0;
    for (const attrKey of rideMap.keys()) {
      if (containsWholeWordSequence(attrKey, tokens)) {
        matchCount++;
        if (matchCount > 1) return false;
        hit = true;
      }
    }
    if (hit) return true;
  }
  return resolveAttractionIdentityKey(name, resort) !== null;
}

/**
 * Phase 9.6 — true when name matches any known attraction, dining,
 * entertainment, or (EXP.1) Experience item in the given resort. False
 * means the activity is a custom/unknown entry, eligible for the manual
 * type selector. Experience is checked alongside the others so a known
 * maintained Experience name (currently only Bibbidi Bobbidi Boutique)
 * keeps using automatic inference and never shows the custom-type
 * selector, while an unrecognized name explicitly selected as "Experience"
 * still falls through to the selector without gaining an invented
 * canonical identity.
 */
function isKnownPlannerName(name: string, resort: ResortId): boolean {
  return (
    isEntertainmentName(name, resort) ||
    isDiningName(name, resort) ||
    isExperienceName(name, resort) ||
    isKnownAttractionName(name, resort)
  );
}

/**
 * Read and validate resort from localStorage.
 * Falls back to Settings default resort (which itself falls back to "DLR").
 * Only uses settings default when no page-specific stored value exists.
 */
function loadStoredResort(key: string = STORAGE_RESORT_KEY): ResortId {
  try {
    const v = localStorage.getItem(key);
    if (v === "DLR" || v === "WDW") return v;
  } catch {}
  return getSettingsDefaults().defaultResort;
}

/**
 * Check whether either session context key exists in localStorage.
 * If true, inference must be skipped.
 * Returns the stored resort and park (park is null if absent or invalid for resort).
 */
function readSessionContext(
  resortKey: string = STORAGE_RESORT_KEY,
  parkKey: string = STORAGE_PARK_KEY,
): { exists: boolean; resort: ResortId; park: ParkId | null } {
  try {
    const storedResort = localStorage.getItem(resortKey);
    const storedPark = localStorage.getItem(parkKey);
    const hasResort = storedResort === "DLR" || storedResort === "WDW";
    const haspark = !!storedPark && isValidParkId(storedPark);

    if (hasResort || haspark) {
      // Derive resort: explicit resort key wins; fall back to deriving from park.
      const resort: ResortId =
        hasResort
          ? (storedResort as ResortId)
          : (PARK_TO_RESORT[storedPark!] ?? getSettingsDefaults().defaultResort);
      // Validate stored park against the resolved resort to prevent cross-resort mismatch.
      const park: ParkId | null =
        haspark && RESORT_PARKS[resort].includes(storedPark as ParkId)
          ? (storedPark as ParkId)
          : null;
      return { exists: true, resort, park };
    }
  } catch {}
  return { exists: false, resort: getSettingsDefaults().defaultResort, park: null };
}

/**
 * When true, a matched plan item displays the official attraction name
 * (from the wait dataset) as a secondary line below the plan title.
 * Stored plan data is never mutated or persisted.
 */
const DISPLAY_CANONICAL_RIDE_NAME = true;

// ===== PLANNER LOCATION & LIFECYCLE INDICATORS (My Plans cards) =====
// Wires the shared getPlannerItemMetadata()/getClosureWindowForAttraction()
// read contracts into card display. This module owns no location/closure
// data of its own — it only formats what those contracts already resolve.

/** "Park • Land/Area" (or the maintained non-park location) for a resolved identity. */
function plannerLocationLine(meta: PlannerItemMetadata): string | undefined {
  if (meta.parkId) {
    const parkLabel = PARK_LABELS[meta.parkId] ?? meta.parkId;
    return meta.land ? `${parkLabel} • ${meta.land}` : parkLabel;
  }
  return meta.nonParkLocation;
}

/**
 * Resolve canonical name/location/lifecycle for a card via the shared
 * metadata contract, honoring the same dayResort precedence (override >
 * inferred from day items > combined cross-resort match) already used for
 * dining/entertainment display below. `parkId` is only ever returned when a
 * single resort context is known — never guessed across resorts — since it
 * feeds the attraction closure-window lookup, which is keyed by an exact park.
 */
function resolvePlannerCardMetadata(
  lookupName: string,
  type: PlannerItemType,
  dayResort: ResortId | undefined
): {
  canonicalName?: string;
  locationLine?: string;
  lifecycle?: PlannerItemLifecycle;
  parkId?: ParkId;
} {
  if (dayResort) {
    const meta = getPlannerItemMetadata(lookupName, type, dayResort);
    return {
      canonicalName: meta.canonicalName,
      locationLine: plannerLocationLine(meta),
      lifecycle: meta.lifecycle,
      parkId: meta.parkId,
    };
  }
  const dlrMeta = getPlannerItemMetadata(lookupName, type, "DLR");
  const wdwMeta = getPlannerItemMetadata(lookupName, type, "WDW");
  const dlrLoc = plannerLocationLine(dlrMeta);
  const wdwLoc = plannerLocationLine(wdwMeta);
  return {
    canonicalName: dlrMeta.canonicalName ?? wdwMeta.canonicalName,
    locationLine: dlrLoc && wdwLoc && dlrLoc !== wdwLoc ? `${dlrLoc} / ${wdwLoc}` : dlrLoc ?? wdwLoc,
    lifecycle: dlrMeta.lifecycle ?? wdwMeta.lifecycle,
    // Ambiguous cross-resort match — no single park to key a closure lookup on.
    parkId: undefined,
  };
}

// ===== PHASE 8.4 — HELPERS =====
// inferDayPark moved to lib/crossDayChecks.ts (Phase 10.4.1) so it has a
// single, shared implementation instead of a page-local duplicate.

// Codex follow-up (P1, reviewed commit 0c45e32) — see parseDayMetaRaw()'s
// own doc above for the full rationale: extracted so the cloud-pull
// reconciliation prune can apply this exact sanitization to the effective
// DURABLE raw value (readLatestDurableValue()) instead of canonical-only.
function parseDayParksRaw(raw: string | null): Record<string, string> {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      // Only accept valid day IDs with known park values
      if (VALID_DAY_ID_RE.test(k) && typeof v === "string" && isValidParkId(v)) {
        result[k] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** Load per-day park overrides from profile-scoped localStorage. */
function loadDayParks(key: string): Record<string, string> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return {};
  }
  return parseDayParksRaw(raw);
}

// Codex follow-up (P2, reviewed commit 9942288) — see saveDayMeta()'s own
// doc above for the full rationale: routed through commitLocalDomainRawSync
// (same primitive saveDays()/saveDayMeta() use) so ordinary dayParks edits
// publish the same local-edit-fact log commitLocalDomainRaw() (the cloud-
// pull reconciliation prune) already re-scans as part of its commit gate.
/** Persist per-day park overrides to profile-scoped localStorage. */
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` required; see
// saveToStorage's own doc above for the full rationale.
function saveDayParks(parks: Record<string, string>, key: string, isUserEdit: boolean): void {
  commitOrdinaryLocalEdit(key, JSON.stringify(parks), isUserEdit);
}

/**
 * Load per-day Auto fallbacks (Phase 10.4.1) from profile-scoped localStorage.
 * Same validation shape as loadDayParks: only valid day IDs with known park
 * values are accepted, so corrupt/foreign data can never leak into
 * resolveDayPark or planner_context.
 */
// Codex follow-up (P1, reviewed commit 0c45e32) — see parseDayMetaRaw()'s
// own doc above for the full rationale: extracted so the cloud-pull
// reconciliation prune can apply this exact sanitization to the effective
// DURABLE raw value (readLatestDurableValue()) instead of canonical-only.
function parseDayAutoFallbacksRaw(raw: string | null): Record<string, string> {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (VALID_DAY_ID_RE.test(k) && typeof v === "string" && isValidParkId(v)) {
        result[k] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function loadDayAutoFallbacks(key: string): Record<string, string> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return {};
  }
  return parseDayAutoFallbacksRaw(raw);
}

// Codex follow-up (P2, reviewed commit 9942288) — see saveDayMeta()'s own
// doc above for the full rationale: routed through commitLocalDomainRawSync
// so ordinary dayAutoFallbacks edits publish the same local-edit-fact log
// commitLocalDomainRaw() (the cloud-pull reconciliation prune) re-scans.
/** Persist per-day Auto fallbacks (Phase 10.4.1) to profile-scoped localStorage. */
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` required; see
// saveToStorage's own doc above for the full rationale.
function saveDayAutoFallbacks(fallbacks: Record<string, string>, key: string, isUserEdit: boolean): void {
  commitOrdinaryLocalEdit(key, JSON.stringify(fallbacks), isUserEdit);
}

// ===== CROSS-DAY IDENTITY RESOLUTION (Phase 8.6) =====

// resolveIdentityKey is imported from crossDayChecks.ts (same single
// maintained source as RIDE_TO_PARK_DLR/WDW above).

// ===== COMPONENT =====

export default function PlansPage() {
  // Initial value is server-safe default; localStorage hydration runs in useEffect.
  const [selectedResort, setSelectedResort] = useState<ResortId>("DLR");
  // Prevents resort selector from briefly showing DLR when WDW is stored.
  const [ready, setReady] = useState(false);
  // Whether the active day's park-hours block is presenting ThemeParks data (drives the single footer attribution).
  const [parkHoursPresented, setParkHoursPresented] = useState(false);
  const [items, setItems] = useState<PlanItem[]>([]);
  // Ref that always holds the latest items — used inside async callbacks to avoid
  // stale closure snapshots (e.g. deciding empty/non-empty in handleDayImportFile).
  const itemsRef = useRef<PlanItem[]>([]);
  itemsRef.current = items;
  const [initialized, setInitialized] = useState(false);

  // Profile-aware storage key refs — set once on mount after bootstrapProfiles().
  // Using refs ensures the values are stable across re-renders and available
  // in all effects without adding them as dependencies.
  const planKeyRef = useRef(STORAGE_KEY);
  const resortKeyRef = useRef(STORAGE_RESORT_KEY);
  const parkKeyRef = useRef(STORAGE_PARK_KEY);
  // SH.4 Lightning slice — this page reads (never writes) Lightning's own
  // "lightning" domain for cross-day conflict checks/inference/backup, so it
  // needs the SAME identity-aware key Lightning's own lightningKeyRef
  // targets — see retargetPlansStorageIdentity()'s own doc for the full
  // rationale.
  const lightningKeyRef = useRef("dwp:default:lightning");
  // Stable ref to the active profile id — used by sync effects to target the
  // correct cloud record and to initialise the module-level sync target.
  const activeProfileIdRef = useRef("default");
  // SH.2 architecture (Codex P1, 3rd round) — stable ref to the currently
  // authenticated user's identity, used ONLY to scope confirmed-baseline
  // reads/writes (see confirmedSnapshotKeyForIdentity's own doc in
  // syncHelper.ts) — never anything about which PROFILE is active, which
  // remains entirely local/device-scoped. null until the auth-transition
  // effect below resolves a real session. A bare profileId key would let a
  // DIFFERENT account signing into this same local profile slot read (and
  // build on) the PREVIOUS account's confirmed planner state.
  const activeUserIdRef = useRef<string | null>(null);
  // SH.4.1a Codex P1 follow-up (this round) — USER-ORIGINATED EDIT EVIDENCE.
  // `items` is persisted by ONE generic effect (below) that fires for BOTH
  // genuine user edits (add/delete/move/clear/etc. — every one of which
  // only ever calls setItems(), relying on that effect to persist) AND
  // non-user React-state changes (this component's own initial mount load,
  // and a successful pull's own hydration mirroring already-committed
  // bytes into `items` state) — see commitOrdinaryLocalEdit's own doc in
  // syncHelper.ts for why the latter must never stamp local-content
  // ownership. Defaults to `true` (never attribute a user edit without
  // positive evidence): set `true` immediately alongside the FEW non-user
  // setItems() calls (mount load below; the pull effect's own hydration
  // mirror), and consumed + reset by the auto-persist effect on every run.
  const pendingNonUserItemsPersistRef = useRef(true);
  // Phase 8.0 — per-profile day storage key refs
  const activeDayKeyRef = useRef("dwp:default:activeDayId");
  const daysKeyRef = useRef("dwp:default:days");

  const [activeProfileName, setActiveProfileName] = useState<string | null>(null);

  // Auth session — used to trigger cloud pull on sign-in
  const { data: session, status: sessionStatus } = useSession();
  // SH.2 architecture (Codex P1, 13th round) — the RESOLVED authenticated
  // user id, as its own primitive value (string | null), computed every
  // render but STABLE unless the actual id changes. This exists specifically
  // to be a dependency of the auth-transition effect below, alongside
  // `sessionStatus`: NextAuth can switch the signed-in user A -> B while
  // `sessionStatus` stays "authenticated" the entire time (no loading/
  // unauthenticated edge for React to key an effect re-run on), which
  // previously left that effect never re-running for a genuine identity
  // switch. Depending on this primitive (not the whole `session` object —
  // see that effect's own doc for why the object itself is still
  // deliberately excluded) means a token-refresh revalidation that leaves
  // the id unchanged still does NOT re-run the effect, while an actual A -> B
  // switch DOES.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const authenticatedUserId =
    sessionStatus === "authenticated" ? ((session?.user as any)?.id ?? session?.user?.email ?? null) : null;
  // SH.2 architecture — reconciliation-from-authoritative-state model.
  // Repeated Codex findings on the previous ref-per-event-type approach
  // (localPlansEditRef/localDaysEditRef reset-on-pull-start discarding a
  // pre-existing unpushed edit; a permanent removed-day tombstone that
  // could blacklist a legitimately REUSED day ID; Lightning still able to
  // re-add a removed day before a coupled deletion landed) all traced back
  // to the same root cause: inferring "did local change" from whether/when
  // a 'storage' event fired, rather than from local storage's own content.
  // localStorage is the device-local authority; a 'storage' event is only
  // ever a notification, never proof of ordering or synchronization.
  //
  // itemsBaselineRef/daysBaselineRef hold this page's own FALLBACK
  // baseline — used only when no confirmed snapshot exists yet for this
  // profile (see buildPostFetchPullBaseline() below, the ONE place this
  // fallback is actually consulted). Captured once at mount from the
  // initial load, and updated ONLY when a pull resolves and cloud wins a
  // domain (local was unchanged, so adopting cloud's value is safe) —
  // NEVER merely because a pull effect re-ran, and NEVER when local won a
  // domain's conflict (that domain's edit may still be unpushed).
  // buildPostFetchPullBaseline() prefers a real confirmed snapshot over
  // these refs whenever one exists — these refs are consulted only as the
  // pre-first-confirmation
  // fallback.
  const itemsBaselineRef = useRef<PlanItem[]>([]);
  const daysBaselineRef = useRef<string[]>([]);
  // SH.3.2 — same fallback concept as daysBaselineRef, applied to the newly
  // synced dayMeta domain.
  const dayMetaBaselineRef = useRef<Record<string, DayMeta>>({});
  // SH.3.3 — same fallback concept as dayMetaBaselineRef, applied to the
  // newly synced dayParks domain.
  const dayParksBaselineRef = useRef<Record<string, string>>({});
  // Same fallback concept, applied to the OPPOSITE dataset (Lightning's
  // raw storage) this page hydrates on every pull (Phase 7.6.3). Captured
  // as the raw string (Plans never parses/normalizes Lightning items) so
  // comparison is a simple, exact string check. A null baseline (key
  // absent at mount) legitimately compares unequal to any later non-null
  // read.
  const lightningRawBaselineRef = useRef<string | null>(null);

  // SH.2.1 — this pull's baseline authority is split into two causal
  // stages: capturePreFetchDomainSnapshot() (a trivial passthrough) and
  // resolvePostFetchDomainBaseline() (syncPayload.ts) — see that module's
  // own doc for the full architecture, the SH.2 P1 it replaced (a single
  // dual-purpose function whose "capture fresh disk bytes for recovery"
  // branch could never actually run on the pre-fetch call that was
  // supposed to run it), and the SH.2.1 P2 fix (revision-bounded confirmed
  // authority: a confirmed fact newer than this pull's own response, or a
  // response carrying no revision at all, must never be used as this
  // pull's baseline).
  //
  // buildPreFetchPullBaseline()/buildPostFetchPullBaseline() below are pure
  // page-local GLUE only — no baseline/conflict/recovery/staleness DECISION
  // lives in this file. Stage 1 takes a fresh disk read per domain,
  // UNCONDITIONALLY, before the fetch is issued — that is its entire job;
  // it does not read confirmed state at all, since any decision made from
  // it would be pre-fetch information that stage 2 (with the now-known
  // cloudRevision) must re-derive anyway. Stage 2 is called EXACTLY ONCE
  // PER PULL, UNCONDITIONALLY, once this pull's response is known — never
  // conditionally skipped in favor of reusing a frozen decision, because
  // the revision bound that makes it safe to consult confirmed state is
  // enforced INSIDE resolvePostFetchDomainBaseline() itself: a race landing
  // at any point before this call cannot slip through by arriving between
  // "was a re-check even attempted" and "the re-check ran," because the
  // re-check always runs.
  //
  // `identity` is REQUIRED on stage 2 — never defaults to the live
  // activeUserIdRef/activeProfileIdRef refs. A call made after an awaited
  // boundary could otherwise attribute this pull's own baseline to
  // whichever identity happens to be live NOW rather than the one it
  // actually started under; the real call site below passes its own
  // captured PullContext explicitly (Codex P1, 13th round — see
  // beginPullContext's own doc in syncHelper.ts).

  /**
   * FOREIGN BYTES CAN NEVER BECOME A FALLBACK CANDIDATE (Codex P1, 7th/11th
   * rounds, SH.2) — a content-ownership mismatch (this profile's raw
   * storage attributed to a DIFFERENT, known identity — see
   * getLocalContentOwner's own doc in syncHelper.ts) with no confirmed
   * fact yet for THIS identity's copy of a domain means `ref.current`
   * still holds whatever the PREVIOUS identity's session last saw. Used
   * here as the "no confirmed fact" fallback candidate, that foreign
   * content would become indistinguishable from this identity's own local
   * edit the moment cloud has no data for the domain — so a mismatch
   * substitutes `neutral` instead. A domain that DOES already have a
   * confirmed fact for this identity never reaches this fallback path at
   * all (resolvePostFetchDomainBaseline only ever consults it for "none"
   * status) — it is used outright regardless of the mismatch flag, exactly
   * as SH.2 always intended.
   */
  function domainFallbackValue<T>(ref: { current: T }, neutral: T, contentOwnershipMismatch: boolean): T {
    return contentOwnershipMismatch ? neutral : ref.current;
  }

  /**
   * Companion to domainFallbackValue() — writes the neutral value back to
   * `ref` so every OTHER reader of it (not just this pull) sees the same
   * neutral state from this point on, but ONLY when the resolved outcome
   * actually reached the fallback path under a mismatch (never for a
   * domain that resolved via a real confirmed fact, a recovery, or stayed
   * unusable) — mirrors the narrowly-scoped exception to this file's
   * general preference against destructive clears that SH.2 already
   * established.
   */
  function clearRefOnFallbackMismatch<T>(
    ref: { current: T },
    outcome: DomainBaselineOutcome<T>,
    neutral: T,
    contentOwnershipMismatch: boolean
  ): void {
    if (contentOwnershipMismatch && outcome.kind === "fallback") {
      ref.current = neutral;
    }
  }

  /**
   * STAGE 1 (pre-fetch) — called once, synchronously, before this pull's
   * fetch is even issued. Takes a genuine fresh read for every domain,
   * UNCONDITIONALLY — this is the SH.2.1 P1 fix: whether that read will be
   * NEEDED (a later repair) cannot be known until stage 2 runs, so it must
   * always be taken here regardless. No confirmed-state read, no decision:
   * see this section's own module doc above for why that would be
   * redundant with stage 2, which now always re-derives it anyway.
   *
   * SH.2.1 P3 — this read is the domain's EFFECTIVE DURABLE value (via
   * loadEffectiveDurablePlanItems()/loadEffectiveDurableDays()/
   * readLatestDurableValue(), never a raw canonical localStorage.getItem()
   * directly): required case 6 — a conflict-recovery
   * "recovered" outcome reuses THIS frozen value (see
   * resolvePostFetchDomainBaseline's own doc), so it must already reflect
   * durable local intent (canonical + unresolved edit facts), never merely
   * the canonical key's own bytes, which the documented cross-tab hydration
   * race can leave stale relative to a surviving edit.
   */
  function buildPreFetchPullBaseline(): {
    items: DomainPreFetchSnapshot<PlanItem[]>;
    days: DomainPreFetchSnapshot<string[]>;
    dayMeta: DomainPreFetchSnapshot<Record<string, DayMeta>>;
    dayParks: DomainPreFetchSnapshot<Record<string, string>>;
    lightningRaw: DomainPreFetchSnapshot<string | null>;
  } {
    return {
      items: capturePreFetchDomainSnapshot(migrateDayIds(loadEffectiveDurablePlanItems(planKeyRef.current))),
      days: capturePreFetchDomainSnapshot(loadEffectiveDurableDays(daysKeyRef.current)),
      dayMeta: capturePreFetchDomainSnapshot(loadEffectiveDurableDayMeta(dayMetaKeyRef.current)),
      dayParks: capturePreFetchDomainSnapshot(loadEffectiveDurableDayParks(dayParksKeyRef.current)),
      lightningRaw: capturePreFetchDomainSnapshot(readLatestDurableValue(lightningKeyRef.current)),
    };
  }

  /**
   * STAGE 2 (post-fetch) — the ONE place a baseline/conflict/recovery/
   * staleness decision is made for this pull, called EXACTLY ONCE, always,
   * once this pull's authoritative server response is known — never
   * conditionally skipped (see this section's own module doc above for why
   * that conditional was itself the SH.2.1 P2 bug: it could skip re-reading
   * confirmed state entirely, so a race landing between pre-fetch and this
   * call was never checked against this pull's own revision at all).
   * `confirmed` is read FRESH, right here, every time. `preFetch` MUST be
   * THIS SAME pull's own stage-1 result (the pull effect below always
   * passes it) — never re-derived, never re-read from disk here: reusing
   * stage 1's frozen diskValue is what lets a repaired domain's recovery
   * distinguish pre-existing uncertain bytes (never overwrite newer
   * authoritative cloud state) from a genuine edit made during the
   * fetch/recovery window (stays protected) — see
   * resolvePostFetchDomainBaseline's own doc in syncPayload.ts for both
   * that mechanic and the revision-bound that now guards its "confirmed"
   * branch the same way.
   *
   * SH.2.6 P1 — `contentUsable` (defaults to `true`) is threaded straight
   * through to every domain's own resolvePostFetchDomainBaseline() call as
   * its own new `contentUsable` gate — see that function's own doc for the
   * full rationale. `false` means this pull's `plannerJson` was unreadable/
   * unexpected-shaped even though the response carried a valid `revision`
   * (see PulledPlannerEnvelope's own doc in syncHelper.ts): EVERY domain's
   * outcome then becomes `"unusable-content"` regardless of confirmed
   * state, so a fresh browser with NO confirmed facts (`confirmed.status
   * === "none"`) can no longer fall straight through to `"fallback"` and
   * hydrate "successfully" from local content this pull never actually
   * verified against the cloud.
   */
  function buildPostFetchPullBaseline(
    contentOwnershipMismatch: boolean,
    identity: { userId: string | null; profileId: string },
    cloudRevision: number | null,
    preFetch: {
      items: DomainPreFetchSnapshot<PlanItem[]>;
      days: DomainPreFetchSnapshot<string[]>;
      dayMeta: DomainPreFetchSnapshot<Record<string, DayMeta>>;
      dayParks: DomainPreFetchSnapshot<Record<string, string>>;
      lightningRaw: DomainPreFetchSnapshot<string | null>;
    },
    contentUsable = true
  ): {
    items: DomainBaselineOutcome<PlanItem[]>;
    days: DomainBaselineOutcome<string[]>;
    dayMeta: DomainBaselineOutcome<Record<string, DayMeta>>;
    dayParks: DomainBaselineOutcome<Record<string, string>>;
    lightningRaw: DomainBaselineOutcome<string | null>;
    // SH.2.2 (Codex P1 third follow-up round) — the RAW per-domain
    // confirmed-state read this call itself made, returned alongside the
    // derived outcomes so the caller can freeze it as
    // `winnerSelectionAuthority` — the EXACT authority identity winner
    // selection used — for a LATER, commit-time equality comparison (see
    // revalidateAuthorityBeforeCommit() below and confirmedDomainResultsEqual()'s
    // own doc in syncPayload.ts). Never re-derived from the outcomes
    // themselves (a DomainBaselineOutcome's "confirmed"/"recovered"/
    // "fallback" kind alone cannot reconstruct the original ConfirmedDomainResult
    // it came from — e.g. "fallback" carries no revision/value at all).
    confirmed: ConfirmedPlannerState;
  } {
    const confirmed = identity.userId
      ? getConfirmedState(identity.userId, identity.profileId)
      : {
          plans: { status: "none" as const },
          lightning: { status: "none" as const },
          days: { status: "none" as const },
          dayMeta: { status: "none" as const },
          dayParks: { status: "none" as const },
        };

    const items = resolvePostFetchDomainBaseline(
      confirmed.plans,
      cloudRevision,
      (raw) => migrateDayIds((raw.items as unknown[]).map(normalizePlanItem)),
      preFetch.items,
      domainFallbackValue(itemsBaselineRef, [] as PlanItem[], contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(itemsBaselineRef, items, [], contentOwnershipMismatch);

    const days = resolvePostFetchDomainBaseline(
      confirmed.days,
      cloudRevision,
      (raw) => raw,
      preFetch.days,
      domainFallbackValue(daysBaselineRef, ["day-1"], contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(daysBaselineRef, days, ["day-1"], contentOwnershipMismatch);

    const dayMeta = resolvePostFetchDomainBaseline(
      confirmed.dayMeta,
      cloudRevision,
      (raw) => raw,
      preFetch.dayMeta,
      domainFallbackValue(dayMetaBaselineRef, {} as Record<string, DayMeta>, contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(dayMetaBaselineRef, dayMeta, {}, contentOwnershipMismatch);

    // SH.3.3 — dayParks' own baseline resolution, mirroring dayMeta's above.
    const dayParks = resolvePostFetchDomainBaseline(
      confirmed.dayParks,
      cloudRevision,
      (raw) => raw,
      preFetch.dayParks,
      domainFallbackValue(dayParksBaselineRef, {} as Record<string, string>, contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(dayParksBaselineRef, dayParks, {}, contentOwnershipMismatch);

    const lightningRaw = resolvePostFetchDomainBaseline(
      confirmed.lightning,
      cloudRevision,
      (raw) => JSON.stringify(raw),
      preFetch.lightningRaw,
      domainFallbackValue(lightningRawBaselineRef, null, contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(lightningRawBaselineRef, lightningRaw, null, contentOwnershipMismatch);

    return { items, days, dayMeta, dayParks, lightningRaw, confirmed };
  }

  /**
   * A domain outcome this pull cannot safely use as a baseline this round —
   * either "gated" (an ambiguous/conflicted confirmed revision this pull's
   * own response could not repair) or "stale-response" (a confirmed
   * revision NEWER than this pull's own response — SH.2.1 P2's revision-
   * bound). Both are, identically, whole-pull bail-out triggers (see
   * collectUnusableDomains's own doc for why), but carry different revision
   * information worth logging distinctly.
   */
  type UnusableDomain =
    | { domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks"; reason: "conflict"; revision: number }
    | {
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "stale-response";
        confirmedRevision: number;
        cloudRevision: number;
      }
    | {
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "unusable-response";
        confirmedRevision: number;
      }
    | {
        // SH.2.6 P1 (Codex) — this pull's response carried a VALID
        // `revision` but this domain's own cloud VALUE could not be
        // interpreted (unusable/unexpected-shaped plannerJson — see
        // resolvePostFetchDomainBaseline's own "unusable-content" doc in
        // syncPayload.ts). Deliberately distinct from "unusable-response"
        // (which means no revision at all): here `cloudRevision` may be a
        // real number, and there may not even be a confirmed fact to
        // report (a fresh browser/no-confirmed-facts device), which is
        // exactly why this carries `cloudRevision` rather than
        // `confirmedRevision`. Never auto-retried (see
        // decideStaleResponseRecovery()'s own doc in syncPayload.ts) — the
        // next GET is exactly as likely to be unreadable again.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "unusable-content";
        cloudRevision: number | null;
      }
    | {
        // SH.2.2 — a commit-time CAS supersession (commitLocalDomainRaw()
        // returned "superseded" for this domain, meaning a genuine local
        // edit landed after winner selection but before this pull's own
        // hydration write). No revision to carry — this is a local CAS
        // decision, never a confirmed-fact comparison — but it feeds into
        // the SAME decideStaleResponseRecovery() contract as "stale-response"
        // (see that function's own SH.2.2 doc in syncPayload.ts): always
        // safe to auto-retry on its own, never when mixed with a genuine
        // "conflict"/"unusable-response".
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "local-edit-superseded";
      }
    | {
        // SH.2.2 (Codex P1 third follow-up round) — confirmed authority for
        // this domain no longer IDENTICALLY matches `winnerSelectionAuthority`
        // (the exact ConfirmedDomainResult winner selection was computed
        // against) — see confirmedDomainResultsEqual()'s own doc in
        // syncPayload.ts for the full rationale this closes: "usable
        // relative to cloudRevision" and "unchanged from what was actually
        // used" are different questions, and only the second is safe to
        // commit against. `previousRevision`/`currentRevision` are `null`
        // for a "none" or "conflict" (unrevisioned-in-this-context) side of
        // the comparison — purely diagnostic, carries no decision weight.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "authority-changed";
        previousRevision: number | null;
        currentRevision: number | null;
      }
    | {
        // SH.2.2 (Codex P1 "make confirmed-authority scans atomic" round) —
        // getConfirmedStateAtomic() (syncHelper.ts) could not be performed
        // (Web Locks unavailable), so this pull cannot safely establish
        // whether confirmed authority for this domain still matches
        // `winnerSelectionAuthority` at all — FAIL CLOSED rather than fall
        // back to the non-atomic scan. Unlike "authority-changed", never
        // auto-retried (see decideStaleResponseRecovery()'s own doc in
        // syncPayload.ts): this reflects a permanent environment
        // limitation, not a transient race a fresh pull could resolve.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "authority-unavailable";
      }
    | {
        // SH.2.2 (Codex P1 "authority vs. hydration-provenance" round) —
        // recordDomainProvenance() could not durably record EITHER
        // confirmed server authority OR hydration provenance for this
        // domain (a real write exception, or — confirmed-fact writes only
        // — a genuine cross-tab conflict at that exact domain/revision).
        // FAIL CLOSED, before any authority ratchet/ownership transfer/
        // syncReady/push — see recordDomainProvenance's own doc above.
        // Never auto-retried: see decideStaleResponseRecovery()'s own doc
        // in syncPayload.ts.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "provenance-write-failed";
      };

  /**
   * Gathers every domain whose outcome is "gated", "stale-response",
   * "unusable-response", or "unusable-content" — see UnusableDomain's own
   * doc for why all four trigger the SAME whole-pull bail-out. Since this
   * page's push always sends plans+lightning+days combined in ONE request,
   * letting winner selection/local writes proceed normally for the OTHER,
   * healthy domains this pull while leaving syncReady closed for the whole
   * page would still risk that a later push bundles the unresolved
   * domain's untouched-but-unverified local content alongside them — so
   * ANY unusable domain defers the ENTIRE pull, never just that one domain
   * (unchanged from SH.2's own 16th-round rule). Detection itself, however,
   * IS per-domain: each domain's own confirmed revision is checked
   * independently against this pull's SAME cloudRevision, so one domain
   * being unusable never misclassifies a genuinely healthy, unrelated
   * domain as unusable too.
   *
   * SH.2.1 (Codex, this round) — "unusable-response" is a THIRD, distinct
   * unusable-this-pull reason, split out of what "stale-response" used to
   * also cover: this pull's OWN response carried no usable revision at all
   * (a 204, or an unparseable/malformed payload — see
   * resolvePostFetchDomainBaseline()'s own doc in syncPayload.ts for the
   * full split rationale). It bails out identically to "conflict"/
   * "stale-response" for THIS pull, but — unlike "stale-response" — must
   * never enter the automatic replacement-pull retry chain (see
   * decideStaleResponseRecovery() below): retrying an unusable response
   * cannot help, since nothing about why it was unusable is revision-related.
   *
   * SH.2.6 P1 (Codex) — "unusable-content" is a FOURTH, distinct
   * unusable-this-pull reason: this pull's response DID carry a valid
   * `revision`, but this domain's own cloud VALUE was unreadable/
   * unexpected-shaped (see resolvePostFetchDomainBaseline()'s own doc).
   * Bails out identically to the other three, and — like
   * "unusable-response" — never auto-retries, for the same reason: nothing
   * about why the content was unusable is revision-related.
   */
  function collectUnusableDomains(outcomes: {
    items: DomainBaselineOutcome<unknown>;
    days: DomainBaselineOutcome<unknown>;
    dayMeta: DomainBaselineOutcome<unknown>;
    dayParks: DomainBaselineOutcome<unknown>;
    lightningRaw: DomainBaselineOutcome<unknown>;
  }): UnusableDomain[] {
    const unusable: UnusableDomain[] = [];
    const check = (domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks", outcome: DomainBaselineOutcome<unknown>) => {
      if (outcome.kind === "gated") {
        unusable.push({ domain, reason: "conflict", revision: outcome.revision });
      } else if (outcome.kind === "stale-response") {
        unusable.push({
          domain,
          reason: "stale-response",
          confirmedRevision: outcome.confirmedRevision,
          cloudRevision: outcome.cloudRevision,
        });
      } else if (outcome.kind === "unusable-response") {
        unusable.push({
          domain,
          reason: "unusable-response",
          confirmedRevision: outcome.confirmedRevision,
        });
      } else if (outcome.kind === "unusable-content") {
        unusable.push({
          domain,
          reason: "unusable-content",
          cloudRevision: outcome.cloudRevision,
        });
      }
    };
    check("plans", outcomes.items);
    check("lightning", outcomes.lightningRaw);
    check("days", outcomes.days);
    check("dayMeta", outcomes.dayMeta);
    check("dayParks", outcomes.dayParks);
    return unusable;
  }

  /**
   * Narrows a DomainBaselineOutcome to its `.value` — callers must already
   * have proven (via collectUnusableDomains(), checked BEFORE this is
   * called) that no domain in this same outcome set is "gated",
   * "stale-response", "unusable-response", or "unusable-content". This is
   * what makes "conflicted/unusable state cannot accidentally be consumed
   * as a valid baseline" (SH.2.1's own discriminated-result requirement) a
   * compile-time property rather than a convention: TypeScript will not let
   * a caller read `.value` off a DomainBaselineOutcome without first
   * narrowing away all four unusable kinds (none has a `.value` field),
   * and this function is the ONE place that narrowing happens for this pull.
   */
  function requireResolvedValue<T>(outcome: DomainBaselineOutcome<T>): T {
    if (
      outcome.kind === "gated" ||
      outcome.kind === "stale-response" ||
      outcome.kind === "unusable-response" ||
      outcome.kind === "unusable-content"
    ) {
      // Unreachable in practice — the pull effect always calls
      // collectUnusableDomains() on this same outcome set and bails out
      // before ever reaching this call. Guarded rather than asserted away
      // so a future call site that forgets the gate check fails loudly
      // instead of silently treating unusable state as a real baseline.
      throw new Error("SH.2.1: requireResolvedValue() called on an unusable domain outcome");
    }
    return outcome.value;
  }
  // Gate: ensures context inference runs at most once per page load.
  const contextInferredRef = useRef(false);
  // Gate: set by import pipelines (processImportText) to signal that the
  // items-watcher should run inference even when session context keys exist.
  // Only real import flows set this — manual add/edit paths do not.
  // Consumed (reset to false) immediately after the watcher reads it.
  const importJustRanRef = useRef(false);
  // Monotonic counter for JSON import requests. Only the latest request's
  // FileReader callback is allowed to commit state, preventing stale results
  // from a previous (slower) import from overwriting a more recent import.
  const jsonImportRequestRef = useRef(0);
  // Tracks how many items existed when the page first mounted. Used to
  // distinguish ordinary revisits (existing plans) from true import-triggered
  // inference events (items went from zero to non-zero in this lifecycle).
  const initialItemCountRef = useRef(0);
  // Gate: prevents scheduleSync() from running until the initial cloud pull
  // resolves. Stays false while authenticated session status is loading or
  // while the GET /api/sync/plans request is in-flight. Set true after pull
  // completes (authenticated path) or immediately (unauthenticated path).
  const [syncReady, setSyncReady] = useState(false);
  // SH.4.1a — ACCOUNT-AWARE LOCAL CONTENT OWNERSHIP RENDER GATE. SH.4 Codex
  // P1 fix — "Qualified storage ownership gate": now that this page's
  // authenticated planner domains are account-qualified (see
  // contentOwnershipMismatch's own doc in the auth-transition effect
  // below), the authenticated branch always sets this `false` — there is
  // no shared physical copy left for a DIFFERENT account's content to
  // occupy. This state and the render guard near this component's own
  // return remain in place (never merely because a pull hasn't resolved
  // yet — that is `sessionStatus === "loading"`'s own, separate reason to
  // withhold, still fully in effect via evaluateLocalContentWithheld()) in
  // case a genuinely unqualified consumer ever needs this gate again.
  const [localContentWithheld, setLocalContentWithheld] = useState(false);
  // SH.2.1 (this round) — STALE-RESPONSE PULL RECOVERY. A pull that
  // rejects its OWN response as stale (SH.2.1 P2's revision bound — see
  // UnusableDomain's own doc below) previously just returned, leaving
  // syncReady false with nothing scheduled to recover it — the page could
  // sit with cloud sync disabled until an unrelated auth cycle or reload.
  // Bumping this counter is the ONE way this page schedules a replacement
  // pull: it is a dependency of the pull effect below, so incrementing it
  // forces that effect to re-run under the CURRENT (re-read at that later
  // render, never captured/stale) sessionStatus/authenticatedUserId — an
  // ordinary React re-render/effect-dependency cycle, never a setTimeout or
  // poll. See decideStaleResponseRecovery()'s own doc in syncPayload.ts for
  // exactly when this fires (stale-response ONLY, never a real conflict).
  const [staleRetryTick, setStaleRetryTick] = useState(0);
  // Guards against scheduling more than one pending replacement pull at a
  // time: set true the instant a retry is scheduled, reset to false
  // unconditionally at the TOP of every run of the pull effect below (i.e.
  // the moment ANY new pull cycle begins — whether it is the scheduled
  // replacement itself, or an unrelated auth/profile transition that
  // superseded it). See the effect's own doc for why resetting
  // unconditionally — not only in the authenticated branch — is what makes
  // required case 3 (auth/profile changes before retry -> old retry does
  // nothing) safe: a stale-triggered retry that never actually gets to run
  // a pull (e.g. the user signed out first) must not leave this guard
  // stuck "true" forever and silently swallow a later, genuine retry need.
  const staleRetryPendingRef = useRef(false);
  // Incremented whenever Lightning localStorage data is written by this page
  // (cloud pull hydration) so crossDayChecks reruns without waiting for a
  // plan/day change to happen first.
  const [lightningVersion, setLightningVersion] = useState(0);
  // Phase 8.0 — multi-day state (default to day-1; hydrated from storage on mount)
  const [activeDayId, setActiveDayId] = useState<string>("day-1");
  // Codex fix — ref that always holds the latest activeDayId, same pattern
  // as itemsRef above: the cloud-pull's .then() callback is an async
  // context whose closure over activeDayId is fixed to whatever it was
  // when the effect was (re)created, not necessarily what's on screen by
  // the time the pull resolves (e.g. the user switched the active day tab
  // while the pull was in flight) — reading this ref instead avoids acting
  // on a stale snapshot when revalidating activeDayId against a newly
  // authoritative cloud days[] order.
  const activeDayIdRef = useRef(activeDayId);
  activeDayIdRef.current = activeDayId;
  const [days, setDays] = useState<string[]>(["day-1"]);
  // Codex fix — ref that always holds the latest `days`, same pattern as
  // activeDayIdRef above: used by the cross-tab storage listener below to
  // tell a genuine cross-tab reorder apart from a no-op hydration write
  // (e.g. Lightning's own cloud-pull writes this key unconditionally, even
  // when the resolved order is already identical to what this tab has) —
  // reading `days` state directly there would be a stale closure, since
  // that listener effect only runs once on mount.
  const daysRef = useRef(days);
  daysRef.current = days;
  // Phase 8.1 — day metadata (labels + dates) and per-profile storage key
  const dayMetaKeyRef = useRef("dwp:default:dayMeta");
  const [dayMeta, setDayMeta] = useState<Record<string, DayMeta>>({});
  // SH.3.1 — ref that always holds the latest `dayMeta`, same pattern as
  // daysRef above: used by the cross-tab storage listener below so a
  // cross-tab write's "did this actually change" check reads current
  // state, not a stale closure from this effect's single mount run.
  const dayMetaRef = useRef(dayMeta);
  dayMetaRef.current = dayMeta;
  // Phase 8.4 — per-day park overrides and per-profile storage key
  const dayParksKeyRef = useRef("dwp:default:dayParks");
  const [dayParks, setDayParks] = useState<Record<string, string>>({});
  // SH.3.1 — see dayMetaRef above; same rationale, for dayParks.
  const dayParksRef = useRef(dayParks);
  dayParksRef.current = dayParks;
  // Phase 9.6 backup gap fix — per-day effective park fallbacks for Auto days,
  // populated at restore time (and at empty-day import bootstrap time).
  // resolveDayPark checks this after item inference (step 2); a day with
  // neither is unresolved (Phase 10.4.2 — no further global fallback). The
  // day-switching effect also uses it when inference yields nothing.
  // Phase 10.4.1 — now also persisted to profile-scoped localStorage (mirrors
  // dayParks) so it survives page reloads/new sessions and so
  // plannerContextSnapshot.ts (a separate, localStorage-only reader) can
  // expose it to Tom as planner_context.dayAutoFallbacks.
  const dayAutoFallbacksKeyRef = useRef("dwp:default:dayAutoFallbacks");
  const [dayAutoFallbacks, setDayAutoFallbacks] = useState<Record<string, string>>({});
  // SH.3.1 — see dayMetaRef above; same rationale, for dayAutoFallbacks.
  const dayAutoFallbacksRef = useRef(dayAutoFallbacks);
  dayAutoFallbacksRef.current = dayAutoFallbacks;
  // Phase 8.1 — day control UI state
  // removeConfirmDayId: the day whose removal is pending confirmation (null = no pending)
  const [removeConfirmDayId, setRemoveConfirmDayId] = useState<string | null>(null);
  // clearDayTargetId: the specific day ID to clear plans from (null = no pending action).
  // Carries the intended target explicitly so modal and header actions cannot cross-target.
  const [clearDayTargetId, setClearDayTargetId] = useState<string | null>(null);
  // Phase 8.1 — edit-day modal state
  const [editingDayId, setEditingDayId] = useState<string | null>(null);
  const [editDayLabel, setEditDayLabel] = useState("");
  const [editDayDate, setEditDayDate] = useState("");
  const [editDayDateError, setEditDayDateError] = useState("");
  const [autoSortEnabled, setAutoSortEnabled] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [mode, setMode] = useState<Mode>("view");
  const [editTarget, setEditTarget] = useState<PlanItem | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [formName, setFormName] = useState("");
  const [formTime, setFormTime] = useState("");
  const [formError, setFormError] = useState("");
  const [formTimeError, setFormTimeError] = useState("");
  // Phase 9.6 — manual type selection for unknown/custom entries only;
  // ignored (and selector hidden) when the name matches a known item.
  const [formCustomType, setFormCustomType] = useState<PlannerItemType>("attraction");
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");

  // Phase 8.2 — Day import confirmation state (shown when active day has items).
  // targetDayId is captured at file-selection time to prevent drift if the user
  // switches active day between file pick and confirmation (fix D).
  const [pendingDayImportItems, setPendingDayImportItems] = useState<{
    items: DayExportItem[];
    targetDayId: string;
    existingCount: number;
    autoParkFallback?: string; // Phase 9.6 polish — forwarded from export payload
  } | null>(null);
  const [dayImportError, setDayImportError] = useState("");
  // Stale-request guard for day JSON import (same pattern as jsonImportRequestRef)
  const dayImportRequestRef = useRef(0);
  // Refs for the three modal import file inputs (separate accept filters per type)
  const modalTxtInputRef = useRef<HTMLInputElement>(null);
  const modalCsvInputRef = useRef<HTMLInputElement>(null);
  const modalJsonInputRef = useRef<HTMLInputElement>(null);

  // Phase 8.2 — Backup / Restore modal state
  const [showBackupRestore, setShowBackupRestore] = useState(false);
  const [backupRestoreError, setBackupRestoreError] = useState("");
  const [restoreConfirmPayload, setRestoreConfirmPayload] = useState<PlannerBackupPayload | null>(null);
  // Stale-request guard for restore file reads
  const restoreRequestRef = useRef(0);

  // Live wait data for the selected resort (all parks merged).
  // Empty when live is disabled; waitMap falls back to mock in that case.
  const [liveAttractions, setLiveAttractions] = useState<AttractionWait[]>([]);
  // Active park shown in the park selector. Set by inference or manual selection.
  // Defaults to the first park of the resolved resort after initialization.
  // Reset to the first park of the new resort when the user switches resort.
  const [selectedPark, setSelectedPark] = useState<ParkId | null>(null);

  // Phase 7.3 — Context priority model (runs once on mount, client-side only).
  // Priority 1: Session context (dwp.selectedResort or dwp.selectedPark exists) → use it.
  // Priority 2: Infer resort from plans dataset (one-time bootstrap, no re-runs).
  // Priority 3: Settings defaults fallback.
  // Sets ready=true after resolution to prevent selector flicker.
  // NOTE: combined with plans loading below so inference can access loaded plans.

  // Fetch live wait data for all parks in the selected resort.
  // Uses the same TTL cache as the Wait Times page (results are shared).
  // No-ops when live API is disabled — waitMap falls back to mock.
  useEffect(() => {
    if (!LIVE_ENABLED) return;
    let cancelled = false;
    getWaitDatasetForResort(selectedResort).then(({ data }) => {
      if (!cancelled) setLiveAttractions(data);
    });
    return () => { cancelled = true; };
  }, [selectedResort]);

  // Build a deterministic wait lookup map scoped to selectedResort.
  // Source: live data (when enabled + available) or mock (fallback).
  // Keyed by normalizeKey(name); values carry status + waitMins.
  // Park-scoping within a resort is preserved: getWaitDatasetForResort
  // fetches each park independently, so cross-park collisions cannot occur
  // across resorts (DLR vs WDW), and same-name attractions within one
  // resort resolve deterministically (last writer wins, acceptable because
  // duplicate names within one resort do not exist in the dataset).
  const waitMap = useMemo(() => {
    const source =
      LIVE_ENABLED && liveAttractions.length > 0 ? liveAttractions : applyMaintainedClosureDisplay(mockAttractionWaits);
    const map = new Map<string, { status: string; waitMins: number | null; canonicalName: string; waitSource: "live" | "fallback"; refurbishment?: boolean }>();
    // Phase 14.3.1: one entry per attraction variant, each with its own provider wait.
    for (const a of expandVariantWaitRows(source)) {
      if (a.resortId !== selectedResort) continue; // resort scope guard
      map.set(normalizeKey(a.name), {
        status: a.status,
        waitMins: a.waitMins,
        canonicalName: a.name,
        waitSource: a.waitSource,
        refurbishment: a.refurbishment,
      });
    }
    return map;
  }, [selectedResort, liveAttractions]);

  // Canonical attraction + known dining names for autocomplete in the add/edit modal.
  // Dining names are scoped to the active resort, mirroring the attraction
  // waitMap scoping above — disambiguated with a location suffix only when
  // the same name exists at more than one location within that resort.
  //
  // Phase 14.2 — entertainment is ordered by confirmed seasonal relevance to
  // the active day's own date + effective park (seasonalEntertainment.ts):
  // boosted entries lead, confirmed out-of-season ones trail, nothing is
  // removed. An undated day keeps the catalog order (today is never
  // substituted); display-only, no planner data is read or written.
  const suggestionDayDateRaw = ready ? dayMeta[activeDayId]?.date : null;
  const suggestionDayDate =
    suggestionDayDateRaw && isValidIsoCalendarDate(suggestionDayDateRaw) ? suggestionDayDateRaw : null;
  const suggestionDayPark = ready ? resolveDayPark(activeDayId) : null;
  const suggestions = useMemo(() => {
    const ent = partitionEntertainmentSuggestions({
      resort: selectedResort,
      date: suggestionDayDate,
      parkId: suggestionDayPark,
    });
    return [
      ...ent.boosted,
      ...Array.from(new Set([
        ...Array.from(waitMap.values()).map((v) => v.canonicalName),
        ...getVariantSuggestionNames(selectedResort),
      ])),
      ...getDiningSuggestions(selectedResort),
      ...ent.neutral,
      ...getExperienceSuggestions(selectedResort),
      ...ent.demoted,
    ];
  }, [waitMap, selectedResort, suggestionDayDate, suggestionDayPark]);

  // Phase 8.0 — Items visible in the current day (display-only; storage unchanged).
  const displayedItems = useMemo(
    () => items.filter((it) => it.dayId === activeDayId),
    [items, activeDayId]
  );

  // Phase 8.1 — item counts per day for the day selector display.
  const itemCountByDay = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const it of items) {
      counts[it.dayId] = (counts[it.dayId] ?? 0) + 1;
    }
    return counts;
  }, [items]);

  // Phase 8.9.2 — Lightning totals for Clear All enable/disable and confirmation count.
  // Reads from localStorage so it stays in sync with the Lightning page edits (lightningVersion
  // bumps whenever this page writes lightning storage, covering Clear All and sync hydration).
  // Phase 11.0 review fix — also tracks a per-day count (byDay) so Remove Day's confirmation
  // can account for Lightning entries scoped to the target day, not just planner items.
  const lightningClearAllStats = useMemo(() => {
    try {
      const _raw = localStorage.getItem(lightningKeyRef.current);
      if (_raw) {
        const _parsed = JSON.parse(_raw) as { items?: Array<{ dayId?: string }> };
        const _items = Array.isArray(_parsed?.items) ? _parsed.items : [];
        const _daySet = new Set<string>();
        const _byDay: Record<string, number> = {};
        for (const it of _items) {
          if (it.dayId) {
            _daySet.add(it.dayId);
            _byDay[it.dayId] = (_byDay[it.dayId] ?? 0) + 1;
          }
        }
        return { count: _items.length, dayIds: _daySet, byDay: _byDay };
      }
    } catch { /* ignore */ }
    return { count: 0, dayIds: new Set<string>(), byDay: {} as Record<string, number> };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightningVersion, days]);

  // SH.3.1 Codex follow-up (P2, reviewed commit adbc245) — "prune
  // annotations whenever durable days change." commitPrunedDayRecord() and
  // reconcileAnnotationsForDays() were previously nested INSIDE the cloud-
  // pull effect below, so only THIS page's own pull could ever trigger the
  // dayMeta/dayParks/dayAutoFallbacks orphan prune. But Lightning
  // (lightning/page.tsx) runs its OWN independent cloud-pull effect that
  // ALSO reconciles/commits the shared `days` domain — a cross-device day
  // removal synced in through LIGHTNING's pull, not this page's, left this
  // device's annotations orphaned until this page's own pull next happened
  // to run. Adding pruning to lightning/page.tsx itself would be a narrow,
  // duplicated per-page patch: Lightning has no write access to (and, for
  // dayAutoFallbacks, no awareness of) these three datasets at all — only
  // this page owns them.
  //
  // The actual shared invariant is "whenever THIS TAB observes the
  // authoritative `days` key change, for ANY reason" — and this page
  // already has exactly one boundary that already fires for every such
  // reason: the canonical `dwp:{profileId}:days` localStorage key itself.
  // This page's own pull committing it is one writer; the 'storage'
  // listener below (already existing, previously DISPLAY-only) fires for
  // every OTHER writer to that same key from any other tab/page for this
  // profile, Lightning's own pull included — since a 'storage' event is
  // dispatched to every other same-origin tab/document on any write to a
  // localStorage key, regardless of which page or code path performed it.
  // Promoting these two functions to this shared, component-level scope —
  // pure refactor, no behavior change to the pull's own call, whose
  // `isStillValid` becomes an explicit parameter (`isPullCurrent`) instead
  // of an implicit closure capture — lets the 'storage' listener's `days`
  // branch below call the IDENTICAL reconciliation logic, closing the gap
  // at this single shared boundary instead of adding new per-page
  // machinery. (Lightning is not open with its own Plans-style listener
  // when NO Plans tab is open at all; that remaining window is closed the
  // next time this page mounts, since its own pull-effect prune below
  // already reruns unconditionally on `!daysWriteFailed`, independent of
  // whether `days` actually changed this cycle.)
  async function commitPrunedDayRecord<T>(
    key: string,
    currentRaw: string | null,
    pruned: { result: Record<string, T>; changed: boolean },
    isStillValid: () => boolean
  ): Promise<Record<string, T> | null> {
    if (!pruned.changed) return null;
    const status = await commitLocalDomainRaw(key, currentRaw, JSON.stringify(pruned.result), isStillValid);
    return shouldApplyPrunedDayRecord(pruned.changed, isLocalDomainCommitSuccess(status))
      ? pruned.result
      : null;
  }

  async function reconcileAnnotationsForDays(isStillValid: () => boolean): Promise<void> {
    const dayMetaValidDays = loadEffectiveDurableDays(daysKeyRef.current);
    const dayMetaRaw = localStorage.getItem(dayMetaKeyRef.current);
    const dayMetaPrune = pruneOrphanedDayRecord(
      parseDayMetaRaw(readLatestDurableValue(dayMetaKeyRef.current)),
      dayMetaValidDays
    );
    const appliedDayMeta = await commitPrunedDayRecord(dayMetaKeyRef.current, dayMetaRaw, dayMetaPrune, isStillValid);
    if (!isStillValid()) return;
    if (appliedDayMeta) setDayMeta(appliedDayMeta);

    const dayParksValidDays = loadEffectiveDurableDays(daysKeyRef.current);
    const dayParksRaw = localStorage.getItem(dayParksKeyRef.current);
    const dayParksPrune = pruneOrphanedDayRecord(
      parseDayParksRaw(readLatestDurableValue(dayParksKeyRef.current)),
      dayParksValidDays
    );
    const appliedDayParks = await commitPrunedDayRecord(dayParksKeyRef.current, dayParksRaw, dayParksPrune, isStillValid);
    if (!isStillValid()) return;
    if (appliedDayParks) setDayParks(appliedDayParks);

    const dayAutoFallbacksValidDays = loadEffectiveDurableDays(daysKeyRef.current);
    const dayAutoFallbacksRaw = localStorage.getItem(dayAutoFallbacksKeyRef.current);
    const dayAutoFallbacksPrune = pruneOrphanedDayRecord(
      parseDayAutoFallbacksRaw(readLatestDurableValue(dayAutoFallbacksKeyRef.current)),
      dayAutoFallbacksValidDays
    );
    const appliedDayAutoFallbacks = await commitPrunedDayRecord(
      dayAutoFallbacksKeyRef.current,
      dayAutoFallbacksRaw,
      dayAutoFallbacksPrune,
      isStillValid
    );
    if (!isStillValid()) return;
    if (appliedDayAutoFallbacks) setDayAutoFallbacks(appliedDayAutoFallbacks);
  }

  // Phase 8.9.2 — Listen for Lightning storage changes made from the Lightning page
  // or another tab so lightningClearAllStats stays fresh without a full page reload.
  // Bumps lightningVersion (same counter used by crossDayChecks and lightningClearAllStats)
  // on any external write to the active profile's lightning key.
  //
  // Phase 11.2 Codex fix — also listen for this mounted profile's `days` key,
  // so a reorder/edit made in another tab is reflected here for DISPLAY
  // purposes without requiring a reload. daysKeyRef is the mounted profile's
  // own key (assigned once at profile-resolution time, same as
  // activeDayKeyRef below) — never a live/dynamic profile lookup, so a
  // storage event for a DIFFERENT profile's days key (e.g. another tab has a
  // different active profile) is correctly ignored.
  //
  // SH.2 architecture — this listener no longer marks any conflict-tracking
  // ref (localPlansEditRef/localDaysEditRef/recentlyRemovedDayIdsRef and the
  // dedicated planKeyRef reload block that existed only to protect a pull's
  // OWN decision are all removed as obsolete): the pull effect below now
  // reads local storage FRESH at resolution time and compares it against a
  // stable per-mount baseline, so it needs no help from this listener to
  // stay correct regardless of 'storage' event timing. What remains here is
  // purely for this tab's own DISPLAY reactivity — keeping `days`/knownDays
  // and the active day in sync with what another tab just persisted,
  // independent of any pull.
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      // Codex finding — a profile rename PULLED while a DIFFERENT tab on
      // this same browser is mounted writes `dwp.profiles` there; the
      // native `storage` event fires in every OTHER tab (never the one that
      // wrote it — see PROFILE_NAME_CHANGED_EVENT's own same-tab doc), so
      // this is the cross-tab half of the same fix, reusing this page's
      // own EXISTING `storage` listener rather than adding a new one.
      if (e.key === PROFILES_LIST_KEY) {
        setActiveProfileName(getActiveProfile().name);
      }
      if (e.key === lightningKeyRef.current) {
        setLightningVersion((v) => v + 1);
      }
      if (e.key === daysKeyRef.current) {
        // Refresh this tab's local day state to match what the other tab
        // just persisted — loadEffectiveDurableDays() applies the same
        // sanitize/dedupe/day-1-baseline rules used at mount-time
        // hydration, so a malformed cross-tab write can't corrupt this
        // tab's in-memory `days`.
        //
        // SH.2.1 closing audit fix (Codex finding) — reads the days
        // domain's EFFECTIVE DURABLE value, never a raw canonical read:
        // `days` is this page's authoritative React state, and
        // while no auto-persist effect republishes it automatically (unlike
        // Lightning's `items`), an explicit day-mutating action (Move Day,
        // Remove Day, Duplicate Day, ...) performed on top of a stale
        // adopted value would build its next durable write from that stale
        // base — the same missed consumer of the established
        // durable-authority abstraction, just requiring one more user
        // action to manifest.
        const next = loadEffectiveDurableDays(daysKeyRef.current);
        // Codex fix — distinguish a genuine cross-tab days[] change from a
        // no-op hydration write, purely to avoid an unnecessary re-render/
        // active-day re-check below (this listener no longer marks any
        // conflict-tracking ref, so there is no false-block risk to avoid —
        // see this effect's own doc above). Comparing against
        // daysRef.current — this tab's own latest `days`, captured BEFORE
        // any state update below — tells a no-op write (e.g. two tabs both
        // hydrating to the same already-correct order) apart from an actual
        // reorder this tab doesn't yet know about.
        const isGenuineChange = next.join(",") !== daysRef.current.join(",");
        if (isGenuineChange) {
          setDays(next);
          // SH.3.1 Codex follow-up (P2) — `days` genuinely changed via SOME
          // other writer for this profile (this page's own pull already
          // reconciles itself below; this covers every OTHER path —
          // Lightning's independent pull, another Plans tab's local Remove/
          // Duplicate Day, etc.). Reconcile dayMeta/dayParks/
          // dayAutoFallbacks against the new order now, via the SAME
          // CAS-protected reconciliation the pull effect uses (see
          // reconcileAnnotationsForDays()'s own doc above). Fire-and-forget:
          // this listener callback is synchronous (the DOM StorageEvent API
          // gives no way to await it), and there is no "pull" for this
          // trigger to go stale relative to — `() => true` is the correct,
          // always-valid `isStillValid` here, exactly as ordinary local
          // handlers (handleRemoveDay, etc.) also have no such concept.
          void reconcileAnnotationsForDays(() => true);
        }
        // Mirror the same active-day fallback used after a cloud-authoritative
        // replacement (and in handleRemoveDay): if the other tab's write
        // dropped the day this tab currently has active, fall back to the
        // new order's first entry and persist it now — so an Add/Edit made in
        // this tab before its own next explicit day-switch cannot create an
        // item under a dayId that no longer exists in `next`. Left gated on
        // `next` (not isGenuineChange) since it only ever needs to run when
        // there's a `next` to validate against — it's already idempotent
        // beyond that, a no-op unless the active day is genuinely invalid.
        if (!next.includes(activeDayIdRef.current)) {
          setActiveDayId(next[0]);
          saveActiveDayId(next[0], activeDayKeyRef.current);
        }
      }
      // SH.3.1 — dayMeta/dayParks/dayAutoFallbacks are written ONLY by this
      // page (Lightning only ever reads/mirrors them), and every write site
      // (handleSaveDayMeta, handleSetDayPark, handleRemoveDay,
      // handleDuplicateDay, handleClearAll, handleRestoreConfirm) merges its
      // next value from THIS page's own React state via `{...dayMeta}` /
      // `{...dayParks}` / `{...dayAutoFallbacks, [dayId]: ...}`. Before this
      // fix, a second tab on the same profile holding a stale in-memory copy
      // would silently drop another tab's edit the next time it performed
      // ANY write to that same record — not just an edit to the same day.
      // Refresh from disk on every cross-tab write to this profile's key,
      // same "reload the effective value, only re-render on a genuine
      // change" treatment `days` already gets above. All three stay
      // local-only in SH.3.1 — this is plain display/edit-base freshness,
      // not sync/conflict machinery.
      if (e.key === dayMetaKeyRef.current) {
        const nextDayMeta = loadDayMeta(dayMetaKeyRef.current);
        if (JSON.stringify(nextDayMeta) !== JSON.stringify(dayMetaRef.current)) {
          setDayMeta(nextDayMeta);
        }
      }
      if (e.key === dayParksKeyRef.current) {
        const nextDayParks = loadDayParks(dayParksKeyRef.current);
        if (JSON.stringify(nextDayParks) !== JSON.stringify(dayParksRef.current)) {
          setDayParks(nextDayParks);
        }
      }
      if (e.key === dayAutoFallbacksKeyRef.current) {
        // dayAutoFallbacks has no direct edit UI, but handleSetDayPark's
        // Auto-branch (clearing a manual override with no inferable items)
        // still merges its next value from this page's own
        // `dayAutoFallbacks` React state — the identical stale-base clobber
        // risk as dayMeta/dayParks, just reached through a narrower path
        // (see that branch's own `nextAutoFallbacks` spread). Included here
        // for the same reason, not merely for symmetry.
        const nextDayAutoFallbacks = loadDayAutoFallbacks(dayAutoFallbacksKeyRef.current);
        if (JSON.stringify(nextDayAutoFallbacks) !== JSON.stringify(dayAutoFallbacksRef.current)) {
          setDayAutoFallbacks(nextDayAutoFallbacks);
        }
      }
      // SH.2 architecture — no confirmed-snapshot listener here (removed —
      // obsolete under the pull-start-baseline model). Each pull captures
      // its own causal baseline fresh, once, at pull start (see
      // buildPreFetchPullBaseline()) — a live cross-tab listener that
      // could update an in-use baseline mid-pull is exactly the mechanism
      // Codex P1 #2 flagged, so there is nothing for this listener to do
      // that the next pull's own start-of-pull capture doesn't already do
      // correctly and more simply.
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Compute time conflict sets scoped to the active day only (Phase 8.0.3).
  // Previously used `items` (all days), which produced false overlap warnings
  // between plans on different days. Now uses displayedItems so conflicts are
  // day-local. Switches days recompute correctly via displayedItems dependency.
  // Parses timeLabel into start/end for each item that has a canonical "H:MM" or
  // "H:MM-H:MM" label; free-text or empty labels are skipped (non-overlapping).
  const { invalidIds, overlapCountById } = useMemo(() => {
    const conflictInput = displayedItems.flatMap((item) => {
      if (!item.timeLabel) return [];
      const rangeMatch = item.timeLabel.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
      if (rangeMatch) return [{ id: item.id, start: rangeMatch[1], end: rangeMatch[2] }];
      if (/^\d{1,2}:\d{2}$/.test(item.timeLabel)) return [{ id: item.id, start: item.timeLabel }];
      return [];
    });
    const { invalidRanges, overlaps } = detectTimeConflicts(conflictInput);
    const overlapCountById: Record<string, number> = {};
    for (const { a, b } of overlaps) {
      overlapCountById[a] = (overlapCountById[a] ?? 0) + 1;
      overlapCountById[b] = (overlapCountById[b] ?? 0) + 1;
    }
    return {
      invalidIds: new Set(invalidRanges),
      overlapCountById,
    };
  }, [displayedItems]);

  // Phase 8.6 — Cross-day duplicate detection (informational only).
  // Detects plan attractions and lightning selections that appear on multiple
  // distinct days. Uses alias-based identity resolution so renamed/aliased
  // variants (e.g. Rock 'n' Roller Coaster Aerosmith vs Muppets) count as the
  // same attraction. Lightning items are read from localStorage since the plans
  // page does not hold lightning state; re-reads whenever `items` changes.
  const crossDayChecks = useMemo(() => {
    if (!initialized) return { planDuplicates: [] as CrossDayDuplicate[], lightningDuplicates: [] as CrossDayDuplicate[], lightningPlanConflicts: [] as LightningPlanConflict[] };

    type LLItem = { name: string; startTime: string; endTime: string };
    const llItemsByDay = new Map<string, Array<LLItem>>();
    const _validDayIdsForInference = new Set(days);
    try {
      const _raw = localStorage.getItem(lightningKeyRef.current);
      if (_raw) {
        const _parsed = JSON.parse(_raw) as { items?: Array<{ name?: string; dayId?: string; startTime?: string; endTime?: string }> };
        for (const it of (Array.isArray(_parsed?.items) ? _parsed.items : [])) {
          if (!it.name || !it.dayId || !_validDayIdsForInference.has(it.dayId)) continue;
          const bucket = llItemsByDay.get(it.dayId) ?? [];
          bucket.push({ name: it.name, startTime: it.startTime ?? "", endTime: it.endTime ?? "" });
          llItemsByDay.set(it.dayId, bucket);
        }
      }
    } catch { /* localStorage errors — leave llItemsByDay empty */ }

    return computeCrossDayChecks(items, llItemsByDay, days, dayParks);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialized, items, days, dayParks, lightningVersion]);

  /**
   * SH.4.1 Plans slice (extended by SH.4 Lightning slice) — wires this
   * page's OWN Plans-owned domains (items/"plans", "days", "activeDayId",
   * "dayMeta", "dayParks", "dayAutoFallbacks") PLUS the read-only mirror of
   * Lightning's own "lightning" domain this page also touches (cross-day
   * inference, Clear All/Remove Day cleanup, backup export/restore) to the
   * account-qualified local-storage architecture (profileStorage.ts's
   * buildAccountQualifiedKey/decideLegacyKeyAdoption/
   * adoptLegacyProfileValueIfSafe, SH.4.1d) — NOT "selectedResort"/
   * "selectedPark", which stay on the unqualified profile-scoped shape
   * because they are shared with Lightning/wait-times and neither page
   * migrates them. "lightning" itself is Lightning-owned (see
   * retargetLightningStorageIdentity() in lightning/page.tsx for its own
   * writes/adoption), but this page reads AND occasionally writes it
   * directly (Clear All, Remove Day, backup restore) and must therefore
   * target the SAME physical key Lightning's own page does.
   *
   * The mount effect below is this page's AUTH-INDEPENDENT initialization
   * (`[]` deps, always runs before `sessionStatus` first resolves — see its
   * own doc) and therefore can never itself know whether to target the
   * qualified or legacy shape; it always loads from the existing unqualified
   * shape, exactly as before this slice. This function is what corrects that
   * once identity is actually known: called from the auth-transition effect
   * below whenever the RESOLVED identity has genuinely changed since the
   * last time it ran (never unconditionally — an unrelated re-run of that
   * effect, e.g. a staleRetryTick retry with the SAME identity, must not
   * re-read disk and clobber whatever is currently rendered with a
   * redundant reload of the exact same content).
   *
   * `userId` is the just-resolved identity: a real authenticated userId, or
   * null on sign-out/still-signed-out. For each domain:
   *   1. When authenticated, adoptLegacyProfileValueIfSafe(userId, profileId,
   *      baseKey) runs FIRST — safe legacy adoption before this (or any)
   *      qualified key is ever targeted/read. Skipped entirely when signed
   *      out; there is no qualified key to adopt into.
   *   2. The ref is retargeted via resolveAccountScopedKey() — the
   *      account-qualified key once authenticated, or the unchanged legacy
   *      key signed out (including the sign-OUT direction: an authenticated
   *      session ending must retarget every ref back to the legacy shape so
   *      signed-out behavior is genuinely unchanged, not merely "unchanged
   *      until the first sign-in of this mount").
   *   3. Rendered state + this page's own fallback baselines are re-hydrated
   *      from the (possibly new) target, mirroring the mount effect's own
   *      load exactly (same loaders, same shape) — never a partial update
   *      that would leave `items`/`days`/etc. reflecting the PREVIOUS
   *      identity's bytes while future persists/pull comparisons already
   *      target the new key. Marked as a non-user persist (never a mid-
   *      transition user edit) via pendingNonUserItemsPersistRef, mirroring
   *      the mount effect's own load exactly.
   *
   * This function's own read/write of each domain is itself entirely
   * within ONE identity at a time — every key it targets and every value it
   * loads in a single call is resolved from the SAME `userId`, never a mix
   * of the outgoing and incoming identity's keys within this one pass.
   */
  function retargetPlansStorageIdentity(userId: string | null): void {
    const profileId = activeProfileIdRef.current;
    if (userId) {
      adoptLegacyProfileValueIfSafe(userId, profileId, "plans");
      adoptLegacyProfileValueIfSafe(userId, profileId, "days");
      adoptLegacyProfileValueIfSafe(userId, profileId, "activeDayId");
      adoptLegacyProfileValueIfSafe(userId, profileId, "dayMeta");
      adoptLegacyProfileValueIfSafe(userId, profileId, "dayParks");
      adoptLegacyProfileValueIfSafe(userId, profileId, "dayAutoFallbacks");
      // SH.4 Lightning slice — this page never writes the "lightning"
      // domain, but its own adoption must still run here (rather than
      // relying solely on Lightning's own retarget to have run first) so a
      // device where Plans is opened before Lightning ever runs still sees
      // Lightning's real content immediately, not an empty never-adopted
      // qualified key. Safe/idempotent regardless of which page runs it
      // first — see adoptLegacyProfileValueIfSafe's own doc.
      adoptLegacyProfileValueIfSafe(userId, profileId, "lightning");
    }
    planKeyRef.current = resolveAccountScopedKey(userId, profileId, "plans");
    daysKeyRef.current = resolveAccountScopedKey(userId, profileId, "days");
    activeDayKeyRef.current = resolveAccountScopedKey(userId, profileId, "activeDayId");
    dayMetaKeyRef.current = resolveAccountScopedKey(userId, profileId, "dayMeta");
    dayParksKeyRef.current = resolveAccountScopedKey(userId, profileId, "dayParks");
    dayAutoFallbacksKeyRef.current = resolveAccountScopedKey(userId, profileId, "dayAutoFallbacks");
    lightningKeyRef.current = resolveAccountScopedKey(userId, profileId, "lightning");

    // Re-hydrate rendered state + this page's own fallback baselines from
    // the (possibly new) target — mirrors the mount effect's own load
    // exactly (loadEffectiveDurable*/loadActiveDayId/loadDayAutoFallbacks,
    // never a canonical-only read, for the same cross-tab-hydration-race
    // reason the mount effect's own load uses them).
    const rawLoaded = loadEffectiveDurablePlanItems(planKeyRef.current);
    const loaded = migrateDayIds(rawLoaded);
    if (loaded !== rawLoaded) {
      // Migration ran — persist migrated items so next load is clean. Not a
      // user edit — a one-time retarget-time normalization rewrite.
      saveToStorage(loaded, planKeyRef.current, false);
    }
    if (loaded.length > 0) reseedNextId(loaded);
    pendingNonUserItemsPersistRef.current = true;
    setItems(loaded);
    itemsBaselineRef.current = loaded;

    const storedDays = loadEffectiveDurableDays(daysKeyRef.current);
    const storedActiveDayId = loadActiveDayId(activeDayKeyRef.current);
    const itemDayIds = [...new Set(loaded.map((it) => it.dayId))];
    const extraDayIds = itemDayIds.filter((id) => !storedDays.includes(id)).sort(daySort);
    const mergedDays = extraDayIds.length > 0 ? [...storedDays, ...extraDayIds] : storedDays;
    if (mergedDays.join(",") !== storedDays.join(",")) {
      saveDays(mergedDays, daysKeyRef.current, false);
    }
    const validActiveDayId = mergedDays.includes(storedActiveDayId) ? storedActiveDayId : mergedDays[0];
    if (validActiveDayId !== storedActiveDayId) {
      saveActiveDayId(validActiveDayId, activeDayKeyRef.current);
    }
    setDays(mergedDays);
    setActiveDayId(validActiveDayId);
    daysBaselineRef.current = mergedDays;

    const loadedDayMeta = loadEffectiveDurableDayMeta(dayMetaKeyRef.current);
    setDayMeta(loadedDayMeta);
    dayMetaBaselineRef.current = loadedDayMeta;

    const loadedDayParks = loadEffectiveDurableDayParks(dayParksKeyRef.current);
    setDayParks(loadedDayParks);
    dayParksBaselineRef.current = loadedDayParks;

    setDayAutoFallbacks(loadDayAutoFallbacks(dayAutoFallbacksKeyRef.current));

    // Codex P1 fix — this retarget already points lightningKeyRef.current
    // at the newly targeted identity's key (above), but was leaving
    // lightningRawBaselineRef holding whatever the PREVIOUS identity's
    // Lightning bytes were. Mirrors the mount effect's own seeding of this
    // SAME ref (see its own doc) and lightning/page.tsx's own
    // retargetLightningStorageIdentity() (which refreshes its mirror-image
    // plansRawBaselineRef identically) — the fallback baseline for a
    // domain this page doesn't own must always be re-seeded from the
    // (possibly new) target the instant that target changes, or the next
    // pull's fallback comparison (buildPostFetchPullBaseline(), consulted
    // only pre-first-confirmation) would diff the NEW identity's actual
    // Lightning content against the OLD identity's stale snapshot and
    // misclassify it as a fresh local edit, letting it win outright over
    // newer cloud state it never actually conflicted with. Captured as the
    // raw string so no parsing/normalization is needed for a page that
    // doesn't own that domain.
    try {
      lightningRawBaselineRef.current = localStorage.getItem(lightningKeyRef.current);
    } catch {
      lightningRawBaselineRef.current = null;
    }
  }

  // Load saved plan and preferences from localStorage once on mount (client-side only).
  // After loading, reseed nextId to be greater than any persisted item ID so
  // that newly created items never collide with hydrated ones (avoids React key
  // collisions and incorrect edit/delete behaviour after a page reload).
  // Also applies the Phase 7.3 context priority model (see comment above):
  //   Priority 1 → Session context keys exist in localStorage → use stored resort.
  //   Priority 2 → Infer resort/park from loaded plans (one-time, runs here since
  //                plans are available; guarded by contextInferredRef).
  //   Priority 3 → Settings defaults.
  useEffect(() => {
    // Bootstrap profiles system and resolve namespaced keys for this page load.
    bootstrapProfiles();
    const profileKeys = getActiveProfileKeys();
    planKeyRef.current = profileKeys.plans;
    resortKeyRef.current = profileKeys.selectedResort;
    parkKeyRef.current = profileKeys.selectedPark;
    setActiveProfileName(getActiveProfile().name);
    const currentProfileId = getActiveProfileId();
    activeProfileIdRef.current = currentProfileId;
    // Phase 8.0 — set per-profile day storage keys
    activeDayKeyRef.current = buildNamespacedKey(currentProfileId, "activeDayId");
    daysKeyRef.current = buildNamespacedKey(currentProfileId, "days");
    // Phase 8.1 — set per-profile day metadata key
    dayMetaKeyRef.current = buildNamespacedKey(currentProfileId, "dayMeta");
    // Phase 8.4 — set per-profile day parks key
    dayParksKeyRef.current = buildNamespacedKey(currentProfileId, "dayParks");
    // Phase 10.4.1 — set per-profile day Auto fallbacks key
    dayAutoFallbacksKeyRef.current = buildNamespacedKey(currentProfileId, "dayAutoFallbacks");
    // SH.4 Lightning slice — set per-profile Lightning key (read-only mirror;
    // Lightning page owns writes). Auth-independent, mirrors every other
    // keyRef set here exactly — corrected to the account-qualified shape by
    // retargetPlansStorageIdentity() once identity is known.
    lightningKeyRef.current = buildNamespacedKey(currentProfileId, "lightning");
    // Retarget the module-level sync to this profile; cancels any pending work
    // from a prior profile (safe no-op on first mount).
    setSyncProfileId(currentProfileId);

    // Load plans, run Phase 8.0 dayId migration (idempotent), persist if needed.
    // SH.2.1 P1 fix (this round, Codex finding #1) — reads the domain's
    // EFFECTIVE DURABLE value (see loadEffectiveDurablePlanItems()'s own doc
    // above), never canonical-only loadFromStorage(): rendering canonical
    // bytes alone at mount could show a stale value when a newer local-edit
    // fact survives unresolved (the documented cross-tab hydration race),
    // letting further offline/unauthenticated editing build on the wrong
    // base and permanently supersede the fact that should have won.
    const rawLoaded = loadEffectiveDurablePlanItems(planKeyRef.current);
    const loaded = migrateDayIds(rawLoaded);
    if (loaded !== rawLoaded) {
      // Migration ran — persist migrated items so next load is clean. Not a
      // user edit — a one-time mount-time normalization rewrite.
      saveToStorage(loaded, planKeyRef.current, false);
    }
    // Record how many items existed at mount. The post-import effect uses this
    // to distinguish ordinary page revisits (pre-existing plans) from true
    // import-triggered events where inference is allowed.
    initialItemCountRef.current = loaded.length;
    if (loaded.length > 0) reseedNextId(loaded);
    // SH.4.1a Codex P1 follow-up — this is the initial mount load, never a
    // user edit; the generic auto-persist effect below must not attribute
    // ownership for the persistence pass this triggers. See
    // pendingNonUserItemsPersistRef's own doc above.
    pendingNonUserItemsPersistRef.current = true;
    setItems(loaded);

    // Phase 8.0 — Load days list and active day for this profile.
    // Phase 8.0.1 — Merge dayIds actually present in items into stored list
    // so synced/imported items with day-2/day-3 always appear in the selector.
    // SH.2.1 P1 fix (this round, Codex finding #1) — same rationale as the
    // items read just above: use the effective durable value, not canonical
    // alone, so mount-time rendering can never regress behind a surviving
    // local-edit fact.
    const storedDays = loadEffectiveDurableDays(daysKeyRef.current);
    const storedActiveDayId = loadActiveDayId(activeDayKeyRef.current);
    // Phase 11.2 — preserve storedDays' persisted (positional) order; only
    // append day IDs found on items but missing from the stored list (a
    // self-heal for synced/imported items whose dayId has no matching
    // `days` entry yet). New entries have no established position, so they
    // are appended in a deterministic numeric order rather than an
    // arbitrary Set-iteration order.
    const itemDayIds = [...new Set(loaded.map((it) => it.dayId))];
    const extraDayIds = itemDayIds.filter((id) => !storedDays.includes(id)).sort(daySort);
    const mergedDays = extraDayIds.length > 0 ? [...storedDays, ...extraDayIds] : storedDays;
    if (mergedDays.join(",") !== storedDays.join(",")) {
      saveDays(mergedDays, daysKeyRef.current, false);
    }
    const validActiveDayId = mergedDays.includes(storedActiveDayId)
      ? storedActiveDayId
      : mergedDays[0];
    // Phase 8.0.4 — self-heal: if the stored active day was unusable and we
    // fell back to a different value, persist the corrected value immediately
    // so subsequent reloads resolve without re-fallbacking.
    if (validActiveDayId !== storedActiveDayId) {
      saveActiveDayId(validActiveDayId, activeDayKeyRef.current);
    }
    setDays(mergedDays);
    setActiveDayId(validActiveDayId);
    // SH.2 architecture — capture this page's own FALLBACK baselines from
    // the values just loaded/merged above. This is only a STARTING
    // assumption for a profile that has never had a successful push yet
    // (or is offline/unauthenticated) — buildPostFetchPullBaseline()
    // (declared above) prefers a real confirmed snapshot the moment one
    // exists, falling back to these refs only until then.
    itemsBaselineRef.current = loaded;
    daysBaselineRef.current = mergedDays;
    // SH.3.2 Codex P1 follow-up — dayMeta's own mount-time baseline was
    // previously left at its `useRef({})` initial value here, never seeded
    // from durable local state the way items/days are just above. An
    // existing browser can already have real durable dayMeta (labels/dates
    // set before this profile ever had a confirmed cloud fact) — with the
    // baseline wrongly stuck at `{}`, the first pull's fallback comparison
    // (buildPostFetchPullBaseline(), consulted only pre-first-confirmation)
    // would see that real content as "differs from baseline" and
    // misclassify unchanged local metadata as a fresh edit, letting it win
    // outright over newer cloud state it never actually conflicted with.
    // Fixed the same way items/days are: read the domain's EFFECTIVE
    // DURABLE value (loadEffectiveDurableDayMeta() — canonical + any
    // surviving local-edit fact, never a canonical-only read, for the same
    // cross-tab-hydration-race reason loaded/storedDays use it above) once,
    // and use that SAME value for both the rendered state and the baseline
    // ref, mirroring `loaded`/`itemsBaselineRef` exactly.
    const loadedDayMeta = loadEffectiveDurableDayMeta(dayMetaKeyRef.current);
    setDayMeta(loadedDayMeta);
    dayMetaBaselineRef.current = loadedDayMeta;
    // Same baseline concept for the opposite (Lightning) dataset this page
    // hydrates on every pull — captured as the raw string so no parsing/
    // normalization is needed for a page that doesn't own that domain.
    try {
      lightningRawBaselineRef.current = localStorage.getItem(lightningKeyRef.current);
    } catch {
      lightningRawBaselineRef.current = null;
    }
    // SH.3.3 — same mount-time fix dayMeta's own load received above
    // (loadEffectiveDurableDayMeta()): read the domain's EFFECTIVE DURABLE
    // value (canonical + any surviving local-edit fact), never canonical-
    // only loadDayParks(), and seed BOTH the rendered state and the fallback
    // baseline ref from that SAME value — a pre-existing durable dayParks
    // override (set before this profile's first confirmed cloud fact) would
    // otherwise wrongly compare against an empty `{}` baseline on the first
    // pull and be misclassified as a fresh edit.
    const loadedDayParks = loadEffectiveDurableDayParks(dayParksKeyRef.current);
    setDayParks(loadedDayParks);
    dayParksBaselineRef.current = loadedDayParks;
    // Phase 10.4.1 — load persisted per-day Auto fallbacks (survives reloads)
    setDayAutoFallbacks(loadDayAutoFallbacks(dayAutoFallbacksKeyRef.current));
    // SH.3.1 Codex follow-up (P2, reviewed commit 99f311c) — "prune
    // annotations on signed-out mounts." reconcileAnnotationsForDays() was
    // previously reachable only from the authenticated cloud-pull effect
    // below and the cross-tab `days` storage listener — both MISS the case
    // where no Plans tab was open when some other path (Lightning's own
    // pull, another device entirely) last changed durable `days`, and this
    // mount is now happening signed OUT (or before the pull below has run):
    // no historical storage event exists to replay, and the pull effect
    // never runs at all. The three loads just above can render orphaned
    // dayMeta/dayParks/dayAutoFallbacks entries indefinitely in that case.
    // This is this page's AUTH-INDEPENDENT initialization effect (`[]`
    // deps, runs exactly once per mount for every sessionStatus, ALWAYS
    // before the pull effect below even starts — that effect's own first
    // statement is `if (!initialized) return;`), so it is the highest
    // boundary that fires for every mount regardless of auth/cloud
    // availability, without adding a second, competing initialization path.
    // Fire-and-forget, same as the storage listener's call: this effect
    // callback is synchronous and there is no "pull" for this trigger to go
    // stale against, so `() => true` is the correct, always-valid
    // `isStillValid` — mirrors every other auth-independent caller of this
    // shared function. Reuses the SAME CAS-protected, durable-fact-aware,
    // fresh-days-revalidating reconciliation already established for the
    // pull and storage-listener paths — no duplicated pruning logic, and
    // this effect's own `[]` deps mean it cannot loop or re-fire on its own.
    void reconcileAnnotationsForDays(() => true);
    setAutoSortEnabled(loadSortPref());
    setInitialized(true);

    // --- Context priority resolution ---
    const session = readSessionContext(resortKeyRef.current, parkKeyRef.current);

    if (session.exists) {
      // Priority 1: session context key(s) exist — respect them, skip inference.
      // Lock the inference gate only when items existed at mount (ordinary revisit
      // with existing plans). If mounted with empty plans, leave the gate open so
      // a subsequent import can still run inference as a true bootstrap event.
      if (loaded.length > 0) {
        contextInferredRef.current = true;
      }
      setSelectedResort(session.resort);
      setSelectedPark(session.park ?? RESORT_PARKS[session.resort][0]);
      setReady(true);
      return;
    }

    // Priority 2 (removed): existing plans at mount no longer trigger inference.
    // Inference is import-triggered only — ordinary page visits with pre-existing
    // plans must not reassert inferred context over active session or defaults.

    // Priority 3: settings defaults.
    const { defaultResort, defaultPark } = getSettingsDefaults();
    setSelectedResort(defaultResort);
    // Prefer the stored default park if it belongs to the resolved resort,
    // then fall back to the first park in the resort list.
    const p3Park = RESORT_PARKS[defaultResort].find((p) => p === defaultPark)
      ? defaultPark
      : RESORT_PARKS[defaultResort][0];
    setSelectedPark(p3Park as ParkId);
    setReady(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Phase 7.3.1 — Post-import inference trigger.
  // Runs inference when plans first become available after the page is already
  // initialized (e.g. the user imports a plan while the Plans page is open).
  // The initialization effect above only covers plans that existed at mount time;
  // this effect covers the case where plans arrive later.
  //
  // Guards (ALL must be true to proceed):
  //   1. initialized — page has fully hydrated
  //   2. contextInferredRef.current === false — inference has not already run
  //   3. items.length > 0 — plans are now available
  //   4. no session context — explicit selection always wins
  //
  // Marks contextInferredRef=true on first execution regardless of result,
  // so subsequent items changes (edits, deletions) never re-trigger inference.
  useEffect(() => {
    if (!initialized) return;
    if (contextInferredRef.current) return;
    // Consume the import flag unconditionally so it is always reset even when
    // an early-return guard fires (e.g. initialItemCountRef.current > 0 when
    // the user imports while they already had items). Leaving it true would
    // let a later non-import items change (e.g. after Clear All resets
    // initialItemCountRef to 0) incorrectly bypass session-context precedence.
    const isImport = importJustRanRef.current;
    importJustRanRef.current = false;
    // Only allow inference on a true fresh-import event: items went from zero
    // to non-zero during this page lifecycle. Items that existed at mount
    // (initialItemCountRef.current > 0) represent an ordinary page revisit —
    // existing plans must not reassert inferred context on simple page visits.
    if (items.length === 0 || initialItemCountRef.current > 0) return;

    const session = readSessionContext(resortKeyRef.current, parkKeyRef.current);
    // Explicit session context exists — mark resolved and skip inference.
    // Exception: if this is a real import flow (importJustRanRef was true),
    // allow inference to proceed even when a manual selection wrote session
    // keys, because import is a deliberate restore action.
    // Manual add/edit/delete flows never set importJustRanRef, so they always
    // respect the existing explicit session context.
    if (session.exists && !isImport) {
      contextInferredRef.current = true;
      return;
    }

    // Run inference (one-time).
    contextInferredRef.current = true;
    const inferred = inferPlansContext(items);
    if (inferred.resort) {
      setSelectedResort(inferred.resort);
      const resolvedPark = (inferred.park ?? RESORT_PARKS[inferred.resort][0]) as ParkId;
      setSelectedPark(resolvedPark);
      // Phase 7.3.4: persist inferred context immediately to session keys
      try { localStorage.setItem(resortKeyRef.current, inferred.resort); } catch {}
      try { localStorage.setItem(parkKeyRef.current, resolvedPark); } catch {}
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, initialized]);

  // Persist to localStorage on every items mutation (after initial load).
  // SH.2 architecture — no longer marks a conflict-tracking ref here: the
  // pull effect below determines "did items change locally" by comparing a
  // fresh read against itemsBaselineRef, not by consulting a flag this
  // effect would have set.
  //
  // SH.4.1a Codex P1 follow-up (this round) — this effect fires for EVERY
  // `items` change, whether from a genuine user edit (every editing handler
  // only ever calls setItems(), relying on this effect to persist) or from
  // a non-user React-state change (mount load, pull hydration mirroring —
  // see pendingNonUserItemsPersistRef's own doc above). Consuming (and
  // resetting) that ref here, on every run, is what lets this SAME effect
  // correctly attribute ownership for a genuine edit while never doing so
  // for a mount/hydration-driven persistence pass over the exact same
  // `items` state.
  useEffect(() => {
    if (!initialized) return;
    const isUserEdit = !pendingNonUserItemsPersistRef.current;
    pendingNonUserItemsPersistRef.current = false;
    saveToStorage(items, planKeyRef.current, isUserEdit);
  }, [items, initialized]);

  // Schedule a debounced cloud push after every items, days, OR dayMeta
  // change, but only once syncReady is true (initial cloud pull has
  // resolved) AND the user is authenticated. Unauthenticated edits are
  // local-only — no network calls.
  // Phase 11.2 Codex fix — `days` is included so a reorder (Move Up/Down,
  // Add/Remove/Duplicate Day) alone schedules a push: buildPayloadFromStorage
  // already reads days[] fresh from localStorage at push time (Move Up/Down
  // etc. persist synchronously via saveDays before this effect's next run),
  // so reordering without any other items mutation would otherwise never
  // reach the cloud until some unrelated items change happened to fire this
  // same effect.
  // SH.3.2 Codex P1 follow-up — `dayMeta` is included for the identical
  // reason `days` is: buildPayloadFromStorage() (syncHelper.ts) already
  // reads dayMeta fresh from localStorage at push time (handleSaveDayMeta/
  // handleRemoveDay/handleDuplicateDay/handleClearAll all persist
  // synchronously via saveDayMeta before this effect's next run), so a
  // label/date-only edit — no items or days mutation at all — would
  // otherwise never reach the cloud until some unrelated items/days change
  // happened to fire this same effect. This is the ONLY scheduling
  // boundary; no separate push mechanism is introduced.
  // SH.3.3 — `dayParks` is included for the identical reason: a park-
  // assignment-only edit (handleSetDayPark et al., all persisting
  // synchronously via saveDayParks before this effect's next run) must also
  // schedule a push on its own, not only incidentally alongside some
  // unrelated items/days/dayMeta change.
  // NOTE: no unmount cleanup here intentionally — cancelling on unmount would
  // silently drop the pending push on SPA navigation before the debounce fires,
  // because beforeunload does not fire on in-app route changes. Auth/session
  // transitions are already protected by the syncReady gate and the separate
  // loading/unauthenticated branches in the effect below.
  useEffect(() => {
    if (!initialized || !syncReady || sessionStatus !== "authenticated") return;
    scheduleSync();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, days, dayMeta, dayParks, initialized, syncReady, sessionStatus]);

  // Manage syncReady gate based on auth state transitions.
  // loading      → gate resets to false immediately; guards against re-auth races
  //                where the user was previously unauthenticated (syncReady=true).
  // authenticated → gate resets to false, pull resolves, then gate opens.
  // unauthenticated → gate opens immediately (local-only, no cloud pull needed).
  useEffect(() => {
    // SH.2.1 (this round) — unconditionally clear the stale-retry pending
    // guard at the TOP of every run of this effect, before any branch: see
    // staleRetryPendingRef's own doc above for why this must happen
    // regardless of which branch below actually runs.
    staleRetryPendingRef.current = false;
    if (sessionStatus === "loading") {
      // Cancel any queued debounced push from a prior signed-out session
      // before entering the loading state — prevents stale local data from
      // being sent while we don't yet know the final auth state.
      cancelScheduledSync();
      // Codex P1 fix (13th round) — retarget sync identity to "signed out"
      // and advance the pull epoch, so any authenticated pull still in
      // flight from before this transition is invalidated immediately
      // (isPullContextCurrent will start returning false for it) rather
      // than only whenever ITS OWN effect run happens to notice. A no-op
      // when already null (nothing was authenticated to invalidate).
      setSyncUserId(null);
      setSyncReady(false);
      return;
    }
    if (sessionStatus === "unauthenticated") {
      // Codex P1 fix (13th round) — same rationale as the "loading" branch
      // above: sign-out must invalidate any still-in-flight authenticated
      // pull's context, not just reset local UI state.
      setSyncUserId(null);
      setSyncReady(true);
      // SH.4.1a — signed-out mode is local-first by design and has no
      // competing authenticated identity to withhold content FROM (mirrors
      // isLocalContentForeign()'s own null-currentUserId contract in
      // syncHelper.ts) — never leave a stale withhold from a prior
      // authenticated account applied while signed out.
      setLocalContentWithheld(false);
      // SH.4.1 Plans slice — retarget this page's own Plans-domain key refs
      // (+ re-hydrate rendered state) back to the unqualified/legacy shape
      // ONLY when THIS mount had previously retargeted them to a real
      // authenticated identity (activeUserIdRef.current still names it,
      // since it is otherwise never reset outside the authenticated branch
      // below). A mount that was NEVER authenticated (activeUserIdRef.current
      // already null) must not redundantly re-read/re-render — its refs
      // already are, and always were, the unqualified shape. See
      // retargetPlansStorageIdentity's own doc above.
      if (activeUserIdRef.current !== null) {
        activeUserIdRef.current = null;
        retargetPlansStorageIdentity(null);
      }
      return;
    }
    // authenticated
    if (!initialized) return;
    // SH.2 architecture (Codex P1, 3rd round; identity now sourced from the
    // authenticatedUserId dependency — 13th round, see its own doc above —
    // rather than re-derived here) — resolve and record this session's
    // authenticated identity BEFORE anything else in this branch: every
    // confirmed-baseline read/write this pull performs (via
    // buildPreFetchPullBaseline/buildPostFetchPullBaseline/commitConfirmedBaseline
    // below) must
    // be scoped to the CURRENT account, never a previous one that used
    // this same local profile slot. Mirrors the server's own resolution
    // order (getUserId() in api/sync/planner/route.ts).
    const resolvedUserId = authenticatedUserId;
    // SH.4 Codex P1 fix — "Qualified storage ownership gate." SH.2
    // architecture (Codex P1, 5th/6th rounds) originally computed
    // `contentOwnershipMismatch` from isLocalContentForeign()/
    // getLocalContentOwner(profileId) here, because "plans"/"lightning"/
    // "days"/"dayMeta"/"dayParks" all lived at ONE SHARED PHYSICAL COPY per
    // profileId (`dwp:{profileId}:{baseKey}`) — a fresh read of that
    // storage carried NO identity attribution, so a DIFFERENT account's
    // still-loaded leftover content (this component never having
    // remounted between accounts) could be misclassified as THIS
    // identity's own unsynced edit and overwrite its real cloud state.
    // getLocalContentOwner(profileId)/setLocalContentOwner() existed
    // specifically to answer "does the content currently in that ONE
    // shared slot belong to the identity now asking about it" before any
    // conflict decision trusted a fresh read of it.
    //
    // This session's own SH.4 Lightning-migration slice retargeted EVERY
    // one of those domains onto the account-qualified key
    // (`dwp:{userId}:{profileId}:{baseKey}`, via resolveAccountScopedKey()
    // — see retargetPlansStorageIdentity() above) once authenticated. There
    // is no shared physical copy left for this branch to protect: account
    // A's and account B's own qualified bytes for the identical profileId
    // now live at two DIFFERENT physical keys, so a fresh read of THIS
    // identity's own qualified storage can never be another account's
    // content by construction — regardless of remount history. Continuing
    // to gate it on the profile-only `getLocalContentOwner(profileId)`
    // marker was itself now a bug: that marker predates qualification and
    // can carry a stale owner from the OLD shared-key era (or from a
    // completely unrelated account's own past pull), wrongly withholding
    // this account's OWN legitimate qualified data as "foreign" — in the
    // worst case leaving the page stuck on "Verifying your account's saved
    // data…" for an account that owns this content outright.
    //
    // `contentOwnershipMismatch` is therefore hardcoded `false` here —
    // never computed from isLocalContentForeign()/getLocalContentOwner()
    // for this (now always account-qualified) branch. The surrounding
    // fallback-substitution plumbing below (domainFallbackValue()/
    // clearRefOnFallbackMismatch(), buildPostFetchPullBaseline()'s own
    // `contentOwnershipMismatch` parameter) is left completely untouched —
    // it simply always no-ops now. getLocalContentOwner()/
    // isLocalContentForeign() remain exactly as before for where they are
    // still needed: profileStorage.ts's adoptLegacyProfileValueIfSafe()
    // (first-sign-in legacy-key adoption safety) is their one remaining
    // consumer — see decideLegacyKeyAdoption()'s own doc there. No new
    // account-qualified ownership marker is introduced; the existing
    // profile-only marker is simply no longer consulted (or written — see
    // this pull's own `.then()` below) from this now-qualified path. This
    // page's authenticated branch is ALWAYS "qualified" (see
    // retargetPlansStorageIdentity() above) — see
    // shouldApplyLegacyForeignContentGate()'s own doc in syncHelper.ts
    // (its DEV-tested "qualified => never applies" case is exactly this
    // branch) for why that statically makes this always `false`.
    const contentOwnershipMismatch = false;
    // SH.4.1a — synchronize the RENDER/EDIT gate to this transition's own
    // fresh verdict immediately, BEFORE the pull below even starts (mirrors
    // the mount effect's own synchronous read, which runs independently of
    // and before this effect). Always re-synchronized so a signed-out ->
    // signed-in transition (or any other prior verdict) is superseded by
    // this branch's own — now permanently `false` — verdict.
    setLocalContentWithheld(contentOwnershipMismatch);
    // SH.4.1 Plans slice — capture the identity this page's OWN key refs
    // currently target BEFORE activeUserIdRef is overwritten below, so the
    // retarget call just after can tell "this transition actually changes
    // which physical keys are correct" apart from an unrelated re-run of
    // this same effect (e.g. a staleRetryTick retry) under the SAME
    // already-resolved identity — see retargetPlansStorageIdentity's own
    // doc above for why re-running it unconditionally would be wrong.
    const previousUserId = activeUserIdRef.current;
    activeUserIdRef.current = resolvedUserId;
    setSyncUserId(resolvedUserId);
    // SH.4.1 Plans-migration Codex P1 fix — "Keep Lightning pushes on the
    // storage namespace it hydrates." setSyncUserId() just above
    // unconditionally reset syncHelper.ts's currentSyncPlansQualified flag
    // to false (see resetSyncPlansQualified's own doc), so it must be
    // re-asserted here on EVERY run of this branch, not only when
    // `previousUserId !== resolvedUserId` — an ordinary same-identity
    // re-run (e.g. Lightning having mounted and reset it in between, then
    // navigating back to this already-authenticated Plans mount) must
    // still leave doPush()/registerUnloadSync() reading Plans' own
    // account-qualified domains, not the legacy shape Lightning uses.
    setSyncPlansQualified(true);
    // SH.4.1 Plans slice — safe legacy adoption + key retarget + render-
    // state re-hydration for the identity THIS transition establishes, run
    // BEFORE anything below (beginPullContext/buildPreFetchPullBaseline)
    // ever reads this page's own domain keys — required so this pull's own
    // pre-fetch disk snapshot is taken from the CORRECT (account-qualified)
    // location for an authenticated identity, never the legacy key the
    // mount effect optimistically loaded from before identity was known.
    if (previousUserId !== resolvedUserId) {
      retargetPlansStorageIdentity(resolvedUserId);
    }
    // Cancel any pending debounced push before starting the cloud pull so a
    // queued stale PUT cannot fire during the initial pull window.
    cancelScheduledSync();
    // SH.2 architecture (Codex P1, 13th round) — capture this pull's
    // immutable execution context RIGHT AFTER the identity retarget above,
    // so ctx.userId/ctx.epoch reflect the identity THIS transition is
    // establishing. Every write/gate transition below this point uses
    // ctx.userId/ctx.profileId instead of re-reading activeUserIdRef/
    // activeProfileIdRef — those refs remain mutable and could already
    // point at a NEWER transition's identity by the time an awaited step
    // resolves; ctx cannot be retroactively changed by one. See
    // beginPullContext's own doc in syncHelper.ts for the full contract.
    const pullCtx = beginPullContext();
    // Cancellation flag: React sets this to true when the effect re-runs
    // (i.e. sessionStatus/initialized/authenticatedUserId changed) or
    // unmounts. Any in-flight pullPlans() that resolves after the flag is
    // set will be ignored, preventing stale cloud data from overwriting
    // local state mid-auth-transition.
    let cancelled = false;
    // SH.2 architecture (Codex P1, 13th round) — the ONE helper every check
    // in this pull uses instead of scattered `if (cancelled)` conditions:
    // false once EITHER this effect instance was cleaned up (`cancelled`)
    // OR a genuine identity/profile transition has happened ANYWHERE in
    // this tab since `pullCtx` was captured (the shared epoch moved — see
    // isPullContextCurrent's own doc in syncHelper.ts), even if that
    // transition's OWN effect run hasn't set `cancelled` yet for some
    // other reason. Call this after EVERY awaited boundary below, before
    // any further durable write or gate transition — passed directly as
    // commitLocalDomainRaw's `isStillValid` argument too, so a commit that
    // goes stale while queued for a Web Lock is caught at the last possible
    // instant, inside the lock, rather than only after the whole call
    // resolves back here.
    const isPullCurrent = () => !cancelled && isPullContextCurrent(pullCtx);
    // SH.2 architecture — no ref resets here. Winner selection for this
    // pull is entirely a function of (a) itemsBaselineRef/daysBaselineRef
    // (stable across this whole mount — see their own doc) and (b) fresh
    // reads of local storage taken below, at resolution time. There is
    // nothing to "reset" at pull start: resetting an event-driven flag
    // here is exactly the mechanism that let a pre-existing, still-unpushed
    // edit get silently discarded by a later pull (Codex finding).
    setSyncReady(false);
    // SH.2.1 — STAGE 1: freeze this pull's causal disk snapshot NOW, before
    // the GET is even issued (Codex P1 #2, preserved). `preFetchBaseline` is
    // closed over by `.then()` below and consulted there instead of any
    // ref — nothing between now and pull resolution (a push confirming,
    // another tab writing storage) can change what this pull's OWN
    // recovery, if needed, compares against. See
    // buildPreFetchPullBaseline()'s own doc above. Every pull's baseline
    // DECISION is made once, unconditionally, in stage 2 below — this is
    // purely a disk-bytes freeze.
    const preFetchBaseline = buildPreFetchPullBaseline();
    // SH.2 architecture (Codex P1, 7th round; generalized to a set in the
    // 9th; fairly bounded in the 10th) — read a BOUNDED, FAIRLY ROTATED
    // batch of still-pending unload-beacon opIds BEFORE this pull's fetch
    // starts, so they can be passed as `lastOpIds` and resolved against
    // THIS SAME GET response's own server-verified `opStatuses` (see
    // pullPlanner's and reconcilePendingOperations' own docs in
    // syncHelper.ts). `[]` when nothing is currently pending for this
    // identity (the common case) — pullPlanner() omits the query params
    // entirely then. Deliberately NOT just the most recent one, and
    // deliberately NOT always the same leading subset when the pending set
    // exceeds the server's per-pull cap — see selectPendingOpBatch's own
    // doc for why an unrotated truncation would starve ops beyond the cap
    // forever if the earlier ones never resolve (Codex P1, 10th round).
    const pendingOpIds = pullCtx.userId
      ? selectPendingOpBatch(pullCtx.userId, pullCtx.profileId)
      : [];
    void pullPlanner(pullCtx.profileId, pendingOpIds)
      .then(async (planner) => {
        // SH.2.5.1 Codex P1 follow-up (problem 1) — record this pull's own
        // observed server revision UNCONDITIONALLY, before the
        // isPullCurrent() bail-out below and before any winner-selection
        // decision: this is a plain fact about pullCtx's (userId,
        // profileId) row ("the server revision was AT LEAST this, as of
        // this GET"), true regardless of whether THIS pull instance is
        // still the active one for the UI, and regardless of which domain
        // (if any) the cloud ends up winning — see
        // getObservedServerRevision's own doc in syncHelper.ts for why this
        // must NOT be gated on any domain becoming cloud-confirmed. A 204
        // or a response missing a definite numeric revision carries no
        // usable fact and is simply skipped — never coerced to 0, which
        // would be indistinguishable from "never observed".
        if (pullCtx.userId && planner && typeof planner.revision === "number" && Number.isFinite(planner.revision)) {
          recordObservedServerRevision(pullCtx.userId, pullCtx.profileId, planner.revision);
        }
        if (!isPullCurrent()) return;
        // Extract the plans portion from the combined planner payload.
        const cloud = planner?.plans ?? null;
        // SH.2.2 (Codex P1 "keep raw cloud values for provenance checks"
        // round) — `cloudItemsRawForProvenance` is the LITERAL fetched
        // server value for this domain, untouched by normalizePlanItem()/
        // migrateDayIds() below. Those two transforms can reshape or infer
        // fields (a legacy `type` inferred from `name`, a legacy dayId
        // rewritten) — if the winning candidate and the value isExactCloudValue()
        // compares it against BOTH went through the same transform, a
        // candidate that only equals the TRANSFORMED cloud value (not the
        // server's own literal bytes) could be misrecorded as confirmed
        // server authority for this revision. `cloudItems` (below) remains
        // the normalized value used for winner selection/reconciliation/UI
        // state — only the provenance-check call site uses the raw one.
        const cloudItemsRawForProvenance: unknown[] | null = cloud ? (cloud.items as unknown[]) : null;
        let cloudItems: PlanItem[] | null = null;
        if (cloud) {
          // Phase 8.0.1 — normalize dayIds from cloud before applying to state.
          cloudItems = migrateDayIds((cloud.items as unknown[]).map(normalizePlanItem));
        }
        const cloudDaysOrder = planner?.days;
        // SH.3.2 — dayMeta's own raw cloud value: `undefined` when this
        // response's payload never carried the field at all (legacy/
        // non-participating), a real (possibly empty `{}`) record otherwise.
        // See pickWinningDayMeta()'s own doc for why `undefined` and `{}`
        // must never be conflated.
        const cloudDayMeta = planner?.dayMeta;
        // SH.3.3 — dayParks' own raw cloud value, mirrors cloudDayMeta above.
        const cloudDayParks = planner?.dayParks;

        // SH.2 architecture (Codex P1, 8th round; generalized 9th) — PULL
        // ORDER: resolve EVERY pending op's fate against THIS SAME GET
        // response BEFORE any winner is selected. `opStatuses` is a direct,
        // server-verified fact per op (never inferred from content
        // comparison or timing) — a definitive 204 (`planner` null) is
        // structurally incompatible with any `found` ever being true (see
        // pullPlanner's own doc). See reconcilePendingOperations' own doc in
        // syncHelper.ts for why this must be AWAITED and folded into this
        // pull's baseline HERE, before winner selection, AND for the exact
        // remove-after-promotion rule that keeps an op pending until its
        // confirmed-baseline promotion is durably proven — never
        // speculatively retired ahead of that.
        const opStatuses = planner?.opStatuses ?? [];
        // PULL OUTCOME CONTRACT (Codex P1, 17th round) — reconcilePendingOperations
        // now reports whether this pull may continue past promotion: `true`
        // when nothing needed promoting or promotion durably succeeded,
        // `false` when an accepted beacon's promotion could not be durably
        // proven (see its own doc in syncHelper.ts). Defaults to `true`
        // when there was nothing to reconcile at all (no pending op, or no
        // userId yet) — there is no promotion step to fail in that case.
        // SH.2.6 — `planner` may now be a non-null envelope whose content is
        // unusable (`plans`/`lightning` both null — see pullPlanner's own
        // doc in syncHelper.ts) while still carrying valid revision/
        // opStatuses. reconcilePendingOperations()'s `cloudSnapshot` param
        // needs an actual SyncedPlannerPayload to promote domain facts
        // from, so narrow on `planner.plans` being present (never pass an
        // unusable-content envelope through as if it were a real snapshot)
        // — mirrors every other `planner?.plans`/`planner?.lightning`
        // truthy-check already used below for the exact same reason.
        const promotionOk =
          pullCtx.userId && pendingOpIds.length > 0
            ? await reconcilePendingOperations(
                pullCtx.userId,
                pullCtx.profileId,
                opStatuses,
                planner?.revision ?? null,
                planner?.plans ? planner : null
              )
            : true;
        // A newer pull may have started, or this exact effect instance may
        // have been cleaned up, while the await above was in flight —
        // re-check before this stale pull mutates anything further (Codex
        // P1, 13th round — see isPullCurrent's own doc above).
        if (!isPullCurrent()) return;
        // PULL OUTCOME CONTRACT (Codex P1, 17th round) — an accepted beacon
        // whose promotion could not be durably proven means this pull's own
        // view of confirmed state is not trustworthy: proceeding to winner
        // selection against it risks treating a stale/partial baseline as
        // current truth. Fail the ENTIRE pull closed here — no winner
        // selection, no ownership transfer, no confirmed-baseline commit,
        // no syncReady — leaving the pending op exactly as it already was
        // (reconcilePendingOperations never retires it without durable
        // proof) for a later pull to retry.
        if (!promotionOk) {
          try {
            console.error("SH.2: pull deferred — accepted beacon promotion could not be durably confirmed; pending op retained for retry.");
          } catch {}
          return;
        }
        // This pull's EFFECTIVE baseline for winner selection — SH.2.1
        // STAGE 2, called UNCONDITIONALLY, exactly once, every pull, now
        // that this pull's own authoritative response is known. Codex P1
        // (SH.2.1 P2) — the PREVIOUS version of this call was conditional
        // (`anyAccepted || preFetchGatedDomains.length > 0`), reusing
        // stage 1's frozen (pre-fetch, necessarily `cloudRevision: null`)
        // outcome whenever neither held. That conditional is exactly what
        // let a confirmed fact newer than this pull's OWN response revision
        // slip through un-checked: stage 1 never had a cloudRevision to
        // bound anything against, so skipping stage 2 meant NO revision
        // bound was ever applied for that pull, at all. Since the bound is
        // now enforced INSIDE resolvePostFetchDomainBaseline() itself (see
        // its own doc in syncPayload.ts), stage 2 is unconditionally safe
        // to call every time — a `getConfirmedState()` read newer than this
        // pull's own `cloudRevision` now resolves to "stale-response"
        // rather than being blindly trusted as this pull's baseline, which
        // is what actually closes the 2nd round's original race (an
        // UNRELATED tab's push landing mid-flight can no longer make a
        // stale GET response look "safe to hydrate" — it fails the bound
        // check instead).
        //
        // Explicitly scoped to `pullCtx.userId`/`pullCtx.profileId` (Codex
        // P1, 13th round) — this call happens AFTER the await above, so the
        // live activeUserIdRef/activeProfileIdRef refs could already belong
        // to a newer transition; the isPullCurrent() check just above
        // guards against actually USING a result attributed to the wrong
        // identity, but the identity passed into the read itself must still
        // be THIS pull's own, never whatever is live right now.
        //
        // SH.2.6 P1 (Codex) — `plannerContentUsable` distinguishes a
        // genuine 204 (`planner === null` — nothing stored yet; already
        // correctly handled by cloudRevision === null below) from a 200
        // whose `plannerJson` could not be parsed/validated (`planner`
        // non-null, but `planner.plans` null — see PulledPlannerEnvelope's
        // own doc in syncHelper.ts). Only the SECOND case must force every
        // domain to "unusable-content" via buildPostFetchPullBaseline()'s
        // new gate — a 204 remains exactly as fallback-eligible as before.
        const plannerContentUsable = planner === null || planner.plans !== null;
        const baselineOutcomes = buildPostFetchPullBaseline(
          contentOwnershipMismatch,
          { userId: pullCtx.userId, profileId: pullCtx.profileId },
          planner?.revision ?? null,
          preFetchBaseline,
          plannerContentUsable
        );
        // SH.2.2 (Codex P1 third follow-up round) — freeze the EXACT
        // confirmed-authority identity winner selection is about to use,
        // the ONE time this pull's baseline is actually computed — see
        // revalidateAuthorityBeforeCommit() below and
        // confirmedDomainResultsEqual()'s own doc in syncPayload.ts for how
        // this is later compared against a fresh read immediately before
        // each hydration commit.
        //
        // SH.2.2 ("make confirmed-authority scans atomic" round) — `let`,
        // not `const`, as of this round: PARTIAL-APPLY PROVENANCE (the
        // b84ae8c round, above) records THIS pull's own confirmed-baseline
        // fact for a domain immediately once that domain's own commit
        // succeeds — which durably ADVANCES that domain's confirmed
        // authority to exactly what this pull itself just wrote. Comparing
        // a later domain's fresh read against the ORIGINAL, pre-pull
        // snapshot would then treat this pull's OWN self-caused advance as
        // an external "authority-changed" event and spuriously abort every
        // ordinary successful multi-domain pull the moment it cloud-wins
        // any domain — see ratchetWinnerSelectionAuthority() below, called
        // immediately after each domain's own commitConfirmedBaseline()
        // resolves, for the fix: only THIS field is advanced, to the EXACT
        // fact this pull itself recorded, so subsequent checks correctly
        // see "unchanged from what I established" for a domain this pull
        // already committed, while still detecting a genuinely EXTERNAL
        // change (a different tab/writer) to any OTHER domain, or a further
        // external change to THIS domain beyond what this pull wrote.
        let winnerSelectionAuthority: ConfirmedPlannerState = baselineOutcomes.confirmed;

        // CONFIRMED-STATE CONTRACT (Codex P1, 16th round; conflict recovery
        // added 17th; SH.2.1 P1 enforced by DomainBaselineOutcome's own
        // discriminated union; SH.2.1 P2 adds "stale-response" as a second,
        // equally unusable outcome kind — see UnusableDomain's/
        // collectUnusableDomains's own docs above) — a conflict at ANY
        // domain's newest confirmed revision that this pull could NOT
        // repair, OR a confirmed revision NEWER than this pull's own
        // response, means that domain cannot safely be used as this pull's
        // baseline. Since this page's push always sends plans+lightning+days
        // combined in ONE request, letting winner selection/local writes
        // proceed normally for the OTHER, healthy domains this pull while
        // leaving syncReady closed for the whole page would still risk that
        // a later push bundles the unresolved domain's
        // untouched-but-unverified local content alongside them — so ANY
        // unusable domain bails out the ENTIRE pull here: no winner
        // selection, no local write, no ownership transfer, no
        // confirmed-baseline commit, no syncReady, for ANY domain, this
        // pull. Local storage is left completely untouched (nothing already
        // durably committed is undone — there is simply nothing new to
        // commit). The NEXT pull re-reads confirmed state fresh and
        // proceeds normally the moment a later unambiguous (or, for a
        // stale-response domain, simply a later/equal) revision resolves it
        // — no special "retry" plumbing is needed here for that to happen.
        // One domain's unusable outcome never touches or corrupts the OTHER
        // domains' own confirmed facts (each domain's facts live under a
        // fully independent keyspace — see confirmedFactPrefix's own doc),
        // only defers what THIS pull does with them.
        // SH.2.2 — COMMIT-TIME AUTHORITY & RECONCILIATION RECOVERY. This
        // pull's baseline check above is only ONE point in time; the actual
        // hydration writes below happen after further awaited boundaries
        // (commitLocalDomainRaw per domain), during which confirmed
        // authority can itself advance (e.g. an already-in-flight push —
        // never aborted by cancelScheduledSync(), see its own doc in
        // syncHelper.ts — resolves and confirms a newer revision) without
        // ever touching the canonical storage key commitLocalDomainRaw's
        // own CAS inspects. handlePullDeferral()/revalidateAuthorityBeforeCommit()
        // below are the SHARED mechanism (used identically for the ORIGINAL
        // baseline bail-out here AND for every later re-check immediately
        // before a hydration commit) that keeps a winner PROVISIONAL until
        // the instant it is actually committed — see
        // decideStaleResponseRecovery()'s own SH.2.2 doc in syncPayload.ts
        // for the full architecture this closes. `supersededDomains`
        // accumulates every commit-time supersession this pull observes
        // (confirmed-authority-advanced, reusing the existing
        // "stale-response"/"conflict"/"unusable-response" reasons, AND
        // local-edit CAS supersession, the new "local-edit-superseded"
        // reason) so ONE recovery decision — and at most ONE scheduled
        // replacement pull, deduplicated by the pre-existing
        // staleRetryPendingRef guard — covers every domain that superseded
        // this pull, however many, however they did.
        const supersededDomains: UnusableDomain[] = [];
        // SH.2.2 — PARTIAL-APPLY PROVENANCE (Codex P1 follow-up round).
        // Root cause: a MULTI-DOMAIN pull's confirmed-baseline commit used
        // to be a single call, batched until every domain (items, days,
        // lightning) had attempted its own commit. If domain A committed
        // successfully but a LATER domain's authority check then aborted
        // the rest of this pull (return before reaching that batched
        // call), A's already-durable hydration write got NO matching
        // confirmed-baseline fact. A's disk bytes were real and correct —
        // but the NEXT pull's resolvePostFetchDomainBaseline() (see its
        // own doc in syncPayload.ts) trusts a domain's EXISTING older
        // confirmed fact (if one exists) over any in-memory ref fallback;
        // with no new fact recorded, that older, now-stale value becomes
        // the replacement pull's baseline, diverges from A's already-
        // applied disk content, and gets misread as an unsynced LOCAL
        // EDIT — eligible to be pushed back over cloud state newer than
        // what A itself ever saw.
        //
        // Fix: commitConfirmedBaseline() is now called PER DOMAIN,
        // immediately once that domain's OWN eligibility is fully known —
        // never batched until the whole pull finishes. Each domain's
        // eligibility (itemsCloudWon/primaryPersistSucceeded for items;
        // the days-specific conditions; lightningHydrationWritten) only
        // ever depends on THIS OR AN EARLIER domain's own outcome, never a
        // LATER one — so recording immediately changes nothing about
        // which facts get recorded, only WHEN, closing the gap without
        // weakening any existing eligibility rule. commitConfirmedBaseline
        // itself has no internal `await` (see its own doc in
        // syncHelper.ts), so firing it with `void` here still lands the
        // localStorage write synchronously, before this function's next
        // statement runs — no race with a later domain's own authority
        // check or with handlePullDeferral()'s retry scheduling. A domain
        // that never reached this point (the pull aborted before its own
        // commit ran) correctly gets no fact — there is nothing durable to
        // describe yet.
        function handlePullDeferral(unusable: UnusableDomain[]): void {
          if (unusable.length === 0) return;
          for (const u of unusable) {
            try {
              if (u.reason === "conflict") {
                console.error(
                  `SH.2: pull deferred — ${u.domain}'s confirmed state is conflicted at revision ${u.revision}.`
                );
              } else if (u.reason === "stale-response") {
                console.error(
                  `SH.2.1: pull deferred — ${u.domain}'s confirmed state is already at revision ${u.confirmedRevision}, newer than this pull's own response (revision ${u.cloudRevision}); refusing to hydrate an older response over it. Scheduling a replacement pull.`
                );
              } else if (u.reason === "unusable-response") {
                console.error(
                  `SH.2.1: pull deferred — ${u.domain}'s confirmed state is at revision ${u.confirmedRevision}, but this pull's own response carried no usable revision (204/unparseable); refusing to hydrate an unusable response. Not retrying automatically.`
                );
              } else if (u.reason === "unusable-content") {
                console.error(
                  `SH.2.6: pull deferred — ${u.domain}'s response carried revision ${u.cloudRevision ?? "none"}, but the planner content itself was unreadable/unexpected-shaped; refusing to hydrate or open the push gate from unverified content. Not retrying automatically.`
                );
              } else if (u.reason === "authority-changed") {
                console.error(
                  `SH.2.2: pull deferred — ${u.domain}'s confirmed authority changed from revision ${u.previousRevision ?? "none"} to ${u.currentRevision ?? "none"} since this pull selected its winner; refusing to commit a winner that was never recomputed against the new authority. Scheduling a replacement pull.`
                );
              } else if (u.reason === "authority-unavailable") {
                console.error(
                  `SH.2.2: pull deferred — ${u.domain}'s confirmed authority could not be established atomically (Web Locks unavailable); refusing to commit a winner whose authority cannot be safely verified. Not retrying automatically — this is a permanent environment limitation.`
                );
              } else if (u.reason === "provenance-write-failed") {
                console.error(
                  `SH.2.2: pull deferred — ${u.domain}'s confirmed-authority or hydration-provenance fact could not be durably recorded (write failure or cross-tab conflict); refusing to advance ownership/syncReady past an unrecorded winner. Not retrying automatically.`
                );
              } else {
                console.error(
                  `SH.2.2: pull deferred — ${u.domain}'s local hydration commit was superseded by a newer local edit; the edit survives untouched. Scheduling a replacement pull.`
                );
              }
            } catch {}
          }
          // SH.2.1 (stale-response)/SH.2.2 (local-edit-superseded,
          // authority-changed) — see decideStaleResponseRecovery()'s own
          // doc in syncPayload.ts for the full, shared retry-eligibility
          // rule. `isPullCurrent()` and
          // `!staleRetryPendingRef.current` together are what keep this to
          // exactly ONE scheduled replacement, no matter how many times or
          // from how many call sites this function is invoked for the SAME
          // pull. Bumping staleRetryTick is the ONLY action taken — no
          // local write, no syncReady change, no hydration.
          if (
            isPullCurrent() &&
            !staleRetryPendingRef.current &&
            decideStaleResponseRecovery(unusable) === "retry"
          ) {
            staleRetryPendingRef.current = true;
            setStaleRetryTick((t) => t + 1);
          }
        }
        // SH.2.2 (Codex P1 third follow-up round) — "Reject any changed
        // confirmed baseline before commit." Compares a FRESH
        // getConfirmedState() read against `winnerSelectionAuthority` — the
        // EXACT ConfirmedDomainResult winner selection actually used for
        // each domain, frozen once above — via confirmedDomainResultsEqual()
        // (syncPayload.ts). This is a STRICTER, DIFFERENT question than the
        // original "is the current state still usable relative to this
        // pull's own cloudRevision" (that question could pass even when
        // authority had genuinely moved to a newer-but-still-usable value
        // the winner was never recomputed against — see this function's own
        // history and confirmedDomainResultsEqual()'s doc in syncPayload.ts
        // for the full root-cause). No longer calls
        // buildPostFetchPullBaseline()/collectUnusableDomains() at all: a
        // domain whose confirmed authority is IDENTICAL to what winner
        // selection used is, by construction, exactly as usable as it was
        // already proven to be at the original baseline check (this pull's
        // own cloudRevision never changes), so no separate usability
        // re-derivation — and no repeated clearRefOnFallbackMismatch() side
        // effect — is needed here anymore. Cheap: a synchronous localStorage
        // scan, never a fetch — never polling.
        function authorityRevisionOf(result: ConfirmedDomainResult<unknown>): number | null {
          if (result.status === "confirmed") return result.fact.revision;
          if (result.status === "conflict") return result.revision;
          return null;
        }
        // SH.2.2 ("stop adding isolated authority checks — consolidate
        // hydration commit semantics" round) — REPLACES the previous
        // three-separate-lock-cycle pattern (a pre-commit
        // revalidateAuthorityBeforeCommit() check, commitLocalDomainRaw()'s
        // own in-lock isAuthorityStillValid re-check, and a post-commit
        // reread-and-ratchet of "whatever confirmed authority is current
        // now") with ONE call into commitDomainHydration() (syncHelper.ts),
        // which holds confirmedAuthorityLockName()'s lock for the WHOLE
        // critical section — authority validation, the canonical CAS
        // write, and (when eligible) the provenance/confirmed-fact write —
        // and returns the EXACT authority state this call itself
        // established. See that function's own doc for the full
        // architecture and why no external writer for this (userId,
        // profileId) can ever land between any two of those steps anymore.
        // `provenance`, when non-null, mirrors the OLD recordDomainProvenance()
        // call's own arguments exactly — `candidateValue`/`cloudValue` decide
        // confirmed-authority vs. hydration-provenance via isExactCloudValue()
        // (unchanged); `confirmedValue`/`hydrationValue` are the exact
        // values recorded on each branch. Pass `null` when this domain's
        // OWN eligibility gate (computed from information already known
        // BEFORE this call — never this call's own not-yet-known outcome)
        // says nothing should be recorded either way; the commit still
        // happens, simply without any provenance write.
        async function commitDomain(
          domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks",
          key: string,
          expectedPreviousRaw: string | null,
          nextRaw: string,
          provenance:
            | null
            | {
                candidateValue: unknown;
                cloudValue: unknown;
                confirmedValue: unknown;
                hydrationValue: unknown;
              }
        ): Promise<{ result: DomainHydrationCommitResult; deferralReasons: UnusableDomain[] }> {
          const expectedAuthority = winnerSelectionAuthority[domain];
          const result = await commitDomainHydration({
            userId: pullCtx.userId,
            profileId: pullCtx.profileId,
            domain,
            key,
            expectedPreviousRaw,
            nextRaw,
            isStillValid: isPullCurrent,
            expectedAuthority,
            provenance:
              provenance && planner?.revision != null
                ? {
                    revision: planner.revision,
                    isPureCloudValue: isExactCloudValue(provenance.candidateValue, provenance.cloudValue),
                    confirmedValue: provenance.confirmedValue,
                    hydrationValue: provenance.hydrationValue,
                  }
                : null,
          });
          if (result.authority) {
            winnerSelectionAuthority = { ...winnerSelectionAuthority, [domain]: result.authority[domain] };
          }
          const deferralReasons: UnusableDomain[] =
            result.status === "authority-changed"
              ? [
                  {
                    domain,
                    reason: "authority-changed",
                    previousRevision: authorityRevisionOf(expectedAuthority),
                    currentRevision: result.authority ? authorityRevisionOf(result.authority[domain]) : null,
                  },
                ]
              : result.status === "provenance-write-failed"
              ? [{ domain, reason: "provenance-write-failed" }]
              : [];
          return { result, deferralReasons };
        }

        const unusableDomains = collectUnusableDomains(baselineOutcomes);
        if (unusableDomains.length > 0) {
          handlePullDeferral(unusableDomains);
          return;
        }
        // Every outcome above is now proven usable — safe to read `.value`
        // off each. requireResolvedValue() enforces this via the type
        // system rather than trusting the caller to have checked.
        const effectiveBaseline = {
          items: requireResolvedValue(baselineOutcomes.items),
          days: requireResolvedValue(baselineOutcomes.days),
          dayMeta: requireResolvedValue(baselineOutcomes.dayMeta),
          dayParks: requireResolvedValue(baselineOutcomes.dayParks),
          lightningRaw: requireResolvedValue(baselineOutcomes.lightningRaw),
        };

        // SH.2 architecture — read CURRENT local state fresh, right now, for
        // both domains this page owns. This is what actually closes the
        // Codex findings: a domain's winner is determined by comparing this
        // fresh read against a STABLE baseline (never reset merely because
        // this effect re-ran), not by consulting a flag that could have
        // been reset or never set at all. See pickWinningItems/
        // pickWinningDays/reconcilePlannerSnapshot in crossDayChecks.ts
        // (and their DEV_*_CASES) for the full model and its regression
        // cases.
        //
        // SH.2.1 P3 — TWO DELIBERATELY SEPARATE reads per domain now, never
        // conflated (see resolveEffectiveDurableRaw's own doc in
        // syncPayload.ts for the full rationale this closes):
        //   • `currentItemsRaw`/`currentDaysRaw`/`currentLightningRaw` —
        //     the LITERAL canonical key's raw bytes, read via a plain
        //     localStorage.getItem(). Used ONLY as commitLocalDomainRaw's
        //     `expectedPreviousRaw` CAS argument below — a write-safety
        //     concern ("did the CANONICAL KEY change since I looked"),
        //     unrelated to authority, and this is the one place a literal
        //     canonical read remains correct: the CAS's own internal
        //     re-check always re-reads the canonical key too, so both sides
        //     of that comparison must speak the same literal-bytes
        //     language.
        //   • `current{Items,Days}`/`currentLightningRawDurable` — THE
        //     authority-bearing reads, via loadEffectiveDurablePlanItems()/
        //     loadEffectiveDurableDays()/readLatestDurableValue() (never a
        //     raw canonical read): these
        //     prefer a surviving local-edit fact over the canonical key,
        //     exactly like the unload/push path already does, so a fact the
        //     documented cross-tab hydration race left stranded ahead of a
        //     stale canonical key is never invisible to THIS pull's own
        //     winner selection. Used for `changedLocally`/winner selection
        //     below (`itemsForComparison`/`daysForComparison`/
        //     `lightningRawForComparison`) — never for the CAS.
        // Neither is ever substituted for the ownership-mismatch case below
        // — that substitution only changes which winner conflict resolution
        // picks, never what "has disk changed since we looked" (the CAS) or
        // "what is durably true locally right now" (authority) mean.
        const currentItemsRaw = localStorage.getItem(planKeyRef.current);
        const currentItems = migrateDayIds(loadEffectiveDurablePlanItems(planKeyRef.current));
        const currentDaysRaw = localStorage.getItem(daysKeyRef.current);
        const currentDays = loadEffectiveDurableDays(daysKeyRef.current);
        // SH.3.2 — same two-read split as items/days above, applied to the
        // newly synced dayMeta domain.
        const currentDayMetaRaw = localStorage.getItem(dayMetaKeyRef.current);
        const currentDayMeta = loadEffectiveDurableDayMeta(dayMetaKeyRef.current);
        // SH.3.3 — same two-read split as dayMeta above, applied to the
        // newly synced dayParks domain.
        const currentDayParksRaw = localStorage.getItem(dayParksKeyRef.current);
        const currentDayParks = loadEffectiveDurableDayParks(dayParksKeyRef.current);
        const currentLightningRaw = localStorage.getItem(lightningKeyRef.current);
        const currentLightningRawDurable = readLatestDurableValue(lightningKeyRef.current);

        // SH.2 architecture (Codex P1, 5th round) — AUTHENTICATED CONFLICT
        // SESSION substitution: when this transition's ownership check
        // (above) found the raw content in storage attributed to a
        // DIFFERENT, known identity, none of the real reads above may be
        // trusted as evidence of THIS identity's own local edit — doing so
        // is exactly the misclassification Codex flagged. Every "current"
        // fed into a conflict decision below is instead forced to equal
        // THIS pull's own frozen baseline, so changedLocally computes to
        // false deterministically for every domain: cloud wins outright
        // wherever cloud has data (the actual overwrite this finding
        // reported becomes impossible), and where cloud has no data
        // either, the pull simply falls through to baseline's own value
        // (this identity's real last-confirmed state, or an untouched
        // fallback-ref value) instead of adopting the foreign content.
        // Raw storage bytes themselves are never touched by this
        // substitution — only what THIS pull treats as "current" for
        // comparison purposes; the write-skip checks above/below still
        // compare against the REAL on-disk values, so a resolved winner
        // that legitimately differs from contaminated storage still
        // actually overwrites it.
        // SH.2.2 (Codex P1 "authority vs. hydration-provenance" round) —
        // HYDRATION-PROVENANCE SUBSTITUTION: the SAME mechanism the
        // ownership-mismatch substitution immediately above already uses
        // (a "current" value that cannot be trusted as genuine local
        // intent gets replaced with baseline, before changedLocally is
        // ever computed) — a different reason this time. See
        // hasHydrationProvenanceMatch's own doc in syncHelper.ts for the
        // full rationale: if this domain's fresh disk read differs from
        // this pull's own baseline, but an EARLIER (possibly now-
        // abandoned) pull already recorded a hydration-provenance fact, at
        // a revision no newer than THIS pull's own cloudRevision, whose
        // value matches disk EXACTLY, that divergence is recognized as an
        // earlier pull's own hydration output — never an unsynced user
        // edit — so `changedLocally` computes false and a fresh
        // reconciliation below is free to redo the same work cleanly,
        // rather than treating stale hydration bytes as protected local
        // intent eligible to be pushed. A genuine, still-unresolved local
        // edit is unaffected — but NOT merely because its bytes are
        // unlikely to coincidentally match a prior reconciliation: SH.2.2
        // (Codex P1 "hydration-provenance causality" round) makes this a
        // STRUCTURAL guarantee, not a probabilistic one. An edit that
        // reverts to content byte-identical to some earlier hydration
        // output — undo, or simply editing back to the same state — is
        // still a genuine, newer edit, and value-only matching alone
        // cannot tell the difference from stale hydration bytes. The fix:
        // hasSurvivingEditFact(key) is checked FIRST and is an ABSOLUTE
        // VETO — hydration provenance is consulted ONLY when NO local-edit
        // fact currently survives for this domain's canonical key at all.
        // LOCAL-EDIT FACT LIFECYCLE (commitLocalDomainRaw's own doc)
        // guarantees any successful hydration commit already retired every
        // edit fact it captured, so a fact surviving here can only be
        // NEWER than the last hydration commit — never a leftover from
        // one — meaning "no surviving edit fact" is exactly the causal
        // signal "the most recent durable-authority-changing event for
        // this key WAS a hydration commit, not a user edit" this round
        // requires. This makes hydration provenance mean "still causally
        // attributable to hydration", not merely "byte-matches something
        // hydration once produced". Uses the SAME wrapped shape
        // recordDomainProvenance() below writes, so write and match sides
        // always compare apples to apples.
        const itemsHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(planKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "plans",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            { version: SCHEMA_VERSION, items: currentItems }
          );
        const daysHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(daysKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "days",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            currentDays
          );
        const dayMetaHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(dayMetaKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "dayMeta",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            currentDayMeta
          );
        // SH.3.3 — dayParks' own hydration-provenance check, mirrors dayMeta
        // above.
        const dayParksHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(dayParksKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "dayParks",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            currentDayParks
          );
        const lightningHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(lightningKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "lightning",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            { version: 1, items: parseLightningRawItems(currentLightningRawDurable) }
          );
        const itemsForComparison =
          contentOwnershipMismatch || itemsHydrationExplained ? effectiveBaseline.items : currentItems;
        const daysForComparison =
          contentOwnershipMismatch || daysHydrationExplained ? effectiveBaseline.days : currentDays;
        const dayMetaForComparison =
          contentOwnershipMismatch || dayMetaHydrationExplained ? effectiveBaseline.dayMeta : currentDayMeta;
        const dayParksForComparison =
          contentOwnershipMismatch || dayParksHydrationExplained ? effectiveBaseline.dayParks : currentDayParks;
        const lightningRawForComparison =
          contentOwnershipMismatch || lightningHydrationExplained
            ? effectiveBaseline.lightningRaw
            : currentLightningRawDurable;

        // SH.2 architecture (Codex P1, 2nd round) — resolve the SIBLING
        // (Lightning) dataset's own local-vs-cloud CANDIDATE (winning
        // items, before removed-day sanitization) EARLY, so
        // reconcilePlannerSnapshot below can reconcile it structurally
        // alongside Plans' own items — not just extend days[] with its
        // day IDs. Same baseline-comparison model as Plans' own domains: a
        // fresh raw read compared against effectiveBaseline.lightningRaw
        // (this pull's causal baseline, advanced ahead of any pre-fetch
        // freeze if an accepted beacon was just resolved above) tells
        // whether Lightning changed since this pull started.
        const lightningChangedLocally = lightningRawForComparison !== effectiveBaseline.lightningRaw;
        // The candidate Lightning items are whichever content would win
        // for that domain this pull: cloud's, if Lightning didn't change
        // locally AND a valid cloud payload exists; otherwise the current
        // (preserved, or substituted-to-baseline) content. reconcilePlannerSnapshot
        // below is what actually decides whether any of these survive
        // sanitization.
        const lightningCandidateItems: unknown[] =
          !lightningChangedLocally && planner?.lightning
            ? (planner.lightning.items as unknown[])
            : parseLightningRawItems(lightningRawForComparison);

        const { items: itemsCandidate, changedLocally: itemsChangedLocally } = pickWinningItems(
          effectiveBaseline.items,
          itemsForComparison,
          cloudItems
        );
        const { days: daysCandidate, changedLocally: daysChangedLocally } = pickWinningDays(
          effectiveBaseline.days,
          daysForComparison,
          cloudDaysOrder
        );
        // SH.3.2 — dayMeta's own local-vs-cloud winner, same "local wins
        // whenever a fresh read differs from the stable baseline" rule as
        // days/items above. Unlike items/lightning, dayMeta is never
        // structurally reconciled against the sibling dataset — it only
        // ever needs pruning against the FINAL winningDays (below, once
        // known) to preserve the "dayMeta entries only belong to valid
        // durable day IDs" invariant.
        const { dayMeta: dayMetaCandidate, changedLocally: dayMetaChangedLocally } = pickWinningDayMeta(
          effectiveBaseline.dayMeta,
          dayMetaForComparison,
          cloudDayMeta
        );
        // SH.3.3 — dayParks' own local-vs-cloud winner, mirrors dayMeta's
        // own comment above exactly: never structurally reconciled against
        // the sibling dataset, only pruned against the FINAL winningDays
        // below.
        const { dayParks: dayParksCandidate, changedLocally: dayParksChangedLocally } = pickWinningDayParks(
          effectiveBaseline.dayParks,
          dayParksForComparison,
          cloudDayParks
        );
        // Structural reconciliation (Codex P1, 4th round) — reconciles
        // BOTH domains that will actually be persisted this pull, not just
        // Plans' own items plus a derived Lightning day-id list: Plans'
        // itemsCandidate/itemsChangedLocally is trusted outright when
        // locally-won (never filtered merely because winningDays omits a
        // day it references — reconciled back in instead); Lightning's
        // lightningCandidateItems/lightningChangedLocally get the SAME
        // two-way treatment for ITS actual items, not merely its day IDs —
        // a stale (cloud/unchanged) Lightning item referencing a day the
        // winning days[] removed is now filtered OUT of the returned
        // siblingItems array itself, closing the gap where such an item
        // could survive verbatim in Lightning's own persisted storage even
        // after its day was correctly dropped from days[] — see
        // reconcilePlannerSnapshot's own doc for the full rule.
        const { items: winningPlanItems, siblingItems: winningLightningItems, days: winningDays } =
          reconcilePlannerSnapshot(
            { items: itemsCandidate, changedLocally: itemsChangedLocally },
            { items: lightningCandidateItems, changedLocally: lightningChangedLocally },
            effectiveBaseline.days,
            daysCandidate
          );

        // SH.2 architecture (Codex P1, 12th round) — LOCAL-DOMAIN COMMIT.
        // Every winning domain this pull persists now goes through the SAME
        // shared primitive (commitLocalDomainRaw — see its own doc in
        // syncHelper.ts) instead of a bespoke read-current/choose-winner/
        // setItem sequence per domain. That primitive re-reads the ACTUAL
        // durable value immediately before writing (never trusts
        // itemsRef.current/daysRef.current — Codex finding #2: React state
        // can already equal a prior failed write's intended value while
        // disk stays stale) and writes only when the durable value there
        // still equals the raw bytes captured just above
        // (currentItemsRaw/currentDaysRaw/currentLightningRaw) — Codex
        // finding #1: a same-tab or cross-tab write landing between that
        // capture and this commit is detected and this pull's write is
        // abandoned rather than clobbering it. `primaryPersistSucceeded`/
        // `daysWriteFailed`/`hydrationSucceeded` are derived from the
        // commit's reported outcome (never React memory) via
        // isLocalDomainCommitSuccess — only "committed" (a real write
        // landed) or "noop" (the durable value already equalled the
        // winner) count as success; "superseded" (a newer local write won
        // the race — see that writer's own reactive path, e.g. the
        // 'storage' listener below, for how this tab's UI catches up to
        // it) and "failed" (a real localStorage exception) both block
        // ownership/syncReady/confirmed-baseline advancement for that
        // domain, same as any other persistence failure always has. Every
        // domain's commit is attempted unconditionally (the primitive's own
        // fresh read decides noop-vs-write) rather than gated on a
        // pre-computed "does this differ" check — that pre-check was
        // exactly Codex finding #2's shape when it consulted React state
        // instead of disk.
        const nextItemsRaw = JSON.stringify({ version: SCHEMA_VERSION, items: winningPlanItems });
        // Cloud "won" the items domain when local hadn't changed and a
        // valid cloud payload existed — computed BEFORE the commit itself
        // (a pure baseline comparison) so it can double as commitDomain()'s
        // own provenance-eligibility gate.
        const itemsCloudWon = !itemsChangedLocally && cloudItems !== null;
        const { result: itemsCommit, deferralReasons: itemsDeferralReasons } = await commitDomain(
          "plans",
          planKeyRef.current,
          currentItemsRaw,
          nextItemsRaw,
          itemsCloudWon
            ? {
                candidateValue: winningPlanItems,
                // SH.2.2 "keep raw cloud values for provenance checks"
                // round — the LITERAL fetched server value, not the
                // normalized `cloudItems` winner-selection uses. See
                // `cloudItemsRawForProvenance`'s own doc above.
                cloudValue: cloudItemsRawForProvenance,
                confirmedValue: { version: SCHEMA_VERSION, items: winningPlanItems },
                hydrationValue: { version: SCHEMA_VERSION, items: winningPlanItems },
              }
            : null
        );
        // Codex P1 fix (13th round) — re-check after EVERY awaited local-
        // domain commit, before using its result for anything: a stale
        // continuation must never advance React state or go on to the next
        // domain's commit. This is what makes "cancellation between the
        // first and second awaited domain commit" (required case 4) stop
        // the REMAINING commits/ownership/confirmation/gate work entirely —
        // nothing already durably committed above is undone, since it was
        // genuinely valid the moment it landed.
        if (!isPullCurrent()) return;
        // SH.2.2 — confirmed authority regressed while this commit was
        // queued for commitDomainHydration()'s lock: never write, never
        // retire edit facts (that function's own held lock already
        // guaranteed this) — bail out the ENTIRE remaining pull.
        if (itemsCommit.status === "authority-changed") {
          handlePullDeferral([...supersededDomains, ...itemsDeferralReasons]);
          return;
        }
        const itemsCommitStatus = itemsCommit.status;
        // SH.2.4.1 (Codex P1 "provenance failure must not mask primary
        // hydration success" round) — derived from `primaryCommitStatus`,
        // NOT `status` directly: a provenance/confirmed-fact write that
        // fails AFTER the canonical commit already landed downgrades
        // `status` to "provenance-write-failed" without undoing that
        // commit (see DomainHydrationCommitResult's own doc in
        // syncHelper.ts). Using `status` here would wrongly skip the
        // `setItems` reconciliation below even though the winner is
        // already durably on disk — the exact bug this round closes.
        const primaryPersistSucceeded = itemsCommit.primaryCommitStatus !== null;
        // SH.2.2 — a "superseded" outcome means a genuine local edit landed
        // after winner selection but before this write; the edit itself is
        // untouched (commitDomainHydration() never wrote over it — CAS
        // protection unchanged). What was previously MISSING is recorded
        // here: this domain's supersession is accumulated so the recovery
        // check at the end of this pull schedules exactly one replacement.
        // Never recorded for "failed"/"aborted"/"unavailable" — a genuine
        // persistence failure must stay fail-closed, never auto-retried as
        // if it were a benign local-edit race.
        if (itemsCommitStatus === "superseded") {
          supersededDomains.push({ domain: "plans", reason: "local-edit-superseded" });
        }
        // Only touch React state once the durable write is confirmed (or
        // confirmed unnecessary) AND the winning result actually differs
        // from what's already rendered — avoids an unnecessary re-render on
        // an ordinary no-conflict pull, and never shows the user a winner
        // that did NOT actually survive onto disk.
        if (primaryPersistSucceeded && JSON.stringify(winningPlanItems) !== JSON.stringify(itemsRef.current)) {
          reseedNextId(winningPlanItems);
          // SH.4.1a Codex P1 follow-up — this mirrors bytes commitDomainHydration
          // ABOVE already durably committed via the CAS-protected hydration
          // path into React state; it is not a user edit. The generic
          // auto-persist effect this setItems() triggers must not attribute
          // ownership for it. See pendingNonUserItemsPersistRef's own doc.
          pendingNonUserItemsPersistRef.current = true;
          setItems(winningPlanItems);
        }
        if (itemsCloudWon) {
          // Codex P1 fix (7th round; commit outcome generalized 12th) —
          // only trust winningPlanItems as the new fallback baseline when
          // it is actually durably confirmed on disk (committed or noop) —
          // never point this ref at content that failed to persist or lost
          // a commit race, which would desynchronize it from the real
          // on-disk value for the rest of this mount.
          if (primaryPersistSucceeded) {
            itemsBaselineRef.current = winningPlanItems;
            // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above
            // already attempted to record Plans' winning value as
            // CONFIRMED SERVER AUTHORITY or hydration provenance, whichever
            // applies (see isExactCloudValue()'s own doc in
            // syncPayload.ts). A "provenance-write-failed" outcome must
            // fail this pull closed BEFORE ownership/syncReady/push, same
            // as before.
            if (itemsCommit.status === "provenance-write-failed") {
              handlePullDeferral([...supersededDomains, ...itemsDeferralReasons]);
              return;
            }
          }
          // Phase 7.3.6: if no explicit session context exists, allow the
          // items-watcher to re-run inference once on the authoritative
          // cloud dataset. The mount-time inference ran on stale local
          // plans; the cloud pull is the definitive source for this load.
          if (!readSessionContext(resortKeyRef.current, parkKeyRef.current).exists) {
            contextInferredRef.current = false;
            // If the cloud pull cleared all items, this page is effectively
            // in a fresh-import-ready state. Reset the mount-count guard so
            // a subsequent import correctly triggers inference.
            if (winningPlanItems.length === 0) {
              initialItemCountRef.current = 0;
            }
          }
        }

        // Days domain — same shared commit primitive as Plans' own items.
        const nextDaysRaw = JSON.stringify(winningDays);
        const daysProvenanceEligible =
          itemsCloudWon && primaryPersistSucceeded && !lightningChangedLocally && !daysChangedLocally;
        const { result: daysCommit, deferralReasons: daysDeferralReasons } = await commitDomain(
          "days",
          daysKeyRef.current,
          currentDaysRaw,
          nextDaysRaw,
          daysProvenanceEligible
            ? {
                candidateValue: winningDays,
                cloudValue: cloudDaysOrder ?? null,
                confirmedValue: winningDays,
                hydrationValue: winningDays,
              }
            : null
        );
        if (!isPullCurrent()) return;
        // SH.2.2 — see the identical checkpoint above the items commit for
        // the full rationale.
        if (daysCommit.status === "authority-changed") {
          handlePullDeferral([...supersededDomains, ...daysDeferralReasons]);
          return;
        }
        const daysCommitStatus = daysCommit.status;
        // SH.2.4.1 — see itemsCommit's own `primaryPersistSucceeded` doc
        // above: derived from `primaryCommitStatus`, not `status`, so a
        // provenance failure after a successful canonical write doesn't
        // skip `setDays` below. The explicit `daysCommit.status ===
        // "provenance-write-failed"` check further down still defers the
        // pull (fail closed) before syncReady/ownership are ever reached.
        const daysWriteFailed = daysCommit.primaryCommitStatus === null;
        if (daysCommitStatus === "superseded") {
          supersededDomains.push({ domain: "days", reason: "local-edit-superseded" });
        }
        if (!daysWriteFailed && winningDays.join(",") !== daysRef.current.join(",")) {
          setDays(winningDays);
          // Revalidate activeDayId against the newly winning order: another
          // device may have removed the day this device currently has
          // active (e.g. Remove Day there, synced here). Mirrors the exact
          // same fallback handleRemoveDay already uses locally — if the
          // active ID is still present, leave it; otherwise fall back to
          // the new order's first (positional Day 1) entry. Reads
          // activeDayIdRef (not the closure `activeDayId`) since this async
          // callback's closure could otherwise be stale relative to a
          // day-tab switch the user made while the pull was in flight.
          if (!winningDays.includes(activeDayIdRef.current)) {
            setActiveDayId(winningDays[0]);
            saveActiveDayId(winningDays[0], activeDayKeyRef.current);
          }
        }
        // Days FALLBACK baseline updates only when NEITHER domain had a
        // local, unconfirmed change this pull — i.e. winningDays is
        // entirely cloud-sourced (including any additive extension, since
        // that extension was itself derived from cloud-sourced winning
        // items) — AND the days write itself durably succeeded. If either
        // domain won locally, any extension may be locally sourced too;
        // leave this fallback stale so a later pull (absent a genuine
        // confirmed snapshot by then) keeps protecting it rather than
        // assuming it's safe.
        if (itemsCloudWon && !daysChangedLocally && !daysWriteFailed) {
          daysBaselineRef.current = winningDays;
        }

        // SH.3.2 — dayMeta domain: same shared commit primitive as Plans'
        // own items/days, gated on `!daysWriteFailed` (winningDays is only
        // authoritative once the days write itself durably landed — pruning
        // dayMeta against a winner that lost its own commit race would
        // reconcile against a value that never became authoritative, same
        // rationale as reconcileAnnotationsForDays()'s own gating below).
        // Pruned against winningDays HERE, via the same pruneOrphanedDayRecord()
        // SH.3.1 already uses locally, so the "dayMeta entries only belong
        // to valid durable day IDs" invariant holds for the CLOUD-SYNCED
        // value too — regardless of whether dayMeta itself won locally or
        // cloud, and regardless of whether the raw cloud value referenced a
        // day this pull's own winningDays no longer contains. Runs BEFORE
        // reconcileAnnotationsForDays() below so that local backstop
        // (dayParks/dayAutoFallbacks, and dayMeta redundantly/harmlessly)
        // observes already-pruned dayMeta content rather than racing this
        // commit's own CAS.
        let dayMetaWriteFailed = false;
        if (!daysWriteFailed) {
          const prunedDayMeta = pruneOrphanedDayRecord(dayMetaCandidate, winningDays).result;
          const nextDayMetaRaw = JSON.stringify(prunedDayMeta);
          // Cloud "won" the dayMeta domain when local hadn't changed and
          // this response actually carried a dayMeta value (present, even
          // {} — see pickWinningDayMeta()'s own doc for why `undefined`
          // never counts). Mirrors itemsCloudWon/lightningCloudSourced's own
          // per-domain pattern.
          const dayMetaCloudWon = !dayMetaChangedLocally && cloudDayMeta !== undefined;
          const { result: dayMetaCommit, deferralReasons: dayMetaDeferralReasons } = await commitDomain(
            "dayMeta",
            dayMetaKeyRef.current,
            currentDayMetaRaw,
            nextDayMetaRaw,
            dayMetaCloudWon
              ? {
                  candidateValue: prunedDayMeta,
                  cloudValue: cloudDayMeta ?? null,
                  confirmedValue: prunedDayMeta,
                  hydrationValue: prunedDayMeta,
                }
              : null
          );
          if (!isPullCurrent()) return;
          // SH.2.2 — see the identical checkpoint above the items/days
          // commits for the full rationale.
          if (dayMetaCommit.status === "authority-changed") {
            handlePullDeferral([...supersededDomains, ...dayMetaDeferralReasons]);
            return;
          }
          const dayMetaCommitStatus = dayMetaCommit.status;
          dayMetaWriteFailed = dayMetaCommit.primaryCommitStatus === null;
          if (dayMetaCommitStatus === "superseded") {
            supersededDomains.push({ domain: "dayMeta", reason: "local-edit-superseded" });
          }
          if (!dayMetaWriteFailed && JSON.stringify(prunedDayMeta) !== JSON.stringify(dayMetaRef.current)) {
            setDayMeta(prunedDayMeta);
          }
          if (dayMetaCloudWon && !dayMetaWriteFailed) {
            dayMetaBaselineRef.current = prunedDayMeta;
          }
          // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
          // attempted to record dayMeta's own confirmed-baseline fact or
          // hydration provenance, whichever applies.
          if (dayMetaCommit.status === "provenance-write-failed") {
            handlePullDeferral([...supersededDomains, ...dayMetaDeferralReasons]);
            return;
          }
        }

        // SH.3.3 — dayParks domain: same shared commit primitive as Plans'
        // own items/days/dayMeta, gated on `!daysWriteFailed` (winningDays is
        // only authoritative once the days write itself durably landed —
        // mirrors dayMeta's own gating comment above exactly). Pruned against
        // winningDays HERE, via the same pruneOrphanedDayRecord() SH.3.1
        // already uses locally, so the "dayParks entries only belong to
        // valid durable day IDs" invariant holds for the CLOUD-SYNCED value
        // too — regardless of whether dayParks itself won locally or cloud.
        // Runs BEFORE reconcileAnnotationsForDays() below so that local
        // backstop (dayAutoFallbacks, and dayParks/dayMeta redundantly/
        // harmlessly) observes already-pruned dayParks content rather than
        // racing this commit's own CAS.
        let dayParksWriteFailed = false;
        if (!daysWriteFailed) {
          const prunedDayParks = pruneOrphanedDayRecord(dayParksCandidate, winningDays).result;
          const nextDayParksRaw = JSON.stringify(prunedDayParks);
          // Cloud "won" the dayParks domain when local hadn't changed and
          // this response actually carried a dayParks value (present, even
          // {} — see pickWinningDayParks()'s own doc for why `undefined`
          // never counts). Mirrors dayMetaCloudWon's own per-domain pattern.
          const dayParksCloudWon = !dayParksChangedLocally && cloudDayParks !== undefined;
          const { result: dayParksCommit, deferralReasons: dayParksDeferralReasons } = await commitDomain(
            "dayParks",
            dayParksKeyRef.current,
            currentDayParksRaw,
            nextDayParksRaw,
            dayParksCloudWon
              ? {
                  candidateValue: prunedDayParks,
                  cloudValue: cloudDayParks ?? null,
                  confirmedValue: prunedDayParks,
                  hydrationValue: prunedDayParks,
                }
              : null
          );
          if (!isPullCurrent()) return;
          // SH.2.2 — see the identical checkpoint above the items/days/
          // dayMeta commits for the full rationale.
          if (dayParksCommit.status === "authority-changed") {
            handlePullDeferral([...supersededDomains, ...dayParksDeferralReasons]);
            return;
          }
          const dayParksCommitStatus = dayParksCommit.status;
          dayParksWriteFailed = dayParksCommit.primaryCommitStatus === null;
          if (dayParksCommitStatus === "superseded") {
            supersededDomains.push({ domain: "dayParks", reason: "local-edit-superseded" });
          }
          if (!dayParksWriteFailed && JSON.stringify(prunedDayParks) !== JSON.stringify(dayParksRef.current)) {
            setDayParks(prunedDayParks);
          }
          if (dayParksCloudWon && !dayParksWriteFailed) {
            dayParksBaselineRef.current = prunedDayParks;
          }
          // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
          // attempted to record dayParks' own confirmed-baseline fact or
          // hydration provenance, whichever applies.
          if (dayParksCommit.status === "provenance-write-failed") {
            handlePullDeferral([...supersededDomains, ...dayParksDeferralReasons]);
            return;
          }
        }
        // SH.3.1 — enforce the "dayMeta/dayParks/dayAutoFallbacks keys must
        // be a subset of days" invariant via the shared
        // reconcileAnnotationsForDays() (see its own doc near this page's
        // cross-tab storage listener, above, for the full history: the
        // original cloud-reconciliation-path gap, the CAS-protected commit
        // fix, the fresh-days-revalidation fix, the durable-vs-canonical
        // read fix, and why this call is now promoted to component scope so
        // the storage listener's `days` branch can enforce the SAME
        // invariant for every OTHER writer of `days` — Lightning's own
        // independent pull included, per the SH.3.1 P2 "prune annotations
        // whenever durable days change" follow-up). Gated on
        // `!daysWriteFailed` since the reconciled `days` value is only
        // durably true once THIS pull's own days write actually landed (or
        // was already a no-op) — reconciling against a winner that lost its
        // own commit race would reconcile against a value that never became
        // authoritative.
        if (!daysWriteFailed) {
          await reconcileAnnotationsForDays(isPullCurrent);
          if (!isPullCurrent()) return;
        }
        // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
        // attempted to record Days' own confirmed-baseline fact or
        // hydration provenance, whichever applies, gated by
        // `daysProvenanceEligible` (computed before the commit, mirroring
        // the ORIGINAL end-of-pull eligibility condition exactly). A
        // "provenance-write-failed" outcome must still fail this pull
        // closed here, before Lightning's own commit.
        if (daysCommit.status === "provenance-write-failed") {
          handlePullDeferral([...supersededDomains, ...daysDeferralReasons]);
          return;
        }

        // Phase 7.6.3 — Sync Hydration Safety: hydrate lightning into localStorage
        // so sync pushes always include a complete dataset regardless of which page loads first.
        // Phase 7.6.4 — Hydration Guard: only open syncReady when the opposite-dataset
        // write succeeds. A failed write leaves the key missing, which syncHelper would
        // treat as empty data on the next push — potentially overwriting valid cloud state.
        //
        // Codex P1 fix (10th round) — COHERENT PULL COMMIT: this commit is
        // UNCONDITIONAL on whether `planner?.lightning` existed at all —
        // persistence depends ONLY on whether the durable value on disk
        // actually differs from the reconciled winningLightningItems,
        // mirroring the primary (Plans) domain's own commit above. The
        // previous `planner?.lightning &&` gate meant a 204/no-cloud-
        // lightning pull (the exact shape of an account-ownership transfer
        // with nothing yet pushed for the new identity) could compute a
        // correct, B-safe, intentionally-empty winningLightningItems via
        // reconciliation and then SKIP writing it — leaving the PREVIOUS
        // identity's foreign Lightning bytes on disk untouched, which
        // `hydrationSucceeded` would then wrongly report as "succeeded"
        // (nothing was attempted, so nothing could fail), letting ownership
        // transfer and syncReady reopen with foreign sibling bytes still
        // present, eligible to leak into the new account on the very next
        // push (Codex finding #1). `version` is a fixed schema constant
        // (matches lightning/page.tsx's own literal for this exact shape),
        // never derived from whether cloud happened to supply this domain.
        const winningLightningRawToWrite = JSON.stringify({
          version: 1,
          items: winningLightningItems,
        });
        // Codex P1 fix (1st round; commit outcome generalized 12th) —
        // tracks specifically whether THIS pull's final durable Lightning
        // value would be CLOUD-SOURCED (distinct from hydration success,
        // which is also true on a "noop" outcome where disk already held
        // that exact value) — computed BEFORE the commit so it can double
        // as commitDomain()'s own provenance-eligibility gate, mirroring
        // `itemsCloudWon`'s own pattern above.
        const lightningCloudSourced = !lightningChangedLocally && !!planner?.lightning;
        const { result: lightningCommit, deferralReasons: lightningDeferralReasons } = await commitDomain(
          "lightning",
          lightningKeyRef.current,
          currentLightningRaw,
          winningLightningRawToWrite,
          lightningCloudSourced && planner?.lightning
            ? {
                // SH.2.2 "authority vs. hydration-provenance" round — purity
                // is checked against `planner.lightning.items` alone (never
                // the {version,items} wrapper): version is a fixed schema
                // constant, not cloud CONTENT.
                candidateValue: winningLightningItems,
                cloudValue: planner.lightning.items,
                confirmedValue: { version: planner.lightning.version, items: winningLightningItems },
                hydrationValue: { version: 1, items: winningLightningItems },
              }
            : null
        );
        if (!isPullCurrent()) return;
        // SH.2.2 — see the identical checkpoint above the items commit for
        // the full rationale.
        if (lightningCommit.status === "authority-changed") {
          handlePullDeferral([...supersededDomains, ...lightningDeferralReasons]);
          return;
        }
        const lightningCommitStatus = lightningCommit.status;
        // SH.2.4.1 — derived from `primaryCommitStatus`, not `status`, so a
        // provenance failure after a successful canonical write doesn't
        // hide the fact that the winning value is already durably on disk
        // (see itemsCommit's own `primaryPersistSucceeded` doc above).
        const hydrationSucceeded = lightningCommit.primaryCommitStatus !== null;
        if (lightningCommitStatus === "superseded") {
          supersededDomains.push({ domain: "lightning", reason: "local-edit-superseded" });
        }
        // SH.2.2 — tracks whether THIS pull's final durable Lightning value
        // is actually cloud-sourced AND durably confirmed (distinct from
        // `lightningCloudSourced` above, which only proves eligibility —
        // the commit itself may still have been superseded/failed).
        const lightningHydrationWritten = hydrationSucceeded && lightningCloudSourced;
        if (hydrationSucceeded) {
          lightningRawBaselineRef.current = winningLightningRawToWrite;
          if (lightningCommit.primaryCommitStatus === "committed") {
            // Invalidate crossDayChecks so Lightning duplicates recompute
            // immediately without waiting for a plan/day state change.
            setLightningVersion((v) => v + 1);
          }
        }
        // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
        // attempted to record Lightning's own confirmed-baseline fact or
        // hydration provenance, whichever applies, gated by
        // `lightningCloudSourced` (computed before the commit). A
        // "provenance-write-failed" outcome must still fail this pull
        // closed here.
        if (lightningHydrationWritten && lightningCommit.status === "provenance-write-failed") {
          handlePullDeferral([...supersededDomains, ...lightningDeferralReasons]);
          return;
        }
        // Codex fix — a failed authoritative days[] write (daysWriteFailed)
        // keeps the gate closed exactly like a failed lightning-hydration
        // write already does, so a stale locally-persisted order can never
        // be pushed back over the cloud's actual value. Codex P1 fix (7th
        // round) — also requires `primaryPersistSucceeded`: THIS page's own
        // primary (Plans) domain write must have durably landed too, not
        // just the sibling/days writes (see its own doc above).
        // SH.3.2 — dayMeta's own write failure gates syncReady/ownership
        // transfer identically to days'/lightning's own failures above: a
        // failed dayMeta commit must never let a subsequent push proceed
        // over unconfirmed/possibly-stale local dayMeta content.
        // SH.3.3 — dayParks' own write failure gates identically.
        if (
          hydrationSucceeded &&
          !daysWriteFailed &&
          !dayMetaWriteFailed &&
          !dayParksWriteFailed &&
          primaryPersistSucceeded
        )
          setSyncReady(true);

        // SH.4 Codex P1 fix — "Qualified storage ownership gate." The
        // DURABLE TRANSFER BOUNDARY write that used to live here
        // (setLocalContentOwner(pullCtx.profileId, pullCtx.userId), SH.2
        // architecture Codex P1 6th/7th rounds) is removed: this pull now
        // operates entirely on the account-qualified key (see
        // contentOwnershipMismatch's own doc above), which this pull never
        // touches the LEGACY `dwp:{profileId}:{baseKey}` slot to produce —
        // adoption (adoptLegacyProfileValueIfSafe(), run once at retarget
        // time, before this pull ever starts) is the only event that
        // legitimately relates THIS identity to that legacy slot's content.
        // Writing this marker unconditionally on every successful qualified
        // pull — regardless of whether adoption actually happened this
        // time — would durably (and wrongly) stamp `resolvedUserId` as the
        // owner of legacy bytes it may never have touched, corrupting a
        // LATER, unrelated account's own safe first-sign-in adoption
        // decision (decideLegacyKeyAdoption() in profileStorage.ts) for
        // content that in fact has nothing to do with this identity. No
        // account-qualified ownership marker replaces it — see this
        // section's own header doc.

        // SH.2 architecture (Codex P1, 8th round) — beacon resolution was
        // MOVED to the top of this `.then()`, before winner selection — see
        // that block's own doc for why. Nothing beacon-related happens here
        // anymore.

        // SH.2.2 — PARTIAL-APPLY PROVENANCE (Codex P1 follow-up round):
        // each domain's confirmed-baseline fact was already recorded, per
        // domain, immediately after ITS OWN commit resolved above (see
        // this pull's own doc near `supersededDomains`) — no batched
        // end-of-pull commit remains here. A domain this pull never
        // reached (an earlier authority-superseded bail-out returned
        // before it) correctly has no fact recorded, exactly as before.

        // SH.2.2 — this pull reached the end of its commit sequence without
        // any confirmed-authority regression (every revalidateAuthorityBeforeCommit()
        // check above passed, or this pull never reached one that failed),
        // but one or more domains may still have lost their own
        // commitLocalDomainRaw() CAS to a genuine local edit along the way
        // (accumulated in `supersededDomains` as each commit ran). Every
        // entry reaching this point is "local-edit-superseded" by
        // construction (a confirmed-authority regression already returned
        // above via handlePullDeferral(), before ever reaching here) — the
        // edit itself was never overwritten (CAS protection, unchanged),
        // but syncReady stayed closed for the superseded domain(s), and
        // nothing else would otherwise ever re-open it (the scheduleSync()
        // effect is itself gated on syncReady). This is the ONE place that
        // schedules the replacement pull for that case — a no-op when
        // `supersededDomains` is empty (the ordinary, no-conflict pull).
        handlePullDeferral(supersededDomains);
      })
      .catch(() => {
        if (!isPullCurrent()) return;
        // Network or server error — cloud state is unknown (not definitively
        // empty). Keep the push gate closed to avoid overwriting cloud data
        // with potentially stale local plans. Gate reopens on the next auth
        // cycle (sign-out + sign-in, or page reload).
      });
    return () => { cancelled = true; };
  // `session` itself is deliberately excluded: it changes IDENTITY (a new
  // object reference) on next-auth's periodic background revalidation even
  // when the actual user id has not changed, and this effect must not
  // re-run on every such revalidation. `authenticatedUserId` (Codex P1,
  // 13th round) is included specifically so this effect DOES still re-run
  // on a genuine authenticated-identity change (A -> B) even when
  // `sessionStatus` itself never leaves "authenticated" — see that
  // variable's own doc above for why depending on the whole `session`
  // object would over-fire while depending on nothing at all would
  // under-fire. `staleRetryTick` (SH.2.1, this round) is included so a
  // stale-response bail-out's own scheduled replacement pull actually runs
  // this effect again — see staleRetryTick's own doc above; it never
  // changes on its own, only ever via setStaleRetryTick inside this same
  // effect, so it cannot cause any OTHER unrelated re-run.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionStatus, initialized, authenticatedUserId, staleRetryTick]);

  // SH.2.5.1 Codex P1 follow-up (problem 2) — a SECOND trigger source for
  // the SAME replacement-pull mechanism the pull effect above owns
  // (staleRetryTick/staleRetryPendingRef): doPush() (syncHelper.ts) has no
  // access to this page's React state at all, so a deterministic
  // stale-first-delivery 409 there can only reach this page via a window
  // event — see STALE_OPERATION_REJECTED_EVENT's own doc in syncHelper.ts.
  // This listener does nothing more than the SAME guarded bump
  // handlePullDeferral() performs inside the pull effect: it never pulls,
  // hydrates, or touches storage directly, so local edits are preserved
  // exactly as they already are by that existing flow — this only decides
  // WHETHER to ask for one more run of it.
  useEffect(() => {
    function handleStaleOperationRejected(e: Event): void {
      const detail = (e as CustomEvent<StaleOperationRejectedDetail>).detail;
      if (!detail) return;
      // Only react when this rejection was for the identity THIS page is
      // currently scoped to right now — a rejection for a profile/user this
      // tab has since navigated away from must never schedule a pull under
      // the wrong identity (mirrors every other activeUserIdRef/
      // activeProfileIdRef-scoped check in this file).
      if (detail.userId !== activeUserIdRef.current || detail.profileId !== activeProfileIdRef.current) return;
      // Same one-at-a-time guard as handlePullDeferral() above — never
      // schedule a second replacement pull while one is already pending,
      // from either trigger source.
      if (staleRetryPendingRef.current) return;
      staleRetryPendingRef.current = true;
      setStaleRetryTick((t) => t + 1);
    }
    window.addEventListener(STALE_OPERATION_REJECTED_EVENT, handleStaleOperationRejected);
    return () => window.removeEventListener(STALE_OPERATION_REJECTED_EVENT, handleStaleOperationRejected);
  }, []);

  // Codex finding — a background reconciliation round (e.g. the GLOBAL
  // SessionProviderWrapper guard) can pull a fresher profile name
  // (profileStorage.ts's applyServerRenames) while this page is already
  // mounted; same-tab localStorage writes never fire the native `storage`
  // event, so without this the "Profile: X" label would keep showing the
  // stale name until a reload/remount — see PROFILE_NAME_CHANGED_EVENT's
  // own doc.
  useEffect(() => {
    function handleProfileNameChanged() {
      setActiveProfileName(getActiveProfile().name);
    }
    window.addEventListener(PROFILE_NAME_CHANGED_EVENT, handleProfileNameChanged);
    return () => window.removeEventListener(PROFILE_NAME_CHANGED_EVENT, handleProfileNameChanged);
  }, []);

  // Register a best-effort sendBeacon push on page unload.
  // Requires both syncReady (initial pull resolved) AND authenticated session.
  // Signed-out users have syncReady=true (local-only path) but must not send
  // a beacon that would just receive a 401 and waste the unload budget.
  useEffect(() => {
    if (!syncReady || sessionStatus !== "authenticated") return;
    const cleanup = registerUnloadSync();
    return cleanup;
  }, [syncReady, sessionStatus]);

  // Phase 8.4.2 — Sync selectedPark AND selectedResort to the active day's context.
  // Re-runs when any input that determines the day's park/resort changes:
  //   activeDayId  — day switch
  //   dayParks     — override set/cleared for any day
  //   items        — plans added/edited/deleted/imported/restored
  //   initialized / ready — hydration gates
  // selectedResort and selectedPark are intentionally omitted from deps:
  //   both are written by this effect; including them would create a
  //   write→re-run cycle. React bails out on same-value setState so spurious
  //   re-runs from unchanged inputs are free, but the dep omission avoids
  //   the extra render entirely.
  useEffect(() => {
    if (!initialized || !ready) return;
    const override = dayParks[activeDayId];
    if (override && isValidParkId(override)) {
      // Manual override — sync both park and resort to match the override.
      const overrideResort = PARK_TO_RESORT[override] as ResortId;
      setSelectedResort(overrideResort);
      try { localStorage.setItem(resortKeyRef.current, overrideResort); } catch {}
      setSelectedPark(override as ParkId);
      try { localStorage.setItem(parkKeyRef.current, override); } catch {}
    } else {
      // Auto — use inferPlansContext (resort-agnostic) so cross-resort days work.
      const dayItems = items.filter((it) => it.dayId === activeDayId);
      const inferred = inferPlansContext(dayItems);
      if (inferred.resort) {
        const inferredResort = inferred.resort;
        const inferredPark = (inferred.park ?? RESORT_PARKS[inferredResort][0]) as ParkId;
        setSelectedResort(inferredResort);
        try { localStorage.setItem(resortKeyRef.current, inferredResort); } catch {}
        setSelectedPark(inferredPark);
        try { localStorage.setItem(parkKeyRef.current, inferredPark); } catch {}
      } else {
        // Inference failed — no known items in this day. Apply per-day auto
        // fallback from backup restore (Phase 9.6 backup gap fix) so custom-only
        // days show their own effective park instead of inheriting the previous
        // day's global selectedPark. Validated with hasOwnProperty.
        const autoFallback = dayAutoFallbacks[activeDayId];
        if (autoFallback && Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, autoFallback)) {
          const fallbackResort = PARK_TO_RESORT[autoFallback] as ResortId;
          setSelectedResort(fallbackResort);
          try { localStorage.setItem(resortKeyRef.current, fallbackResort); } catch {}
          setSelectedPark(autoFallback as ParkId);
          try { localStorage.setItem(parkKeyRef.current, autoFallback); } catch {}
        }
        // else: no override, no inferable items, no preserved fallback —
        // this Auto day has no park context of its own. resort/park left
        // unchanged here on purpose (Phase 10.4.2): resolveDayPark() no
        // longer reads selectedPark/selectedResort as a fallback (see
        // below), so this day's own render is already isolated without
        // touching them, and other pages (Wait Times, etc.) intentionally
        // share this profile-scoped nav state — clearing it here would wipe
        // out a selection that has nothing to do with this day.
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDayId, dayParks, dayAutoFallbacks, items, initialized, ready]);

  // Phase 8.0 — create the next sequential day and switch to it.
  // Computes directly from current rendered days state; no functional updater
  // captures, no side effects inside updater callbacks.
  function handleAddDay() {
    // Phase 8.0.10 — resolve profile keys at write time so a profile switch
    // between mount and this click always targets the correct namespace.
    const _profileId = getActiveProfileId();
    const _daysKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "days");
    const _activeDayKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "activeDayId");
    daysKeyRef.current = _daysKey;
    activeDayKeyRef.current = _activeDayKey;

    const nums = days
      .map((d) => parseInt(d.split("-")[1], 10))
      .filter((n) => !isNaN(n));
    const nextNum = nums.length > 0 ? Math.max(...nums) + 1 : 2;
    const candidate = `day-${nextNum}`;
    if (days.includes(candidate)) return; // already exists — no-op
    // Phase 11.2 — append at the end of the persisted order; never re-sort
    // (the new candidate's suffix is already the max, so append is
    // equivalent, but this keeps a reordered `days` list intact).
    const nextDays = [...days, candidate];
    setDays(nextDays);
    saveDays(nextDays, _daysKey, true);
    setActiveDayId(candidate);
    saveActiveDayId(candidate, _activeDayKey);
  }

  // Phase 11.2 — reorder days: explicit Move Up / Move Down (no drag-and-drop).
  // Swaps dayId with the adjacent position; a boundary move (already first/
  // last) is a no-op — the calling buttons are also disabled at the
  // boundary so this is a defensive guard, not the only protection.
  // dayId itself never changes; only its position within `days` moves, so
  // every other piece of state keyed by dayId (plans, Lightning, dayMeta,
  // dayParks, dayAutoFallbacks) stays correctly attached without any
  // migration.
  function handleMoveDay(dayId: string, direction: "up" | "down") {
    // Bound to activeProfileIdRef.current (the profile this mounted page
    // actually represents), not a live getActiveProfileId() read — same
    // reasoning as handleRemoveDay/handleDuplicateDay above: if another tab
    // changes the global active profile while this Plans page stays
    // mounted (no reload here), a live read could diverge from the profile
    // this page's `days` state actually reflects, causing Move Up/Down to
    // write the wrong profile's days key.
    const _profileId = activeProfileIdRef.current;
    const _daysKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "days");
    daysKeyRef.current = _daysKey;
    const idx = days.indexOf(dayId);
    if (idx === -1) return;
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= days.length) return;
    const nextDays = [...days];
    [nextDays[idx], nextDays[targetIdx]] = [nextDays[targetIdx], nextDays[idx]];
    setDays(nextDays);
    saveDays(nextDays, _daysKey, true);
  }

  // Phase 8.4 — resolve the effective park for a given day.
  // Priority: (1) explicit override, (2) inferred from day's items,
  //           (2.5) per-day auto fallback.
  // Phase 10.4.2 — deliberately day-scoped only: never falls back to the
  // global selectedPark/selectedResort (a different day's resolved value, or
  // a stale leftover from whichever day was active last). A day with no
  // override, no inferable items, and no preserved auto fallback of its own
  // returns null — "unresolved" — rather than guessing. Mirrors Lightning's
  // resolvedDayPark computation (lightning/page.tsx) for the same reason.
  function resolveDayPark(dayId: string): ParkId | null {
    // 1. Explicit override — validate it belongs to the active resort
    const override = dayParks[dayId];
    if (override && PARK_TO_RESORT[override] === selectedResort) {
      return override as ParkId;
    }
    // 2. Infer from this day's plan items
    const dayItems = items.filter((it) => it.dayId === dayId);
    const inferred = inferDayPark(dayItems, selectedResort);
    if (inferred) return inferred;
    // 2.5. Phase 9.6 backup gap fix — per-day auto fallback restored from backup.
    // Validated with hasOwnProperty to reject prototype-inherited keys.
    const autoFallback = dayAutoFallbacks[dayId];
    if (autoFallback && Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, autoFallback)) {
      return autoFallback as ParkId;
    }
    // No day-scoped signal — unresolved. Callers must not substitute a
    // global/previous-day value here.
    return null;
  }

  // Phase 8.4.2 — set or clear the explicit park override for the active day.
  // Accepts any valid parkId from either resort (cross-resort allowed).
  // Syncs both selectedPark and selectedResort immediately for instant UI feedback.
  function handleSetDayPark(dayId: string, parkId: string) {
    // Reject unknown park IDs silently; empty string ("") = Auto (clear override).
    if (parkId && !isValidParkId(parkId)) return;
    const _profileId = getActiveProfileId();
    const _dayParksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayParks");
    dayParksKeyRef.current = _dayParksKey;
    const clearedOverride = dayParks[dayId]; // captured before deletion, for the Auto branch below
    const next = { ...dayParks };
    if (parkId) {
      next[dayId] = parkId;
    } else {
      delete next[dayId]; // "" = Auto: remove override
    }
    setDayParks(next);
    saveDayParks(next, _dayParksKey, true);
    if (parkId) {
      // Manual — sync both park and resort from the chosen park.
      const manualResort = PARK_TO_RESORT[parkId] as ResortId;
      setSelectedResort(manualResort);
      try { localStorage.setItem(resortKeyRef.current, manualResort); } catch {}
      setSelectedPark(parkId as ParkId);
      try { localStorage.setItem(parkKeyRef.current, parkId); } catch {}
    } else {
      // Auto — re-infer resort+park from this day's plans (resort-agnostic).
      const inferred = inferPlansContext(items.filter((it) => it.dayId === dayId));
      if (inferred.resort) {
        const inferredResort = inferred.resort;
        const inferredPark = (inferred.park ?? RESORT_PARKS[inferredResort][0]) as ParkId;
        setSelectedResort(inferredResort);
        try { localStorage.setItem(resortKeyRef.current, inferredResort); } catch {}
        setSelectedPark(inferredPark);
        try { localStorage.setItem(parkKeyRef.current, inferredPark); } catch {}
      } else if (clearedOverride && Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, clearedOverride)) {
        // Phase 9.6 — no inferable items: preserve the park just cleared from
        // manual mode as this day's own Auto fallback, so it survives
        // navigating away and back instead of being lost the moment the day
        // has no plans of its own. Same dayAutoFallbacks map the backup
        // restore flow populates; resolveDayPark's inference step (2) still
        // overrides this the moment real plan content resolves a park.
        const _dayAutoFallbacksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayAutoFallbacks");
        dayAutoFallbacksKeyRef.current = _dayAutoFallbacksKey;
        const nextAutoFallbacks = { ...dayAutoFallbacks, [dayId]: clearedOverride };
        setDayAutoFallbacks(nextAutoFallbacks);
        saveDayAutoFallbacks(nextAutoFallbacks, _dayAutoFallbacksKey, true);
        const fallbackResort = PARK_TO_RESORT[clearedOverride] as ResortId;
        setSelectedResort(fallbackResort);
        try { localStorage.setItem(resortKeyRef.current, fallbackResort); } catch {}
        setSelectedPark(clearedOverride as ParkId);
        try { localStorage.setItem(parkKeyRef.current, clearedOverride); } catch {}
      }
      // Inference failed and no manual park was set to preserve — resort/park unchanged.
    }
  }

  // Phase 8.1 — open the edit-day label/date modal for a specific day.
  function openEditDay(dayId: string) {
    // Clear any pending destructive confirms so they cannot remain active
    // behind the modal or reappear immediately after closing.
    setRemoveConfirmDayId(null);
    setClearDayTargetId(null);
    setClearConfirm(false);
    const m = dayMeta[dayId];
    setEditingDayId(dayId);
    setEditDayLabel(m?.label ?? "");
    setEditDayDate(m?.date ?? "");
    setEditDayDateError("");
    setMode("edit-day");
  }

  // Phase 8.1 — save label and/or date for the currently edited day.
  function handleSaveDayMeta() {
    const dayId = editingDayId;
    if (!dayId) return;
    const trimmedLabel = editDayLabel.trim();
    const trimmedDate = editDayDate.trim();
    // Validate: must be a strict calendar-valid date, not just a matching regex
    if (trimmedDate && !isValidIsoCalendarDate(trimmedDate)) {
      setEditDayDateError("Enter a valid date as YYYY-MM-DD (e.g. 2025-05-12).");
      return;
    }
    const _profileId = getActiveProfileId();
    const _dayMetaKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayMeta");
    dayMetaKeyRef.current = _dayMetaKey;
    const nextMeta = { ...dayMeta };
    if (!trimmedLabel && !trimmedDate) {
      delete nextMeta[dayId];
    } else {
      nextMeta[dayId] = {
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        ...(trimmedDate ? { date: trimmedDate } : {}),
      };
    }
    setDayMeta(nextMeta);
    saveDayMeta(nextMeta, _dayMetaKey, true);
    closeModal();
  }

  // Phase 8.1 — remove a day entirely. Must not be the last day or day-1.
  // Preserves canonical IDs of remaining days; does NOT reindex.
  // Phase 11.0 review fix — bound to activeProfileIdRef.current (the profile
  // this mounted page actually represents, set once on mount) rather than
  // getActiveProfileId() (a live read of the global active-profile key).
  // Unlike handleAddDay/handleSetDayPark/etc., which deliberately re-resolve
  // the profile at write time (Phase 8.0.10) because a same-tab profile
  // switch always triggers location.reload() (see settings/page.tsx) before
  // those handlers could ever run against stale state, Remove Day now also
  // deletes Lightning entries directly from localStorage. If another tab
  // changes the global active profile while this Plans page stays mounted
  // (no reload here), a live getActiveProfileId() read could diverge from
  // the profile this page's `days`/`items`/`dayMeta` in-memory state actually
  // reflects — causing Remove Day to write/delete data under the wrong
  // profile's storage keys. Binding to activeProfileIdRef.current keeps every
  // write in this function scoped to the one profile this mounted instance
  // represents, matching the pattern already used by crossDayChecks,
  // lightningClearAllStats, the Lightning storage listener, and the Lightning
  // wipe inside handleClearAll.
  function handleRemoveDay(dayId: string) {
    if (dayId === "day-1") return;   // Day 1 is a permanent base day
    if (days.length <= 1) return;   // Cannot remove the last day
    const _profileId = activeProfileIdRef.current;
    const _daysKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "days");
    const _activeDayKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "activeDayId");
    const _dayMetaKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayMeta");
    daysKeyRef.current = _daysKey;
    activeDayKeyRef.current = _activeDayKey;
    dayMetaKeyRef.current = _dayMetaKey;
    // Remove all items that belonged to this day
    setItems((prev) => prev.filter((it) => it.dayId !== dayId));
    // Remove from days list (no reindexing)
    const nextDays = days.filter((d) => d !== dayId);
    setDays(nextDays);
    saveDays(nextDays, _daysKey, true);
    // Remove day metadata entry
    const nextMeta = { ...dayMeta };
    delete nextMeta[dayId];
    setDayMeta(nextMeta);
    saveDayMeta(nextMeta, _dayMetaKey, true);
    // Phase 8.4 — remove day park override for removed day
    const _dayParksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayParks");
    dayParksKeyRef.current = _dayParksKey;
    const nextDayParks = { ...dayParks };
    delete nextDayParks[dayId];
    setDayParks(nextDayParks);
    saveDayParks(nextDayParks, _dayParksKey, true);
    // Phase 9.6 fix 2 — also remove stale auto fallback for the removed day.
    const _dayAutoFallbacksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayAutoFallbacks");
    dayAutoFallbacksKeyRef.current = _dayAutoFallbacksKey;
    const nextAutoFallbacks = { ...dayAutoFallbacks };
    delete nextAutoFallbacks[dayId];
    setDayAutoFallbacks(nextAutoFallbacks);
    saveDayAutoFallbacks(nextAutoFallbacks, _dayAutoFallbacksKey, true);
    // Phase 11.0 — Remove Day must also drop Lightning entries scoped to the
    // removed day; otherwise they survive in localStorage (and get pushed to
    // cloud sync) with no owning day left to display them against. This page
    // holds no Lightning React state of its own (see lightning/page.tsx for
    // the owning UI), so — same profile-scoped Lightning storage key pattern
    // handleClearAll uses for its own unconditional reset, and (as of
    // SH.2.6) the same durable-read pattern handleExportBackup now also
    // uses for its own Lightning read — read, filter, and write back
    // through the existing profile-scoped Lightning storage key. scheduleSync()
    // picks this up automatically: setItems() above already changes `items`,
    // which triggers the existing items-effect that debounces a cloud push,
    // and that push reads Lightning fresh from localStorage at push time.
    const _lightningKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "lightning");
    lightningKeyRef.current = _lightningKey;
    try {
      // SH.2.1 P1 fix (this round, Codex finding #2) — reads the
      // Lightning domain's EFFECTIVE DURABLE value (canonical + any still-
      // unresolved edit fact — see readLatestDurableValue()'s own doc in
      // syncHelper.ts), never canonical-only localStorage.getItem(): this
      // mutation DERIVES a new Lightning value from the existing one (a
      // day-scoped filter), and any authority-bearing derivation must start
      // from durable authority, not stale canonical bytes. Filtering from a
      // stale canonical B while a newer edit fact C survives unresolved
      // would publish B's day-2 selections (missing whatever C actually
      // added/changed) as the newest durable intent and prune C's fact in
      // the process — losing the real edit, not just the removed day's
      // entries.
      const rawLightning = readLatestDurableValue(_lightningKey);
      if (rawLightning) {
        const parsed = JSON.parse(rawLightning) as unknown;
        if (
          typeof parsed === "object" && parsed !== null &&
          (parsed as Record<string, unknown>).version === 1 &&
          Array.isArray((parsed as Record<string, unknown>).items)
        ) {
          const llItems = (parsed as Record<string, unknown>).items as Array<{ dayId?: unknown }>;
          const nextLlItems = llItems.filter((it) => normalizeDayId(it?.dayId) !== dayId);
          if (nextLlItems.length !== llItems.length) {
            // Genuine user edit (Remove Day) — see saveToStorage's own doc above.
            commitOrdinaryLocalEdit(_lightningKey, JSON.stringify({ version: 1, items: nextLlItems }), true);
            setLightningVersion((v) => v + 1);
          }
        }
      }
    } catch {}
    // Active day reset guard — result must always be a valid existing day ID.
    if (activeDayId === dayId) {
      // Removed day was active: prefer the previous day; else first remaining.
      const removedIdx = days.indexOf(dayId);
      const nextActive = removedIdx > 0 ? days[removedIdx - 1] : nextDays[0];
      setActiveDayId(nextActive);
      saveActiveDayId(nextActive, _activeDayKey);
    } else if (!nextDays.includes(activeDayId)) {
      // Guard against unexpected invalid active day (should not normally occur).
      setActiveDayId(nextDays[0]);
      saveActiveDayId(nextDays[0], _activeDayKey);
    }
    // else: active day is still valid — no change needed.
    setRemoveConfirmDayId(null);
  }

  // Phase 11.1 — duplicate a day into a new, independent day.
  // Bound to activeProfileIdRef.current rather than getActiveProfileId(), same
  // reasoning as handleRemoveDay above: this writes days/dayMeta/dayParks/
  // dayAutoFallbacks directly, so it must stay scoped to the profile this
  // mounted page actually represents rather than a live (possibly stale)
  // global active-profile read.
  function handleDuplicateDay(sourceDayId: string) {
    const _profileId = activeProfileIdRef.current;
    const _daysKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "days");
    const _activeDayKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "activeDayId");
    const _dayMetaKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayMeta");
    const _dayParksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayParks");
    const _dayAutoFallbacksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayAutoFallbacks");
    daysKeyRef.current = _daysKey;
    activeDayKeyRef.current = _activeDayKey;
    dayMetaKeyRef.current = _dayMetaKey;
    dayParksKeyRef.current = _dayParksKey;
    dayAutoFallbacksKeyRef.current = _dayAutoFallbacksKey;

    // New day ID — same "max numeric suffix + 1" rule as handleAddDay, so a
    // deleted day's ID is never reused.
    const nums = days
      .map((d) => parseInt(d.split("-")[1], 10))
      .filter((n) => !isNaN(n));
    const nextNum = nums.length > 0 ? Math.max(...nums) + 1 : 2;
    const newDayId = `day-${nextNum}`;
    if (days.includes(newDayId)) return; // guard against an impossible collision

    // Copy source plan items in their existing order; each copy gets a fresh
    // ID via the same makeId() every other add/import path uses. Name, time,
    // and type are preserved as-is.
    const sourceItems = items.filter((it) => it.dayId === sourceDayId);
    const copiedItems: PlanItem[] = sourceItems.map((it) => ({
      id: makeId(),
      name: it.name,
      timeLabel: it.timeLabel,
      dayId: newDayId,
      type: it.type,
    }));

    // Label copies; calendar date deliberately does not.
    const sourceMeta = dayMeta[sourceDayId];
    const nextMeta = { ...dayMeta };
    if (sourceMeta?.label) {
      nextMeta[newDayId] = { label: sourceMeta.label };
    }

    // Park handling:
    // - Manual source (explicit dayParks override) — copy the override
    //   verbatim so the duplicate is Manual with the same park.
    // - Auto source — the duplicate stays Auto. Recoverability is judged with
    //   inferPlansContext (resort-agnostic), the same inference the active-day
    //   effect above uses to resolve a day's context — NOT inferDayPark(...,
    //   selectedResort), which only checks whether the copied items happen to
    //   match *whichever resort is currently selected* and so can wrongly
    //   report "recovered" for an item that's ambiguous across resorts (e.g.
    //   Haunted Mansion exists at both DLR and WDW) purely because of
    //   whatever day the user was viewing when they clicked Duplicate. A
    //   source dayAutoFallbacks value is only copied over when inferPlansContext
    //   still can't resolve a resort from the copied items on their own — i.e.
    //   the copied plans can't recover the source's Auto context — and it is
    //   stored as an auto fallback, never promoted into a manual dayParks
    //   override.
    const nextDayParks = { ...dayParks };
    const nextAutoFallbacks = { ...dayAutoFallbacks };
    const sourceOverride = dayParks[sourceDayId];
    if (sourceOverride) {
      nextDayParks[newDayId] = sourceOverride;
    } else {
      const inferredContext = inferPlansContext(copiedItems);
      if (!inferredContext.resort) {
        const sourceFallback = dayAutoFallbacks[sourceDayId];
        if (sourceFallback && Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, sourceFallback)) {
          nextAutoFallbacks[newDayId] = sourceFallback;
        }
      }
    }
    // Lightning selections are never copied — the new day simply has none.

    // Phase 11.2 — append at the end of the persisted order; never re-sort.
    const nextDays = [...days, newDayId];
    setDays(nextDays);
    saveDays(nextDays, _daysKey, true);
    setItems((prev) => [...prev, ...copiedItems]);
    setDayMeta(nextMeta);
    saveDayMeta(nextMeta, _dayMetaKey, true);
    setDayParks(nextDayParks);
    saveDayParks(nextDayParks, _dayParksKey, true);
    setDayAutoFallbacks(nextAutoFallbacks);
    saveDayAutoFallbacks(nextAutoFallbacks, _dayAutoFallbacksKey, true);

    // Make the duplicate active.
    setActiveDayId(newDayId);
    saveActiveDayId(newDayId, _activeDayKey);
    setRemoveConfirmDayId(null);
    setClearDayTargetId(null);
  }

  // Phase 8.1 — clear all items from the target day.
  // Uses clearDayTargetId (set when the confirm row was opened) to avoid
  // targeting activeDayId when the confirm was triggered from the edit modal.
  // Preserves day structure, labels, dates, and all other days.
  function handleClearDay() {
    const target = clearDayTargetId;
    if (!target) return;
    setItems((prev) => prev.filter((it) => it.dayId !== target));
    // Phase 9.6 fix 2 — clearing a day's items removes its park context,
    // so drop any stale auto fallback for it too.
    // Phase 10.4.1 — also persist the removal (matches Remove Day / Clear
    // All); without this, the cleared fallback survived in localStorage and
    // could resurface after a reload or in a planner_context snapshot.
    const _profileId = getActiveProfileId();
    const _dayAutoFallbacksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayAutoFallbacks");
    dayAutoFallbacksKeyRef.current = _dayAutoFallbacksKey;
    const nextAutoFallbacks = { ...dayAutoFallbacks };
    delete nextAutoFallbacks[target];
    setDayAutoFallbacks(nextAutoFallbacks);
    saveDayAutoFallbacks(nextAutoFallbacks, _dayAutoFallbacksKey, true);
    setClearDayTargetId(null);
  }


  function openAdd() {
    setFormName("");
    setFormTime("");
    setFormError("");
    setFormTimeError("");
    setFormCustomType("attraction");
    setEditTarget(null);
    setMode("add");
  }

  function openEdit(item: PlanItem) {
    setFormName(item.name);
    // Display stored 24h time in friendly 12h format for editing (e.g. "15:00-16:00" → "3:00 PM–4:00 PM").
    // normalizeEditTimeLabel on save still normalizes whatever the user types back to storage format.
    setFormTime(formatTimeLabel(item.timeLabel));
    setFormError("");
    setFormTimeError("");
    // Phase 9.6 — preload type for the custom selector: preserve it for
    // existing unknown/custom items so their type survives a time-only edit;
    // reset to "attraction" for known items so renaming them to an unknown
    // custom name doesn't accidentally inherit a dining/entertainment type.
    setFormCustomType(isManualEntryKnown(item.name, item.dayId, item.id) ? "attraction" : item.type);
    setEditTarget(item);
    setMode("edit");
  }

  function openImport() {
    setImportText("");
    setImportError("");
    setMode("import");
  }

  function closeModal() {
    setMode("view");
    setEditTarget(null);
    setEditingDayId(null);
    setFormError("");
    setFormTimeError("");
    setImportError("");
    setEditDayDateError("");
  }

  function handleSave() {
    let trimmed = formName.trim();
    if (!trimmed) {
      setFormError("Activity name is required.");
      return;
    }

    // Validate and normalize the time window field.
    // normalizeEditTimeLabel returns:
    //   ""    → no time (field was empty or cleared)
    //   "H:MM" / "H:MM-H:MM" → canonical 24h label
    //   null  → invalid input
    const rawTime = formTime.trim();
    let timeWindow = "";
    if (rawTime) {
      const normalized = normalizeEditTimeLabel(rawTime);
      if (normalized === null) {
        setFormTimeError("Enter a valid time (e.g. 3pm, 15:00, or 15:00-16:00).");
        return;
      }
      timeWindow = normalized;
    }

    // When saving with a time window, strip up to 2 trailing time tokens from
    // the name so accidental leftovers (e.g. "Space Mountain 10pm 22:00") are
    // cleaned. Guard: do not strip if it would empty the name.
    if (timeWindow) {
      const stripped = stripTrailingTimeTokens(trimmed, 2);
      if (stripped) trimmed = stripped;
    }

    // Strip trailing "(en dash)" debug marker if present, then re-validate.
    trimmed = stripEnDashSuffix(trimmed);
    if (!trimmed) {
      setFormError("Activity name is required.");
      return;
    }

    if (mode === "add") {
      setItems((prev) => {
        const next = [...prev, { id: makeId(), name: trimmed, timeLabel: timeWindow, dayId: activeDayId, type: resolveManualEntryType(trimmed, activeDayId, formCustomType) }];
        return autoSortEnabled ? sortPlanItems(next) : next;
      });
    } else if (mode === "edit" && editTarget) {
      setItems((prev) => {
        const next = prev.map((it) =>
          it.id === editTarget.id
            ? {
                ...it,
                name: trimmed,
                timeLabel: timeWindow,
                // Recompute type only when the name changed — preserves any
                // existing type when just the time window is edited. When
                // the name does change, always recompute (known names use
                // automatic inference; unknown names use the selected
                // custom type) so editing an entertainment item into a
                // known attraction correctly downgrades it instead of being
                // pinned to "entertainment" forever. Phase 9.6 — when the
                // name is unchanged but still unknown, still honor the
                // custom type selector so an existing custom item's type
                // can be edited without touching its name.
                type:
                  trimmed === editTarget.name
                    ? (isManualEntryKnown(trimmed, editTarget.dayId, editTarget.id) ? it.type : formCustomType)
                    : resolveManualEntryType(trimmed, editTarget.dayId, formCustomType, editTarget.id),
              }
            : it
        );
        return autoSortEnabled ? sortPlanItems(next) : next;
      });
    }
    closeModal();
  }

  // Phase 9.3 follow-up — resolve the resort used for manual add/edit type
  // inference without trusting the live `selectedResort` state, which can
  // be stale relative to the day actually being edited (e.g. adding a
  // WDW-only item while the resort selector still shows DLR from a
  // previous day). Precedence: target day's park override, then a pure
  // inference from that day's existing items, then a both-resort check
  // (trust either resort if it resolves to a known dining/entertainment
  // match). selectedResort/selectedPark are never consulted here — on a
  // genuinely Auto, contextless day, an unmatched custom name stays
  // "attraction" and a name matching both resorts (e.g. Oga's Cantina)
  // stays correctly classified without being pinned to whichever resort
  // happens to be selected.
  // Phase 9.3 follow-up — resolve the resort context for a day, used by both
  // type inference and (Phase 9.6) known-name detection. Precedence: day's
  // park override, then a pure inference from that day's existing items
  // (excluding the item being edited so its own stale name doesn't bias the
  // result), else undefined (caller checks both resorts).
  function resolveManualEntryResort(dayId: string, excludeItemId?: string): ResortId | undefined {
    const override = dayParks[dayId];
    const overrideResort = override ? PARK_TO_RESORT[override] : undefined;
    if (overrideResort) return overrideResort;
    const dayItems = items.filter((it) => it.dayId === dayId && it.id !== excludeItemId);
    return dayItems.length > 0 ? (inferPlansContext(dayItems).resort ?? undefined) : undefined;
  }

  function inferManualAddType(name: string, dayId: string, excludeItemId?: string): PlannerItemType {
    // Phase 9.3 follow-up — strip trailing time text (e.g. "Fantasmic 9pm")
    // before lookup, same as import/hydration, so manual entries with a
    // time typed into the name still resolve. Only affects this lookup;
    // the caller still stores the original trimmed name.
    const lookupName = stripTrailingTimeForInference(name);

    const resort = resolveManualEntryResort(dayId, excludeItemId);
    if (resort) return inferPlannerItemType(lookupName, resort);

    const dlrType = inferPlannerItemType(lookupName, "DLR");
    const wdwType = inferPlannerItemType(lookupName, "WDW");
    if (dlrType !== "attraction") return dlrType;
    if (wdwType !== "attraction") return wdwType;

    return "attraction";
  }

  // Phase 9.6 — true when the manually-entered name matches a known
  // attraction/dining/entertainment/(EXP.1) experience item, using the same
  // resort-resolution precedence as inferManualAddType. Unknown names are
  // eligible for the manual custom-type selector.
  function isManualEntryKnown(name: string, dayId: string, excludeItemId?: string): boolean {
    const lookupName = stripTrailingTimeForInference(name);
    const resort = resolveManualEntryResort(dayId, excludeItemId);
    if (resort) return isKnownPlannerName(lookupName, resort);
    return isKnownPlannerName(lookupName, "DLR") || isKnownPlannerName(lookupName, "WDW");
  }

  // Phase 9.6 — resolve the type to store for a manually entered/edited
  // name: known names always use automatic inference (selector hidden,
  // unchanged behavior); unknown names use the user's selected custom type
  // (defaults to "attraction").
  function resolveManualEntryType(
    name: string,
    dayId: string,
    customType: PlannerItemType,
    excludeItemId?: string
  ): PlannerItemType {
    if (isManualEntryKnown(name, dayId, excludeItemId)) {
      return inferManualAddType(name, dayId, excludeItemId);
    }
    return customType;
  }

  // Phase 9.3 follow-up — resolve a day's real resort context for dining/
  // entertainment display, same precedence (and same selectedResort
  // exclusion) as inferManualAddType: explicit park override, else inferred
  // from that day's actual items, else undefined ("no real context yet").
  // Used only to decide whether a shared cross-resort name should display
  // a single park or a combined/ambiguous location.
  function resolveDayContextResort(dayId: string): ResortId | undefined {
    const override = dayParks[dayId];
    const overrideResort = override ? PARK_TO_RESORT[override] : undefined;
    if (overrideResort) return overrideResort;
    const dayItems = items.filter((it) => it.dayId === dayId);
    return dayItems.length > 0 ? (inferPlansContext(dayItems).resort ?? undefined) : undefined;
  }

  // Shared pipeline for both paste and file import.
  // Normalizes Unicode dashes per-line before calling parseLine.
  function processImportText(text: string) {
    const lines = text.split("\n");
    const parsedLines: { name: string; timeLabel: string }[] = [];
    for (const line of lines) {
      const normalized = line.replace(/[\u2013\u2014]/g, "-");
      const parsed = parseLine(normalized);
      if (parsed) {
        parsedLines.push({ name: stripEnDashSuffix(parsed.name), timeLabel: parsed.timeLabel });
      }
    }
    if (parsedLines.length === 0) {
      setImportError("No valid activities found. Check your text and try again.");
      return;
    }
    // Fix 6 (Phase 8.1.1) / Phase 9.3 follow-up \u2014 run context inference
    // BEFORE type inference, using placeholder items (name/timeLabel only \u2014
    // type doesn't affect inferPlansContext), so resort-scoped dining/
    // entertainment aliases classify against the resort this import
    // resolves to instead of a possibly-stale selectedResort.
    const placeholderItems: PlanItem[] = parsedLines.map((p) => ({
      id: "",
      name: p.name,
      timeLabel: p.timeLabel,
      dayId: activeDayId,
      type: "attraction",
    }));
    const inferredResort = applyImportContextInference(placeholderItems);
    const typeResort = inferredResort ?? selectedResort;
    const newItems: PlanItem[] = parsedLines.map((p) => ({
      id: makeId(),
      name: p.name,
      timeLabel: p.timeLabel,
      dayId: activeDayId,
      type: inferPlannerItemType(p.name, typeResort),
    }));
    // Signal the items-watcher that this is a real import — allows inference
    // to bypass session context even when the user manually changed resort/park
    // after a Clear All. Must be set before setItems so the watcher sees it.
    importJustRanRef.current = true;
    setItems((prev) => {
      const next = [...prev, ...newItems];
      return autoSortEnabled ? sortPlanItems(next) : next;
    });
    setImportText("");
    setMode("view");
  }

  function handleImport() {
    processImportText(importText);
  }

  function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = (ev.target?.result as string) ?? "";
      processImportText(text);
    };
    reader.readAsText(file);
    // Reset so selecting the same file again triggers onChange
    e.target.value = "";
  }

  // Convert CSV rows into TXT-like lines and feed into the shared import pipeline.
  // Format A (2+ cols): "<timeLabel> <name>" constructed from first two cells.
  // Format B (1 col):   treat the single cell as a plain TXT line.
  function processCSVText(text: string) {
    const rows = text.split("\n");
    const txtLines: string[] = [];
    for (const row of rows) {
      const trimmedRow = row.trim();
      if (!trimmedRow) continue;
      try {
        const cells = parseCSVRow(trimmedRow);
        if (cells.length === 0) continue;
        // Skip exact CSV header rows (case-insensitive, trimmed comparison)
        const c0 = cells[0].toLowerCase();
        const c1 = cells.length >= 2 ? cells[1].toLowerCase() : "";
        if (cells.length >= 2 && c0 === "timelabel" && c1 === "name") continue;
        if (cells.length === 1 && c0 === "line") continue;
        if (cells.length >= 2 && cells[1]) {
          // Two-column: time + name → assemble TXT-style line
          const timeCell = cells[0];
          const nameCell = cells[1];
          txtLines.push(timeCell ? `${timeCell} ${nameCell}` : nameCell);
        } else if (cells[0]) {
          // Single column: treat as plain TXT line
          txtLines.push(cells[0]);
        }
      } catch {
        // Skip malformed rows without crashing
      }
    }
    // Delegate to existing pipeline (handles empty-result error, sort, persist)
    processImportText(txtLines.join("\n"));
  }

  function handleCSVFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = (ev.target?.result as string) ?? "";
      processCSVText(text);
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  function handleDelete(id: string) {
    setItems((prev) => prev.filter((it) => it.id !== id));
    setDeleteConfirmId(null);
  }

  // Phase 8.0 / 8.0.8 — reorder within the active day.
  // itemId is the stable identity of the clicked item; displayIndex is kept
  // only for the top-boundary guard (index === 0 ⇒ already at top).
  // Inside the updater, the current position is re-resolved from itemId so
  // a stale render-time displayIndex can never target the wrong item.
  function moveUp(displayIndex: number, itemId: string) {
    if (displayIndex === 0) return;
    setItems((prev) => {
      const dayItems = prev.filter((it) => it.dayId === activeDayId);
      const liveIdx = dayItems.findIndex((it) => it.id === itemId);
      if (liveIdx <= 0) return prev; // not found or already at top
      const idAbove = dayItems[liveIdx - 1].id;
      const gA = prev.findIndex((it) => it.id === itemId);
      const gB = prev.findIndex((it) => it.id === idAbove);
      if (gA === -1 || gB === -1) return prev;
      const next = [...prev];
      [next[gA], next[gB]] = [next[gB], next[gA]];
      return next;
    });
  }

  function moveDown(itemId: string) {
    setItems((prev) => {
      const dayItems = prev.filter((it) => it.dayId === activeDayId);
      const liveIdx = dayItems.findIndex((it) => it.id === itemId);
      if (liveIdx === -1 || liveIdx >= dayItems.length - 1) return prev;
      const idBelow = dayItems[liveIdx + 1].id;
      const gA = prev.findIndex((it) => it.id === itemId);
      const gB = prev.findIndex((it) => it.id === idBelow);
      if (gA === -1 || gB === -1) return prev;
      const next = [...prev];
      [next[gA], next[gB]] = [next[gB], next[gA]];
      return next;
    });
  }

  function handleClearAll() {
    setItems([]);
    setDeleteConfirmId(null);
    setClearConfirm(false);
    // Fix 5: reset all day-level transient UI state on full reset
    setClearDayTargetId(null);
    setRemoveConfirmDayId(null);
    // Phase 8.1 — full reset: revert to one empty Day 1, clear all day metadata.
    const _profileId = getActiveProfileId();
    const _daysKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "days");
    const _activeDayKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "activeDayId");
    const _dayMetaKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayMeta");
    daysKeyRef.current = _daysKey;
    activeDayKeyRef.current = _activeDayKey;
    dayMetaKeyRef.current = _dayMetaKey;
    const resetDays = ["day-1"];
    setDays(resetDays);
    saveDays(resetDays, _daysKey, true);
    setActiveDayId("day-1");
    saveActiveDayId("day-1", _activeDayKey);
    setDayMeta({});
    saveDayMeta({}, _dayMetaKey, true);
    // Phase 8.4 — Clear All resets all day park overrides
    const _dayParksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayParks");
    dayParksKeyRef.current = _dayParksKey;
    setDayParks({});
    saveDayParks({}, _dayParksKey, true);
    // Phase 9.6 backup gap fix — Clear All also resets per-day auto fallbacks.
    const _dayAutoFallbacksKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "dayAutoFallbacks");
    dayAutoFallbacksKeyRef.current = _dayAutoFallbacksKey;
    setDayAutoFallbacks({});
    saveDayAutoFallbacks({}, _dayAutoFallbacksKey, true);
    // Phase 7.3.6: "Clear All" is a full session reset — the user is starting
    // fresh, so both the inference gate and the stored session context must be
    // cleared. Without this, a subsequent import is blocked on two levels:
    //   1. contextInferredRef stays true → items-watcher guard exits immediately
    //   2. dwp.selectedResort/Park keys still exist → readSessionContext().exists
    //      returns true → watcher treats it as an explicit selection and skips inference
    contextInferredRef.current = false;
    initialItemCountRef.current = 0; // re-open import-inference eligibility
    try { localStorage.removeItem(resortKeyRef.current); } catch {}
    try { localStorage.removeItem(parkKeyRef.current); } catch {}
    // Phase 9.3 follow-up — clearing the session-context storage keys above
    // is not enough on its own: selectedResort/selectedPark are in-memory
    // React state and were left untouched, so a day left with zero items
    // (no override, nothing to infer from) kept showing whatever resort/park
    // was active before Clear All. That stale state then made the next
    // manual add of a shared cross-resort item (e.g. Oga's Cantina) look
    // like it belonged to the old park. Reset to settings defaults, same
    // fallback used at initial mount with no session context.
    const { defaultResort, defaultPark } = getSettingsDefaults();
    setSelectedResort(defaultResort);
    const resetPark = RESORT_PARKS[defaultResort].find((p) => p === defaultPark)
      ? defaultPark
      : RESORT_PARKS[defaultResort][0];
    setSelectedPark(resetPark as ParkId);
    // Phase 8.3.2 — Clear All is a full planner reset; wipe Lightning so no
    // hidden day-scoped items survive into the next session (BUG C fix).
    const _lightningKey = resolveAccountScopedKey(activeUserIdRef.current, _profileId, "lightning");
    lightningKeyRef.current = _lightningKey;
    // Genuine user edit (Clear All) — see saveToStorage's own doc above.
    commitOrdinaryLocalEdit(_lightningKey, JSON.stringify({ version: 1, items: [] }), true);
  }

  function handleToggleSort(checked: boolean) {
    setAutoSortEnabled(checked);
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(checked));
    } catch {
      // quota / security errors must not crash the app
    }
    // If enabling, re-sort the current list immediately
    if (checked) {
      setItems((prev) => sortPlanItems(prev));
    }
  }

  // Phase 8.2 — Export active day plans only (day-plan-export format).
  function handleExportDay() {
    const activeDayPlans = items.filter((it) => it.dayId === activeDayId);
    // Phase 9.6 polish — for Auto days (no manual park override), snapshot the
    // current effective park so custom-only days can restore park context on
    // import. Omitted for manual-park days (their override lives in dayParks,
    // not in the day-plan payload).
    const autoParkFallback = dayParks[activeDayId] ? undefined : (resolveDayPark(activeDayId) ?? undefined);
    const payload = buildDayPlanExportPayload(activeDayPlans, autoParkFallback);
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const a = document.createElement("a");
    a.href = url;
    a.download = `disney-wait-planner-day-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Phase 8.2 — Export full planner backup (planner-backup format).
  function handleExportBackup() {
    // Phase 8.3.2 — include current Lightning items in full backup.
    // SH.2.6 — reads Lightning's EFFECTIVE DURABLE value (canonical + any
    // still-unresolved edit fact — see readLatestDurableValue()'s own doc
    // in syncHelper.ts), never canonical-only localStorage.getItem(): same
    // rationale as handleRemoveDay's own SH.2.1 P1 fix above (this
    // function's own prior comment referenced it as still using "the same
    // direct-localStorage pattern" — that gap is what this closes). An
    // exported backup is user-visible/exported planner state; a
    // "committed-unprotected" Lightning edit surviving only in an edit
    // fact must not be silently dropped from it.
    let lightningItems: LightningBackupItem[] = [];
    try {
      const rawLightning = readLatestDurableValue(lightningKeyRef.current);
      if (rawLightning) {
        const parsed = JSON.parse(rawLightning) as unknown;
        if (
          typeof parsed === "object" && parsed !== null &&
          (parsed as Record<string, unknown>).version === 1 &&
          Array.isArray((parsed as Record<string, unknown>).items)
        ) {
          lightningItems = ((parsed as Record<string, unknown>).items as LightningBackupItem[])
            // Phase 8.3.3 — normalize dayId at export time so pre-8.3 items
            // (missing/invalid dayId) are safely canonical before entering the payload.
            .map((it) => ({ ...it, dayId: normalizeDayId(it.dayId) }));
        }
      }
    } catch {}
    // Phase 9.6 backup gap fix — snapshot effective park for every Auto day so
    // custom-only days can restore their park context. resolveDayPark already
    // applies the day-scoped priority chain (override → inference →
    // dayAutoFallbacks); a day with none of those is left out rather than
    // fabricating a fallback (Phase 10.4.2 — resolveDayPark no longer
    // substitutes a global/previous-day park for a genuinely unresolved day).
    const backupDayAutoFallbacks: Record<string, string> = {};
    for (const dayId of days) {
      if (!dayParks[dayId]) {
        const resolved = resolveDayPark(dayId);
        if (resolved) backupDayAutoFallbacks[dayId] = resolved;
      }
    }
    const payload = buildPlannerBackupPayload({
      days,
      plans: items,
      activeDayId,
      dayMeta,
      lightning: lightningItems,
      dayParks,
      dayAutoFallbacks: backupDayAutoFallbacks,
    });
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const a = document.createElement("a");
    a.href = url;
    a.download = `disney-wait-planner-backup-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Phase 8.9.1 — Export plans-only backup (no Lightning).
  function handleExportPlansBackup() {
    // Phase 9.6 backup gap fix — same dayAutoFallbacks snapshot as full backup.
    // Phase 10.4.2 — skip days resolveDayPark leaves unresolved rather than
    // fabricating a fallback for them.
    const backupDayAutoFallbacks: Record<string, string> = {};
    for (const dayId of days) {
      if (!dayParks[dayId]) {
        const resolved = resolveDayPark(dayId);
        if (resolved) backupDayAutoFallbacks[dayId] = resolved;
      }
    }
    const payload = buildPlannerBackupPayload({
      days,
      plans: items,
      activeDayId,
      dayMeta,
      lightning: [],
      dayParks,
      dayAutoFallbacks: backupDayAutoFallbacks,
    });
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);
    const a = document.createElement("a");
    a.href = url;
    a.download = `disney-wait-planner-plans-backup-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Phase 8.2 — Day plan context inference helper.
  // Runs inference only when importing into an empty day (bootstrap behavior).
  // Marks contextInferredRef=true so the reactive items-watcher does not re-run.
  function applyImportContextInference(inferenceBasis: PlanItem[]): ResortId | null {
    contextInferredRef.current = true;
    if (inferenceBasis.length === 0) return null;
    const inferred = inferPlansContext(inferenceBasis);
    if (inferred.resort) {
      const resolvedPark = (inferred.park ?? RESORT_PARKS[inferred.resort][0]) as ParkId;
      setSelectedResort(inferred.resort);
      setSelectedPark(resolvedPark);
      try { localStorage.setItem(resortKeyRef.current, inferred.resort); } catch {}
      try { localStorage.setItem(parkKeyRef.current, resolvedPark); } catch {}
      return inferred.resort;
    }
    return null;
  }

  // Phase 8.2 — Apply pending day import items to the target day.
  // targetDayId is the day selected at file-pick time (fix D — never drifts).
  // Imported items receive fresh local IDs to prevent collisions (fix E).
  // Called after user confirmation (non-empty day) or immediately (empty day).
  // autoParkFallback (Phase 9.6 polish) — park ID snapshotted at export time
  // for Auto days; applied only for empty-day bootstrap when inference yields
  // nothing, so custom-only days recover their effective park after import.
  function applyDayImport(
    importedItems: DayExportItem[],
    wasEmpty: boolean,
    targetDayId: string,
    autoParkFallback?: string
  ) {
    // Inference runs ONLY when importing into an empty day (bootstrap
    // behavior), and must happen BEFORE type inference below — otherwise
    // resort-scoped dining/entertainment aliases get classified against the
    // stale selectedResort instead of the resort this import is bootstrapping
    // into. Uses placeholder items (name/timeLabel only — type is irrelevant
    // to inferPlansContext) so resort inference doesn't depend on the type
    // classification it needs to inform.
    const placeholderItems: PlanItem[] = importedItems.map((it) => ({
      id: "",
      name: it.name,
      timeLabel: it.timeLabel,
      dayId: targetDayId,
      type: "attraction",
    }));
    // Resort used for type inference below. Bootstrap (empty day) runs the
    // full side-effecting context inference (updates live selectedResort/
    // park for the session); a confirmed import into a non-empty day must
    // NOT depend on whatever selectedResort/day is live at confirmation time
    // (Phase 9.3 follow-up — the user may have switched days/resort while the
    // confirmation modal was open), so it only uses a pure resort lookup:
    // the target day's park override, else a pure inference from the
    // imported items themselves, else selectedResort as a last resort.
    const targetDayParkResort = dayParks[targetDayId]
      ? PARK_TO_RESORT[dayParks[targetDayId]]
      : undefined;
    const inferredResort = wasEmpty
      ? applyImportContextInference(placeholderItems)
      : (inferPlansContext(placeholderItems).resort ?? null);

    // Phase 9.6 polish — when bootstrapping an empty day and inference
    // produced no resort (all-custom items), fall back to the park that
    // was snapshotted at export time. This restores the effective Auto
    // park for custom-only days without setting a manual park override.
    // dayParks is not modified; the day remains in Auto mode.
    // Normal inference from any known item added later will take precedence
    // (resolveDayPark step 2 > this preserved auto fallback).
    let effectiveResort = targetDayParkResort ?? inferredResort ?? null;
    if (wasEmpty && !effectiveResort && autoParkFallback && Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, autoParkFallback)) {
      const fallbackResort = PARK_TO_RESORT[autoParkFallback] as ResortId;
      const fallbackParkId = autoParkFallback as ParkId;
      setSelectedResort(fallbackResort);
      setSelectedPark(fallbackParkId);
      try { localStorage.setItem(resortKeyRef.current, fallbackResort); } catch {}
      try { localStorage.setItem(parkKeyRef.current, fallbackParkId); } catch {}
      // Phase 9.6 fix 1 — also store in dayAutoFallbacks so the park survives
      // a day switch (the day-switching effect reads dayAutoFallbacks when
      // inference fails; without this, returning to the imported day after
      // visiting another day would inherit that day's global selectedPark).
      // Phase 10.4.1 — also persisted (mirrors the restore-flow write above).
      const nextAutoFallbacks = { ...dayAutoFallbacks, [targetDayId]: fallbackParkId };
      setDayAutoFallbacks(nextAutoFallbacks);
      saveDayAutoFallbacks(nextAutoFallbacks, dayAutoFallbacksKeyRef.current, true);
      effectiveResort = fallbackResort;
    }
    const typeResort = effectiveResort ?? selectedResort;

    // Assign fresh IDs — do not preserve imported IDs (collision prevention, fix E).
    // TXT/CSV day-plan files never carry a `type` field, so fall back to
    // name-based inference there (keeps dining/entertainment/experience
    // recognition consistent across every import method). An explicit
    // dining/entertainment/experience `type` from a JSON day-plan export is
    // preserved as-is (unless the EXP.2 reclassification override applies);
    // a missing/unknown/"attraction" type is re-inferred from the name so
    // exports created before dining/entertainment support get upgraded
    // automatically. See resolvePlannerItemEffectiveType() for the full
    // precedence.
    const newItems: PlanItem[] = importedItems.map((it) => {
      const rawType = (it as { type?: unknown }).type;
      return {
        id: makeId(),
        name: it.name,
        timeLabel: it.timeLabel,
        dayId: targetDayId,
        type: resolvePlannerItemEffectiveType(rawType, it.name, typeResort),
      };
    });
    setItems((prev) => {
      const withoutTargetDay = prev.filter((it) => it.dayId !== targetDayId);
      const next = [...withoutTargetDay, ...newItems];
      return autoSortEnabled ? sortPlanItems(next) : next;
    });
    setPendingDayImportItems(null);
    setDayImportError("");
  }

  // Parse TXT lines into DayExportItem[] without assigning IDs or dayId.
  // IDs are assigned fresh in applyDayImport; dayId is set to the target day.
  function parseTxtToDayItems(text: string): DayExportItem[] {
    const lines = text.split("\n");
    const result: DayExportItem[] = [];
    for (const line of lines) {
      const normalized = line.replace(/[\u2013\u2014]/g, "-");
      const parsed = parseLine(normalized);
      if (parsed) {
        result.push({
          id: "", // placeholder — applyDayImport assigns fresh ID
          name: stripEnDashSuffix(parsed.name),
          timeLabel: parsed.timeLabel,
        });
      }
    }
    return result;
  }

  // Parse CSV text into DayExportItem[] via the shared TXT pipeline.
  // Mirrors processCSVText but returns items without mutating state.
  function parseCsvToDayItems(text: string): DayExportItem[] {
    const rows = text.split("\n");
    const txtLines: string[] = [];
    for (const row of rows) {
      const trimmedRow = row.trim();
      if (!trimmedRow) continue;
      try {
        const cells = parseCSVRow(trimmedRow);
        if (cells.length === 0) continue;
        const c0 = cells[0].toLowerCase();
        const c1 = cells.length >= 2 ? cells[1].toLowerCase() : "";
        if (cells.length >= 2 && c0 === "timelabel" && c1 === "name") continue;
        if (cells.length === 1 && c0 === "line") continue;
        if (cells.length >= 2 && cells[1]) {
          const timeCell = cells[0];
          const nameCell = cells[1];
          txtLines.push(timeCell ? `${timeCell} ${nameCell}` : nameCell);
        } else if (cells[0]) {
          txtLines.push(cells[0]);
        }
      } catch {
        // Skip malformed rows without crashing
      }
    }
    return parseTxtToDayItems(txtLines.join("\n"));
  }

  // Phase 8.2 — Day plan import via file picker.
  // Replaces ONLY target day items; no new day created; day label/date unchanged.
  // targetDayId is captured synchronously from the render that fired onChange,
  // so it always reflects the day active at file-selection time (fix D).
  function handleDayImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    // Clear stale pending/error state at the start of every new import attempt.
    setPendingDayImportItems(null);
    setDayImportError("");
    // Size guard before reading (1 MB)
    if (file.size > 1_048_576) {
      setDayImportError("File is too large to import (maximum: 1 MB).");
      e.target.value = "";
      return;
    }
    // Capture targetDayId synchronously at file-selection time to prevent day-switch drift.
    // Emptiness is re-checked at apply time via itemsRef to avoid stale closure snapshots.
    const targetDayId = activeDayId;
    const requestId = ++dayImportRequestRef.current;
    const fileName = file.name.toLowerCase();
    const reader = new FileReader();
    reader.onload = (ev) => {
      if (requestId !== dayImportRequestRef.current) return; // stale
      const text = (ev.target?.result as string) ?? "";
      let parsedResult: DayPlanImportResult | null = null;
      let errorMsg = "";

      if (fileName.endsWith(".json")) {
        // Inspect payload type before validating — reject full backups with guidance.
        let rawJson: unknown = null;
        try { rawJson = JSON.parse(text); } catch { /* fall through to error */ }
        if (rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)) {
          const t = (rawJson as Record<string, unknown>).type;
          if (t === "planner-backup") {
            errorMsg =
              "This file is a full planner backup. Use Backup / Restore to load it.";
          } else if (t === "day-plan-export") {
            const result = parseDayPlanImportPayload(rawJson);
            if (result === null) {
              errorMsg = "Invalid day plan export: the file structure or fields are not valid.";
            } else {
              parsedResult = result;
            }
          } else {
            errorMsg =
              "Invalid file: expected a day plan export (disney-wait-planner-day-*.json).";
          }
        } else {
          errorMsg = "Invalid file: could not parse as JSON.";
        }
      } else if (fileName.endsWith(".csv")) {
        const csvItems = parseCsvToDayItems(text);
        if (csvItems.length === 0) {
          errorMsg =
            "No valid activities found. Check your CSV file and try again.";
        } else {
          parsedResult = { items: csvItems };
        }
      } else {
        // .txt and other text extensions
        const txtItems = parseTxtToDayItems(text);
        if (txtItems.length === 0) {
          errorMsg =
            "No valid activities found. Check your text file and try again.";
        } else {
          parsedResult = { items: txtItems };
        }
      }

      if (errorMsg || parsedResult === null) {
        setDayImportError(errorMsg || "Import failed.");
        return;
      }

      const { items: parsedItems, autoParkFallback: importFallback } = parsedResult;
      setDayImportError("");
      // Re-check emptiness using current items state (itemsRef) to avoid stale closure.
      // targetDayId was captured at selection time and is not re-read here.
      const currentTargetDayItems = itemsRef.current.filter((it) => it.dayId === targetDayId);
      const wasEmpty = currentTargetDayItems.length === 0;
      if (wasEmpty) {
        // Empty day — apply immediately, no confirmation needed.
        applyDayImport(parsedItems, true, targetDayId, importFallback);
      } else {
        // Non-empty day — store pending state; show confirmation.
        setPendingDayImportItems({
          items: parsedItems,
          targetDayId,
          existingCount: currentTargetDayItems.length,
          autoParkFallback: importFallback,
        });
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  // Restore file handler: uses the safe backup file parser as the primary path,
  // then peeks at the raw JSON type only to provide specific error guidance.
  function handleRestoreFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    // Pre-read size guard (1 MB) — mirrors the guard inside parsePlannerBackupFile.
    if (file.size > 1_048_576) {
      setBackupRestoreError("File is too large to import (maximum: 1 MB).");
      e.target.value = "";
      return;
    }
    const requestId = ++restoreRequestRef.current;
    const reader = new FileReader();
    reader.onload = (ev) => {
      if (requestId !== restoreRequestRef.current) return; // stale
      const text = (ev.target?.result as string) ?? "";
      // Use the safe backup file parser as the primary validation path.
      const payload = parsePlannerBackupFile(text);
      if (payload) {
        setBackupRestoreError("");
        setRestoreConfirmPayload(payload);
        return;
      }
      // Parse failed — peek at type field to give specific guidance.
      let rawType: unknown = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          rawType = (parsed as Record<string, unknown>).type;
        }
      } catch { /* fall through */ }
      if (rawType === "day-plan-export") {
        setBackupRestoreError(
          "This file is a day plan export. Use Import to load it into the active day."
        );
      } else {
        setBackupRestoreError(
          "Invalid file: expected a planner backup (disney-wait-planner-backup-*.json)."
        );
      }
      setRestoreConfirmPayload(null);
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  // Phase 8.2 — Apply confirmed restore: replace entire planner state.
  function handleRestoreConfirm() {
    if (!restoreConfirmPayload) return;
    const { data } = restoreConfirmPayload;
    // Phase 11.2 — preserve the backup's own days[] order (dedupe only, no
    // numeric re-sort) so a reordered backup restores in the same order.
    const restoredDays: string[] = [...new Set(data.days as string[])];
    // Phase 8.9 — always land on Day 1 after restore, regardless of what was
    // active in the backup or before the restore was triggered. Phase 11.2 —
    // "Day 1" is positional: whichever day is first in the restored order.
    const restoredActiveDayId = restoredDays[0] ?? "day-1";
    // Only persist dayMeta keys that belong to actual restored days.
    const restoredDaysSet = new Set(restoredDays);

    // Phase 8.5 — restore dayParks from backup when present; fall back to {} for
    // older backups. Filter to valid park IDs that belong to restored days only.
    // Computed before restoredPlans (Phase 9.3 follow-up) so type inference
    // below can use each day's restored resort instead of selectedResort.
    const restoredDayParks: Record<string, string> = {};
    if (data.dayParks) {
      for (const [k, v] of Object.entries(data.dayParks)) {
        if (VALID_DAY_ID_RE.test(k) && isValidParkId(v) && restoredDaysSet.has(k)) {
          restoredDayParks[k] = v;
        }
      }
    }
    const dayResortMap = new Map<string, ResortId>();
    for (const [dayId, parkId] of Object.entries(restoredDayParks)) {
      const resort = PARK_TO_RESORT[parkId];
      if (resort) dayResortMap.set(dayId, resort);
    }
    // Fallback resort for days with no dayPark override — infer per day from
    // that day's own restored items (pure, no side effects on session
    // state), since a mixed-resort backup with no dayParks data would
    // otherwise get one global resort guess applied to every day.
    // Phase 9.3 follow-up — strip trailing time text (e.g. "Happily Ever
    // After 9pm") from the lookup name before inference, same as
    // import/hydration type resolution, so old backups without dayParks
    // still resolve a day's resort correctly. Only affects this inference
    // placeholder's name; restoredPlans below keeps the original name.
    const placeholderPlans: PlanItem[] = (data.plans as unknown[]).map((it) => {
      const r = it as Record<string, unknown>;
      return {
        id: r.id as string,
        name: stripTrailingTimeForInference(r.name as string),
        timeLabel: r.timeLabel as string,
        dayId: normalizeDayId(r.dayId),
        type: "attraction",
      };
    });
    const placeholdersByDay = new Map<string, PlanItem[]>();
    for (const p of placeholderPlans) {
      const list = placeholdersByDay.get(p.dayId) ?? [];
      list.push(p);
      placeholdersByDay.set(p.dayId, list);
    }
    const inferredResortByDay = new Map<string, ResortId | null>();
    for (const [dayId, dayItems] of placeholdersByDay) {
      inferredResortByDay.set(dayId, inferPlansContext(dayItems).resort ?? null);
    }

    const restoredPlans: PlanItem[] = (data.plans as unknown[]).map((it) => {
      const r = it as Record<string, unknown>;
      const dayId = normalizeDayId(r.dayId);
      const typeResort =
        dayResortMap.get(dayId) ?? inferredResortByDay.get(dayId) ?? selectedResort;
      return {
        id: r.id as string,
        name: r.name as string,
        timeLabel: r.timeLabel as string,
        dayId,
        type: resolvePlannerItemEffectiveType(r.type, r.name as string, typeResort),
      };
    });
    const restoredDayMeta: Record<string, DayMeta> =
      data.dayMeta
        ? (Object.fromEntries(
            Object.entries(data.dayMeta).filter(([k]) => restoredDaysSet.has(k))
          ) as Record<string, DayMeta>)
        : {};

    reseedNextId(restoredPlans);
    setItems(autoSortEnabled ? sortPlanItems(restoredPlans) : restoredPlans);
    setDays(restoredDays);
    saveDays(restoredDays, daysKeyRef.current, true);
    setActiveDayId(restoredActiveDayId);
    saveActiveDayId(restoredActiveDayId, activeDayKeyRef.current);
    setDayMeta(restoredDayMeta);
    saveDayMeta(restoredDayMeta, dayMetaKeyRef.current, true);
    // Phase 8.3.2 — Full restore replaces Lightning from backup payload.
    // data.lightning is present on new backups (fully replaces current state).
    // data.lightning is absent on old backups — fall back to empty so no
    // pre-restore items survive as hidden data across any day.
    const restoredLightningItems: LightningBackupItem[] = (data.lightning ?? []).map((it) => ({
      ...it,
      dayId: normalizeDayId(it.dayId),
    }));
    // Genuine user edit (confirmed backup restore) — see saveToStorage's own doc above.
    commitOrdinaryLocalEdit(lightningKeyRef.current, JSON.stringify({ version: 1, items: restoredLightningItems }), true);

    // Close modal and clear all transient UI state (I)
    setRestoreConfirmPayload(null);
    setBackupRestoreError("");
    setShowBackupRestore(false);
    setClearConfirm(false);
    setClearDayTargetId(null);
    setRemoveConfirmDayId(null);
    setDeleteConfirmId(null);
    setPendingDayImportItems(null);
    setDayImportError("");
    setDayParks(restoredDayParks);
    saveDayParks(restoredDayParks, dayParksKeyRef.current, true);

    // Phase 9.6 backup gap fix — restore per-day auto fallbacks for Auto days.
    // Only accept days that: (a) are in the restored set, (b) are NOT in
    // restoredDayParks (Auto only), (c) carry a valid own-property park ID.
    // Phase 10.4.1 — also persisted to profile-scoped localStorage (mirrors
    // restoredDayParks just above) so this authoritative Auto-day state
    // survives beyond the current session and is readable by
    // plannerContextSnapshot.ts for Tom.
    const restoredAutoFallbacks: Record<string, string> = {};
    if (data.dayAutoFallbacks) {
      for (const [k, v] of Object.entries(data.dayAutoFallbacks as Record<string, unknown>)) {
        if (
          VALID_DAY_ID_RE.test(k) &&
          restoredDaysSet.has(k) &&
          !restoredDayParks[k] &&
          typeof v === "string" &&
          Object.prototype.hasOwnProperty.call(PARK_TO_RESORT, v)
        ) {
          restoredAutoFallbacks[k] = v;
        }
      }
    }
    setDayAutoFallbacks(restoredAutoFallbacks);
    dayAutoFallbacksKeyRef.current = resolveAccountScopedKey(activeUserIdRef.current, activeProfileIdRef.current, "dayAutoFallbacks");
    saveDayAutoFallbacks(restoredAutoFallbacks, dayAutoFallbacksKeyRef.current, true);
  }

  // Phase 10.4.2 — active day's resolved park for render, computed once so
  // the park selector and wait-overlay label agree; null (unresolved) is a
  // valid, expected state for an Auto day with no park context of its own.
  const activeDayPark = ready ? resolveDayPark(activeDayId) : null;
  // Phase 14.6C — read-only view of the active day's items for the official-schedule block (stable identity between edits).
  const activeDayItems = useMemo(() => items.filter((it) => it.dayId === activeDayId), [items, activeDayId]);

  // SH.4.1a — ACCOUNT-AWARE LOCAL CONTENT OWNERSHIP RENDER GATE. Placed
  // after every hook above (this early return never skips a hook call) and
  // before the ordinary render below: while `localContentWithheld` is true,
  // this profile's physical planner bytes are known to belong to a
  // DIFFERENT, already-known authenticated account, so nothing below — the
  // items list, the Add/Edit forms, day management, import/export — is
  // reachable at all. SH.4 Codex P1 fix — "Qualified storage ownership
  // gate": the authenticated branch now always sets `localContentWithheld`
  // to `false` (see contentOwnershipMismatch's own doc in the auth-
  // transition effect above) — this gate's foreign-content half is
  // structurally unreachable now that authenticated planner domains are
  // account-qualified, but the gate itself remains in place for the
  // `sessionStatus === "loading"` half evaluateLocalContentWithheld() also
  // covers. `items`/`days`/`dayMeta`/`dayParks` React state is
  // deliberately left completely UNTOUCHED here (never blanked/reset):
  // this page's own persist effect (`saveToStorage(items, ...)`, keyed on
  // `[items, initialized]`) would otherwise immediately overwrite this
  // profile's actual stored bytes with an empty value the instant this
  // gate cleared `items` — destroying the very content this gate exists to
  // protect. A short-lived flash of the loaded (possibly foreign) content
  // during the gap between this component's first paint and this effect's
  // first run is an accepted, unavoidable consequence of local-first
  // rendering (session identity is never known synchronously at mount —
  // the SAME trade-off the SH.4.1 active-profile correction already makes);
  // what this gate guarantees is that no further render or edit can ever
  // build on it once identity is known.
  //
  // SH.4.1 Plans-migration Codex P1 fix — "Session-loading protection."
  // `localContentWithheld` alone only reflects a KNOWN-foreign verdict,
  // computed by the auth-transition effect's "authenticated" branch — which
  // never runs at all while `sessionStatus === "loading"`, so this gate
  // previously stayed open (whatever it was on the prior render — `false`
  // on a fresh mount) for the entire loading window, not just the single
  // unavoidable first-paint tick the comment above accepts. Routed through
  // evaluateLocalContentWithheld() (syncHelper.ts) so an unresolved session
  // ALSO withholds outright, regardless of `localContentWithheld`'s own
  // (necessarily stale, since identity isn't known yet) value — see that
  // function's own doc for the full rationale. Once `sessionStatus` leaves
  // "loading", this defers entirely to the existing, unchanged
  // `localContentWithheld` verdict.
  if (evaluateLocalContentWithheld(sessionStatus === "loading", localContentWithheld)) {
    // Deliberately inline-styled, not the .plans-container/.empty-state
    // classes used below: those are defined inside the <style> tag that is
    // part of the NORMAL render this early return replaces, so they would
    // never actually apply here.
    return (
      <div style={{ maxWidth: 480, margin: "0 auto", padding: "2rem 1rem", textAlign: "center" }}>
        <p>Verifying your account&rsquo;s saved data for this profile&hellip;</p>
        <p style={{ color: "var(--text-muted)", fontSize: "0.9rem" }}>This only takes a moment.</p>
      </div>
    );
  }

  return (
    <>
      <style>{`
        .plans-container {
          max-width: 480px;
          margin: 0 auto;
          padding: 0 0 4rem 0;
        }
        .plans-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
          margin-bottom: 1.5rem;
        }
        .plans-title {
          font-size: 1.75rem;
          font-weight: 700;
          color: var(--text-title);
        }
        .plans-disclaimer {
          font-size: 0.75rem;
          color: var(--text-faint);
          line-height: 1.4;
          margin: -0.75rem 0 1.25rem;
        }
        .plans-header-actions {
          display: flex;
          gap: 0.5rem;
          flex-shrink: 0;
        }
        .btn-add {
          background-color: var(--accent-selected-bg);
          color: #fff;
          border: none;
          border-radius: 8px;
          font-size: 1rem;
          font-weight: 600;
          padding: 0.6rem 1.25rem;
          cursor: pointer;
          min-height: 44px;
          min-width: 44px;
          white-space: nowrap;
        }
        .btn-add:active {
          background-color: var(--accent-hover);
        }
        .btn-import {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          background-color: var(--surface);
          color: var(--status-info);
          border: 1px solid var(--accent-selected-bg);
          border-radius: 8px;
          font-size: 1rem;
          font-weight: 600;
          padding: 0.6rem 1.25rem;
          cursor: pointer;
          min-height: 44px;
          min-width: 44px;
          white-space: nowrap;
          text-decoration: none;
          box-sizing: border-box;
        }
        .btn-import:active {
          background-color: var(--info-bg);
        }
        .btn-import:disabled {
          opacity: 0.3;
          cursor: not-allowed;
        }
        .btn-clear {
          background-color: var(--surface);
          color: var(--status-danger);
          border: 1px solid var(--status-danger-border);
          border-radius: 8px;
          font-size: 1rem;
          font-weight: 600;
          padding: 0.6rem 1.25rem;
          cursor: pointer;
          min-height: 44px;
          min-width: 44px;
          white-space: nowrap;
        }
        .btn-clear:active {
          background-color: var(--danger-bg);
        }
        .btn-clear:disabled {
          opacity: 0.3;
          cursor: not-allowed;
        }
        @media (max-width: 640px) {
          .plans-header {
            flex-direction: column;
            align-items: stretch;
          }
          .plans-header-actions {
            flex-wrap: wrap;
            gap: 0.625rem 0.5rem;
            margin-top: 0.25rem;
          }
          .btn-clear {
            flex: 1 1 100%;
            font-size: 0.9rem;
          }
          .btn-import {
            flex: 1 1 calc(33.333% - 0.334rem);
          }
          .btn-add {
            flex: 0 0 100%;
          }
          .btn-file-label {
            flex: 1 1 auto;
            justify-content: center;
          }
        }
        .clear-confirm-row {
          margin-top: 0.75rem;
          margin-bottom: 1rem;
        }
        .sort-toggle-row {
          display: flex;
          align-items: center;
          margin-bottom: 1rem;
        }
        .sort-toggle-label {
          display: flex;
          align-items: center;
          gap: 0.5rem;
          font-size: 0.875rem;
          color: var(--text);
          cursor: pointer;
          min-height: 44px;
          user-select: none;
        }
        .sort-toggle-label input[type="checkbox"] {
          width: 18px;
          height: 18px;
          cursor: pointer;
          accent-color: var(--accent-selected-bg);
          flex-shrink: 0;
        }
        .empty-state {
          text-align: center;
          padding: 3rem 1rem;
          color: var(--text-muted);
        }
        .empty-icon {
          font-size: 3rem;
          margin-bottom: 0.75rem;
        }
        .empty-text {
          font-size: 1.1rem;
          margin-bottom: 0.5rem;
        }
        .empty-hint {
          font-size: 0.9rem;
          color: var(--text-faint);
        }
        .timeline {
          list-style: none;
          position: relative;
        }
        .timeline::before {
          content: "";
          position: absolute;
          left: 20px;
          top: 0;
          bottom: 0;
          width: 2px;
          background-color: var(--skeleton);
          z-index: 0;
        }
        .timeline-item {
          position: relative;
          display: flex;
          flex-direction: column;
          padding-left: 52px;
          margin-bottom: 0.75rem;
          z-index: 1;
        }
        .step-circle {
          position: absolute;
          left: 0;
          top: 14px;
          width: 42px;
          height: 42px;
          border-radius: 50%;
          background-color: var(--accent-selected-bg);
          color: #fff;
          font-size: 0.875rem;
          font-weight: 700;
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 2;
          flex-shrink: 0;
        }
        .item-card {
          background: var(--surface);
          border-radius: 10px;
          padding: 0.75rem 1rem;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
          border: 1px solid var(--border-soft);
          min-height: 72px;
          display: flex;
          flex-direction: column;
          gap: 0.25rem;
        }
        .item-top {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 0.5rem;
        }
        .item-name {
          font-size: 1rem;
          font-weight: 600;
          color: var(--text-strong);
          word-break: break-word;
          overflow-wrap: break-word;
        }
        .item-canonical {
          font-size: 0.7rem;
          color: var(--text-faint);
          font-style: italic;
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-park {
          font-size: 0.7rem;
          color: var(--text-faint);
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-availability {
          font-size: 0.7rem;
          color: var(--text-faint);
          font-style: italic;
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-legacy {
          font-size: 0.7rem;
          color: var(--status-warning);
          font-weight: 600;
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-refurb-warning {
          font-size: 0.7rem;
          color: var(--status-warning);
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-refurb-info {
          font-size: 0.7rem;
          color: var(--text-faint);
          line-height: 1.3;
          margin-top: 0.1rem;
          word-break: break-word;
        }
        .item-time {
          font-size: 0.8rem;
          color: var(--text-muted);
          margin-top: 0.1rem;
        }
        .item-actions {
          display: flex;
          gap: 0.25rem;
          flex-shrink: 0;
          margin-top: -0.1rem;
        }
        .icon-btn {
          background: none;
          border: 1px solid var(--border-soft);
          border-radius: 6px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          min-width: 44px;
          min-height: 44px;
          font-size: 1rem;
          color: var(--text-muted);
          padding: 0;
          transition: background-color 0.15s;
        }
        .icon-btn:active {
          background-color: var(--surface-muted);
        }
        .icon-btn:disabled {
          opacity: 0.3;
          cursor: not-allowed;
        }
        .icon-btn.danger {
          color: var(--status-danger);
          border-color: var(--status-danger-border);
        }
        .reorder-group {
          display: flex;
          gap: 0.25rem;
          margin-top: 0.5rem;
          border-top: 1px solid var(--surface-muted);
          padding-top: 0.5rem;
        }
        .confirm-row {
          display: flex;
          align-items: center;
          gap: 0.75rem;
          margin-top: 0.5rem;
          padding: 0.5rem 0.75rem;
          background-color: var(--danger-bg);
          border-radius: 6px;
          border: 1px solid var(--status-danger-border);
        }
        .confirm-text {
          font-size: 0.85rem;
          color: var(--status-danger);
          flex: 1;
        }
        .btn-confirm-delete {
          background-color: var(--danger-solid-bg);
          color: #fff;
          border: none;
          border-radius: 6px;
          font-size: 0.8rem;
          font-weight: 600;
          padding: 0.4rem 0.75rem;
          cursor: pointer;
          min-height: 36px;
          white-space: nowrap;
        }
        .btn-confirm-delete:active {
          background-color: var(--danger-solid-hover);
        }
        .btn-cancel-delete {
          background: none;
          border: 1px solid var(--border-soft);
          border-radius: 6px;
          font-size: 0.8rem;
          padding: 0.4rem 0.75rem;
          cursor: pointer;
          min-height: 36px;
          color: var(--text-muted);
        }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.45);
          z-index: 100;
          display: flex;
          align-items: flex-end;
          justify-content: center;
        }
        @media (min-width: 480px) {
          .backdrop {
            align-items: center;
          }
        }
        .modal {
          background: var(--surface);
          border-radius: 16px 16px 0 0;
          width: 100%;
          max-width: 480px;
          box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.15);
          /* Constrain to visible viewport so keyboard doesn't bury the sheet.
             dvh (dynamic viewport height) shrinks when the soft keyboard opens;
             vh fallback for browsers that don't support dvh yet. */
          max-height: 85vh;
          max-height: 85dvh;
          /* Flex column so title, scrollable body, and actions stack cleanly */
          display: flex;
          flex-direction: column;
          /* overflow:hidden removed — it was clipping the AttractionSuggestInput
             absolute dropdown; modal-body handles its own overflow-y:auto scroll */
        }
        @media (min-width: 480px) {
          .modal {
            border-radius: 16px;
          }
        }
        .modal-title {
          font-size: 1.25rem;
          font-weight: 700;
          color: var(--text-title);
          padding: 1.5rem 1.25rem 0;
          flex-shrink: 0;
          margin-bottom: 1.25rem;
        }
        /* Scrollable body — grows to fill available space between title and actions */
        .modal-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          -webkit-overflow-scrolling: touch;
          padding: 0 1.25rem 1.25rem;
          /* scroll-padding keeps the focused input clear of the title bar */
          scroll-padding-top: 0.5rem;
        }
        .form-field {
          margin-bottom: 1rem;
        }
        .form-label {
          display: block;
          font-size: 0.875rem;
          font-weight: 600;
          color: var(--text);
          margin-bottom: 0.4rem;
        }
        .form-input {
          width: 100%;
          border: 1px solid var(--border);
          border-radius: 8px;
          padding: 0.7rem 0.875rem;
          font-size: 1rem;
          color: var(--text-strong);
          background: var(--surface);
          outline: none;
          min-height: 48px;
          font-family: inherit;
          box-sizing: border-box;
        }
        .form-input:focus {
          border-color: var(--accent-selected-bg);
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
        }
        .form-input.error {
          border-color: var(--status-danger);
        }
        .form-textarea {
          width: 100%;
          border: 1px solid var(--border);
          border-radius: 8px;
          padding: 0.7rem 0.875rem;
          font-size: 0.9rem;
          color: var(--text-strong);
          background: var(--surface);
          outline: none;
          font-family: inherit;
          resize: vertical;
          min-height: 160px;
          box-sizing: border-box;
          line-height: 1.7;
        }
        .form-textarea::placeholder {
          opacity: 0.6;
        }
        .form-textarea:focus {
          border-color: var(--accent-selected-bg);
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
        }
        .form-error {
          font-size: 0.8rem;
          color: var(--status-danger);
          margin-top: 0.3rem;
        }
        .form-hint {
          font-size: 0.78rem;
          color: var(--text-faint);
          margin-top: 0.25rem;
        }
        .modal-actions {
          display: flex;
          gap: 0.75rem;
          flex-shrink: 0;
          padding: 1rem 1.25rem;
          /* Keep safe distance from the home indicator on notched devices */
          padding-bottom: max(1rem, env(safe-area-inset-bottom));
          border-top: 1px solid var(--surface-muted);
        }
        .btn-save {
          flex: 1;
          background-color: var(--accent-selected-bg);
          color: #fff;
          border: none;
          border-radius: 8px;
          font-size: 1rem;
          font-weight: 600;
          padding: 0.75rem;
          cursor: pointer;
          min-height: 48px;
        }
        .btn-save:active {
          background-color: var(--accent-hover);
        }
        .btn-cancel {
          flex: 1;
          background: none;
          border: 1px solid var(--border);
          border-radius: 8px;
          font-size: 1rem;
          color: var(--text);
          padding: 0.75rem;
          cursor: pointer;
          min-height: 48px;
        }
        .btn-cancel:active {
          background-color: var(--surface-muted);
        }
        .file-input-hidden {
          display: none;
        }
        .btn-file-label {
          display: inline-flex;
          align-items: center;
          gap: 0.4rem;
          background-color: var(--surface);
          color: var(--text);
          border: 1px solid var(--border);
          border-radius: 8px;
          font-size: 0.9rem;
          font-weight: 500;
          padding: 0.6rem 1rem;
          cursor: pointer;
          min-height: 44px;
          white-space: nowrap;
        }
        .btn-file-label:active {
          background-color: var(--surface-muted);
        }
        .item-name-row {
          display: flex;
          align-items: baseline;
          flex-wrap: wrap;
          gap: 0.35rem;
        }
        /* Structural properties only — colors applied via inline style
           to stay in exact parity with the Wait Times page WaitBadge. */
        .wait-badge {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          font-size: 0.7rem;
          font-weight: 600;
          padding: 0.15rem 0.45rem;
          border-radius: 4px;
          white-space: nowrap;
          line-height: 1.4;
          flex-shrink: 0;
          min-width: 52px;
          text-align: center;
        }
        .wait-scope-label {
          font-size: 0.7rem;
          color: var(--text-faint);
          margin: -0.4rem 0 0.75rem;
        }
        /* Resort toggle — matches Wait Times page visual style */
        .plans-resort-row {
          display: flex;
          gap: 8px;
          margin-bottom: 0.75rem;
        }
        .plans-resort-tab {
          flex: 1 1 0%;
          padding: 8px 6px;
          border-radius: 8px;
          border: 1px solid var(--border);
          cursor: pointer;
          font-weight: 600;
          font-size: 13px;
          line-height: 1.2;
          text-align: center;
          transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
          min-height: 36px;
        }
        /* Park selector — same visual style as the resort selector above */
        .plans-park-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-bottom: 0.75rem;
        }
        .plans-park-tab {
          flex: 1 1 calc(50% - 3px);
          min-width: 0;
          padding: 6px 4px;
          border-radius: 8px;
          border: 1px solid var(--border);
          cursor: pointer;
          font-weight: 500;
          font-size: 12px;
          line-height: 1.3;
          text-align: center;
          transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
          min-height: 32px;
        }
        /* Phase 8.0 — Day Selector */
        .day-selector-row {
          display: flex;
          gap: 0.5rem;
          margin-bottom: 1rem;
          flex-wrap: wrap;
          align-items: center;
        }
        /* Phase 8.0 — standalone "btn-day" used for + Add Day button only */
        .btn-day {
          background-color: var(--surface-subtle);
          color: var(--text);
          border: 1px solid var(--border);
          border-radius: 8px;
          font-size: 0.875rem;
          font-weight: 600;
          padding: 0.5rem 0.875rem;
          cursor: pointer;
          min-height: 36px;
          white-space: nowrap;
          transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
        }
        .btn-day:active {
          opacity: 0.85;
        }
        /* Phase 8.1 — compound day pill (wrapper replaces per-day .btn-day) */
        .day-pill {
          display: inline-flex;
          align-items: stretch;
          border-radius: 8px;
          overflow: hidden;
          border: 1px solid var(--border);
          white-space: nowrap;
        }
        .day-pill-active {
          border-color: var(--accent-selected-bg);
        }
        .btn-day-select {
          background-color: var(--surface-subtle);
          color: var(--text);
          border: none;
          font-size: 0.875rem;
          font-weight: 600;
          padding: 0.5rem 0.5rem 0.5rem 0.875rem;
          cursor: pointer;
          min-height: 36px;
          transition: background-color 0.15s ease, color 0.15s ease;
        }
        .day-pill-active .btn-day-select {
          background-color: var(--accent-selected-bg);
          color: #fff;
        }
        .btn-day-select:active {
          opacity: 0.85;
        }
        .day-count {
          font-weight: 400;
          font-size: 0.8rem;
          margin-left: 0.25rem;
          opacity: 0.75;
        }
        .day-pill-divider {
          width: 1px;
          background-color: var(--border);
          flex-shrink: 0;
        }
        .day-pill-active .day-pill-divider {
          background-color: rgba(255, 255, 255, 0.3);
        }
        /* Phase 11.2 cosmetic — a wider variant of the same divider, used
           only at the boundary between the reorder controls (↑↓) and the
           day-management controls (Edit/Duplicate/Remove) so that group
           break reads more clearly than the plain 1px dividers separating
           individual buttons within each group. Same color tokens as
           .day-pill-divider — just thicker — so it stays visually
           consistent rather than introducing a new treatment. */
        .day-pill-group-divider {
          width: 3px;
          background-color: var(--border);
          flex-shrink: 0;
        }
        .day-pill-active .day-pill-group-divider {
          background-color: rgba(255, 255, 255, 0.3);
        }
        .btn-day-icon {
          background-color: var(--surface-subtle);
          color: var(--text-faint);
          border: none;
          font-size: 0.75rem;
          padding: 0 0.45rem;
          cursor: pointer;
          min-height: 36px;
          min-width: 30px;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background-color 0.15s ease, color 0.15s ease;
          line-height: 1;
        }
        .day-pill-active .btn-day-icon {
          background-color: var(--accent-selected-bg);
          color: rgba(255, 255, 255, 0.7);
        }
        .btn-day-icon:hover {
          background-color: var(--skeleton);
          color: var(--text);
        }
        .day-pill-active .btn-day-icon:hover {
          background-color: var(--accent-hover);
          color: #fff;
        }
        /* Phase 11.2 — boundary Move Up/Down (already first/last day) */
        .btn-day-icon:disabled {
          opacity: 0.35;
          cursor: not-allowed;
        }
        .btn-day-icon:disabled:hover {
          background-color: var(--surface-subtle);
          color: var(--text-faint);
        }
        .day-pill-active .btn-day-icon:disabled:hover {
          background-color: var(--accent-selected-bg);
          color: rgba(255, 255, 255, 0.7);
        }
        /* Phase 13.2 — keep disabled controls legible on dark surfaces */
        :root[data-theme="dark"] .btn-import:disabled,
        :root[data-theme="dark"] .btn-clear:disabled,
        :root[data-theme="dark"] .icon-btn:disabled {
          opacity: 0.55;
        }
        :root[data-theme="dark"] .btn-day-icon:disabled {
          opacity: 0.6;
        }
        .btn-day-remove {
          background-color: var(--surface-subtle);
          color: var(--text-faint);
          border: none;
          font-size: 1rem;
          padding: 0 0.45rem;
          cursor: pointer;
          min-height: 36px;
          min-width: 30px;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background-color 0.15s ease, color 0.15s ease;
          line-height: 1;
        }
        .day-pill-active .btn-day-remove {
          background-color: var(--accent-selected-bg);
          color: rgba(255, 255, 255, 0.65);
        }
        .btn-day-remove:hover {
          background-color: var(--danger-bg);
          color: var(--danger-soft-fg);
        }
        .day-pill-active .btn-day-remove:hover {
          background-color: var(--accent-hover);
          color: #fca5a5;
        }
        /* Phase 8.1.2 — keyboard focus inside clipped pill boundary.
           overflow:hidden clips the default browser outline, so we use
           outline-offset:-2px to draw the indicator inside the element.
           :focus-visible only fires for keyboard navigation, never mouse. */
        .day-pill button:focus-visible {
          outline: 2px solid var(--focus-ring);
          outline-offset: -2px;
        }
        .day-pill-active button:focus-visible {
          outline-color: #fff;
        }
        /* Phase 8.4.1 — day park control on the sort-toggle row */
        .sort-toggle-row {
          justify-content: space-between;
        }
        .day-park-row-label {
          display: flex;
          align-items: center;
          gap: 0.35rem;
          font-size: 0.8rem;
          color: var(--text);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .day-park-row-select {
          border: 1px solid var(--border);
          border-radius: 6px;
          background: var(--surface);
          color: var(--text);
          font-size: 0.8rem;
          padding: 0.25rem 0.4rem;
          cursor: pointer;
          min-height: 32px;
        }
        .day-park-row-select:focus {
          outline: 2px solid var(--focus-ring);
          outline-offset: -1px;
        }
        .day-park-hint {
          font-size: 0.75rem;
          color: var(--text-muted);
          margin: 0.2rem 0 0.5rem;
        }
        .day-remove-confirm-row {
          margin-bottom: 1rem;
        }
        .day-clear-confirm-row {
          margin-bottom: 1rem;
        }
        .cross-day-checks {
          margin-top: 1.5rem;
          padding: 0.75rem 1rem;
          background-color: var(--warning-bg);
          border: 1px solid var(--warning-border);
          border-radius: 8px;
        }
        .cross-day-checks-title {
          font-size: 0.8rem;
          font-weight: 600;
          color: var(--warning-fg);
          margin-bottom: 0.5rem;
          letter-spacing: 0.01em;
        }
        .cross-day-checks-group-label {
          font-size: 0.75rem;
          font-weight: 600;
          color: var(--warning-fg-strong);
          margin: 0.9rem 0 0.2rem;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .cross-day-checks-group-label:first-of-type {
          margin-top: 0;
        }
        .cross-day-checks-subgroup-label {
          font-size: 0.8rem;
          font-weight: 600;
          color: var(--warning-fg-strong);
          margin: 0.6rem 0 0.1rem;
          opacity: 0.85;
        }
        .cross-day-checks-list {
          list-style: none;
          padding: 0;
          margin: 0 0 0.25rem;
        }
        .cross-day-checks-item {
          font-size: 0.8rem;
          color: var(--warning-fg);
          padding: 0.25rem 0;
          display: flex;
          gap: 0.35rem;
          align-items: baseline;
          flex-wrap: wrap;
          border-top: 1px solid var(--warning-border-soft);
        }
        .cross-day-checks-item:first-child {
          border-top: none;
        }
        .cross-day-checks-name {
          font-weight: 500;
          word-break: break-word;
        }
        .cross-day-checks-days {
          color: var(--warning-fg);
          word-break: break-word;
        }
        .cross-day-checks-park-section {
          display: flex;
          gap: 0;
          align-items: baseline;
          padding-left: 0.5rem;
          font-size: 0.78rem;
          flex-wrap: wrap;
          width: 100%;
        }
        .cross-day-checks-park-label {
          color: var(--warning-fg-strong);
          font-weight: 500;
          min-width: 0;
          margin-right: 0.3rem;
        }
        .cross-day-checks-park-label::after {
          content: " —";
          font-weight: 400;
        }
        .cross-day-checks-severity {
          font-weight: 400;
          color: var(--warning-fg);
          font-size: 0.75rem;
        }
        .cross-day-checks-time-flag {
          font-weight: 400;
          color: var(--status-danger);
          font-size: 0.75rem;
        }
        @media (max-width: 480px) {
          .cross-day-checks {
            padding: 0.6rem 0.75rem;
          }
          .cross-day-checks-park-section {
            padding-left: 0.35rem;
          }
        }
      `}</style>

      <div className="plans-container">
        <div className="plans-header">
          <div>
            <h1 className="plans-title">My Plans</h1>
            {activeProfileName && (
              <span style={{ fontSize: "12px", color: "var(--text-faint)", display: "block", marginTop: "2px" }}>
                Profile: {activeProfileName}
              </span>
            )}
          </div>
          <div className="plans-header-actions">
            <button
              className="btn-clear"
              disabled={!syncReady || (items.length === 0 && lightningClearAllStats.count === 0)}
              onClick={() => {
                setRemoveConfirmDayId(null);
                setClearDayTargetId(null);
                setClearConfirm(true);
              }}
              title="Clears all plans and Lightning from the planner and resets it to Day 1."
            >
              Clear all
            </button>
            <button
              className="btn-clear"
              disabled={displayedItems.length === 0}
              onClick={() => {
                setRemoveConfirmDayId(null);
                setClearConfirm(false);
                setClearDayTargetId(activeDayId);
              }}
              title="Clear plans from this day only. Lightning selections are preserved."
            >
              Clear Day Plans
            </button>
            {/* Phase 8.2.4 fix A — Import button opens the modal (not OS file picker directly) */}
            <button
              className="btn-import"
              title="Import plans into the current day (.json / .txt / .csv)."
              onClick={() => openImport()}
            >
              Import
            </button>
            <button
              className="btn-import"
              onClick={handleExportDay}
              disabled={displayedItems.length === 0}
              title="Exports this day, including plans and Lightning selections."
            >
              Day Export
            </button>
            <button
              className="btn-import"
              onClick={() => {
                setBackupRestoreError("");
                setRestoreConfirmPayload(null);
                setShowBackupRestore(true);
              }}
              title="Back up or restore your entire planner."
            >
              Backup
            </button>
            <button className="btn-add" onClick={openAdd}>
              + Add
            </button>
          </div>
        </div>

        <p className="plans-disclaimer">
          Planning information may change. Check the official Disney app or website for the latest attraction, dining, entertainment, refurbishment, and schedule information.
        </p>

        {/* Resort Toggle — scopes the wait overlay to the selected resort.
            Gated by ready to prevent a DLR→WDW flip when WDW is stored. */}
        {ready ? (
          <div className="plans-resort-row">
            {(Object.keys(RESORT_LABELS) as ResortId[]).map((resortId) => (
              <button
                key={resortId}
                className="plans-resort-tab"
                onClick={() => {
                  // Phase 8.4.2.1 — resort tab clicks are day-editing actions:
                  // convert the active day to a manual override using the resort's
                  // default park (DLR → disneyland, WDW → mk). This routes through
                  // the same handler as dropdown and park buttons.
                  handleSetDayPark(activeDayId, RESORT_PARKS[resortId][0]);
                }}
                style={{
                  backgroundColor: selectedResort === resortId ? "var(--control-selected-bg)" : "var(--surface-subtle)",
                  color: selectedResort === resortId ? "#fff" : "var(--text)",
                  borderColor: selectedResort === resortId ? "var(--control-selected-bg)" : "var(--border)",
                }}
              >
                {RESORT_LABELS[resortId]}
              </button>
            ))}
          </div>
        ) : (
          <div className="plans-resort-row">
            <div style={{ flex: 1, height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
            <div style={{ flex: 1, height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
          </div>
        )}

        {/* Park selector — shows all parks for the selected resort.
            Active park is highlighted (same style as resort selector).
            Gated by ready to prevent flicker before hydration. */}
        {ready ? (
          <div className="plans-park-row">
            {RESORT_PARKS[selectedResort].map((parkId) => (
              <button
                key={parkId}
                className="plans-park-tab"
                onClick={() => handleSetDayPark(activeDayId, parkId)}
                style={{
                  backgroundColor: activeDayPark === parkId ? "var(--control-selected-bg)" : "var(--surface-subtle)",
                  color: activeDayPark === parkId ? "#fff" : "var(--text)",
                  borderColor: activeDayPark === parkId ? "var(--control-selected-bg)" : "var(--border)",
                }}
              >
                {PARK_LABELS[parkId]}
              </button>
            ))}
          </div>
        ) : (
          <div className="plans-park-row">
            <div style={{ flex: 1, height: 32, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
            <div style={{ flex: 1, height: 32, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
          </div>
        )}

        {/* Phase 8.0 / 8.1 — Day Selector with labels, counts, edit, remove.
            Gated by initialized to prevent a Day 1 flash before localStorage
            hydration resolves (same pattern as resort/park tab ready gate). */}
        {initialized ? (
        <div className="day-selector-row">
          {days.map((dayId, dayIdx) => {
            const isActive = activeDayId === dayId;
            const count = itemCountByDay[dayId] ?? 0;
            const label = dayDisplayLabel(dayId, dayMeta, days);
            return (
              <div
                key={dayId}
                className={`day-pill${isActive ? " day-pill-active" : ""}`}
              >
                {/* Select-day button — the main clickable label area */}
                <button
                  className="btn-day-select"
                  aria-pressed={isActive}
                  onClick={() => {
                    // Phase 8.0.10 — resolve active-day key at click time.
                    const _activeDayKey = resolveAccountScopedKey(activeUserIdRef.current, getActiveProfileId(), "activeDayId");
                    activeDayKeyRef.current = _activeDayKey;
                    setActiveDayId(dayId);
                    saveActiveDayId(dayId, _activeDayKey);
                    setRemoveConfirmDayId(null);
                    setClearDayTargetId(null);
                  }}
                >
                  {label}
                  {count > 0 && (
                    <span className="day-count">({count})</span>
                  )}
                </button>
                <div className="day-pill-divider" aria-hidden="true" />
                {/* Phase 11.2 — reorder: explicit Move Up/Down, no drag-and-drop */}
                <button
                  className="btn-day-icon"
                  aria-label={`Move ${label} up`}
                  title="Move day up"
                  disabled={dayIdx === 0}
                  onClick={() => handleMoveDay(dayId, "up")}
                >
                  ↑
                </button>
                <button
                  className="btn-day-icon"
                  aria-label={`Move ${label} down`}
                  title="Move day down"
                  disabled={dayIdx === days.length - 1}
                  onClick={() => handleMoveDay(dayId, "down")}
                >
                  ↓
                </button>
                {/* Phase 11.2 cosmetic — wider divider marks the boundary
                    between the reorder group (↑↓) and the day-management
                    group (Edit/Duplicate/Remove) below. */}
                <div className="day-pill-group-divider" aria-hidden="true" />
                {/* Edit label/date */}
                <button
                  className="btn-day-icon"
                  aria-label={`Edit label for ${label}`}
                  title="Edit label / date"
                  onClick={() => openEditDay(dayId)}
                >
                  ✏
                </button>
                <div className="day-pill-divider" aria-hidden="true" />
                {/* Phase 11.1 — duplicate this day into a new independent day */}
                <button
                  className="btn-day-icon"
                  aria-label={`Duplicate ${label}`}
                  title="Duplicate this day"
                  onClick={() => {
                    setRemoveConfirmDayId(null);
                    setClearDayTargetId(null);
                    setClearConfirm(false);
                    handleDuplicateDay(dayId);
                  }}
                >
                  ⧉
                </button>
                {/* Remove day — only shown for non-Day-1 days when more than one day exists */}
                {days.length > 1 && dayId !== "day-1" && (
                  <>
                    <div className="day-pill-divider" aria-hidden="true" />
                    <button
                      className="btn-day-remove"
                      aria-label={`Remove ${label}`}
                      title="Remove this day"
                      onClick={() => {
                        const itemCount = itemCountByDay[dayId] ?? 0;
                        // Phase 11.0 review fix — Lightning entries are now part of
                        // what Remove Day deletes, so a day with Lightning but no
                        // planner items must still require confirmation.
                        const llCount = lightningClearAllStats.byDay[dayId] ?? 0;
                        if (itemCount > 0 || llCount > 0) {
                          // Reset sibling confirms before opening this one
                          setClearDayTargetId(null);
                          setClearConfirm(false);
                          setRemoveConfirmDayId(dayId);
                        } else {
                          // Empty day — remove immediately, but still clear
                          // sibling confirms so no stale UI remains behind.
                          setClearDayTargetId(null);
                          setClearConfirm(false);
                          handleRemoveDay(dayId);
                        }
                      }}
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
            );
          })}
          <button className="btn-day" onClick={handleAddDay}>
            + Add Day
          </button>
        </div>
        ) : (
          /* Skeleton shown before localStorage hydration to prevent Day 1 flash */
          <div className="day-selector-row" aria-hidden="true">
            <div style={{ height: 36, width: 56, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
          </div>
        )}

        {/* Phase 8.1 — Remove day confirmation (shown when day has items).
            Phase 11.0 review fix — also accounts for Lightning entries scoped
            to the target day, since Remove Day deletes those too. */}
        {removeConfirmDayId !== null && (
          <div className="day-remove-confirm-row">
            <div className="confirm-row">
              <span className="confirm-text">
                Remove {dayDisplayLabel(removeConfirmDayId, dayMeta, days)}?
                {(() => {
                  const planCount = itemCountByDay[removeConfirmDayId] ?? 0;
                  const llCount = lightningClearAllStats.byDay[removeConfirmDayId] ?? 0;
                  if (planCount === 0 && llCount === 0) return null;
                  const parts: string[] = [];
                  if (planCount > 0) parts.push(`${planCount} ${planCount === 1 ? "item" : "items"}`);
                  if (llCount > 0) parts.push(`${llCount} Lightning ${llCount === 1 ? "Selection" : "Selections"}`);
                  return <>{" "}({parts.join(" and ")} will be deleted)</>;
                })()}
              </span>
              <button
                className="btn-cancel-delete"
                onClick={() => setRemoveConfirmDayId(null)}
              >
                Cancel
              </button>
              <button
                className="btn-confirm-delete"
                onClick={() => handleRemoveDay(removeConfirmDayId)}
              >
                Yes, remove
              </button>
            </div>
          </div>
        )}

        {/* Phase 8.9.2 — Unified destructive confirmation: Clear All, Clear Day Plans */}
        {(clearConfirm || clearDayTargetId !== null) && (
          <div className="clear-confirm-row">
            <div className="confirm-row">
              <span className="confirm-text">
                {clearConfirm
                  ? (() => {
                      const _total = items.length + lightningClearAllStats.count;
                      const _planDays = new Set(Object.keys(itemCountByDay));
                      lightningClearAllStats.dayIds.forEach((d) => _planDays.add(d));
                      const _days = _planDays.size;
                      return `Clear all plans and Lightning (${_total} items across ${_days} ${_days === 1 ? "day" : "days"})?`;
                    })()
                  : `Clear all plans from ${dayDisplayLabel(clearDayTargetId!, dayMeta, days)}?`}
              </span>
              <button
                className="btn-cancel-delete"
                onClick={() => { setClearConfirm(false); setClearDayTargetId(null); }}
              >
                Cancel
              </button>
              <button
                className="btn-confirm-delete"
                onClick={clearConfirm ? handleClearAll : handleClearDay}
              >
                Yes, clear
              </button>
            </div>
          </div>
        )}

        <div className="sort-toggle-row">
          <label className="sort-toggle-label">
            <input
              type="checkbox"
              checked={autoSortEnabled}
              onChange={(e) => handleToggleSort(e.target.checked)}
            />
            Auto-sort by time
          </label>
          {/* Phase 8.4.1 — per-day park dropdown (active day only, resort-filtered) */}
          {ready && (
            <label className="day-park-row-label">
              Day park:
              <select
                className="day-park-row-select"
                value={dayParks[activeDayId] ?? ""}
                onChange={(e) => handleSetDayPark(activeDayId, e.target.value)}
                aria-label="Park for active day"
              >
                <option value="">Auto</option>
                {RESORT_PARKS[selectedResort].map((p) => (
                  <option key={p} value={p}>{PARK_LABELS[p]}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        {ready && (
          <p className="day-park-hint">Auto: uses your plans to pick a park. Selecting a park locks this day.</p>
        )}

        {/* Phase 12.6 — exact-date park hours: the active day's own valid date +
            its effective park (activeDayPark, i.e. manual/Auto resolution). No
            date or no resolved park renders nothing. */}
        {ready && (
          <PlannerParkHours
            dayId={activeDayId}
            date={dayMeta[activeDayId]?.date && isValidIsoCalendarDate(dayMeta[activeDayId].date!) ? dayMeta[activeDayId].date! : null}
            parkId={activeDayPark}
            onProviderDataPresented={setParkHoursPresented}
          />
        )}

        {/* Phase 14.6C — official date-specific entertainment schedule for the active day (read-only; never
            changes saved items or their order). Resolves through the Phase 14.6B resolver only. */}
        {ready && (
          <PlannerPublishedSchedule
            date={dayMeta[activeDayId]?.date && isValidIsoCalendarDate(dayMeta[activeDayId].date!) ? dayMeta[activeDayId].date! : null}
            parkId={activeDayPark}
            resort={activeDayPark ? (PARK_TO_RESORT[activeDayPark] as ResortId) : selectedResort}
            items={activeDayItems}
          />
        )}

        <p className="wait-scope-label">
          Wait overlay: {selectedResort}
          {ready
            ? activeDayPark
              ? ` / ${PARK_LABELS[activeDayPark] ?? activeDayPark}`
              : " / Auto — no park set yet"
            : ""}
        </p>


        {/* Phase 8.2 — Day import error display */}
        {dayImportError && (
          <div className="clear-confirm-row">
            <div className="confirm-row" style={{ borderColor: "var(--status-danger-border)", backgroundColor: "var(--danger-bg)" }}>
              <span className="confirm-text" style={{ color: "var(--status-danger)" }}>{dayImportError}</span>
              <button
                className="btn-cancel-delete"
                onClick={() => setDayImportError("")}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Phase 8.2 — Day import confirmation (non-empty day).
            Uses targetDayId captured at file-selection time — not activeDayId (fix D). */}
        {pendingDayImportItems !== null && (
          <div className="clear-confirm-row">
            <div className="confirm-row">
              <span className="confirm-text">
                Replace {pendingDayImportItems.existingCount} {pendingDayImportItems.existingCount === 1 ? "item" : "items"} in {dayDisplayLabel(pendingDayImportItems.targetDayId, dayMeta, days)} with {pendingDayImportItems.items.length} imported {pendingDayImportItems.items.length === 1 ? "item" : "items"}?
              </span>
              <button
                className="btn-cancel-delete"
                onClick={() => setPendingDayImportItems(null)}
              >
                Cancel
              </button>
              <button
                className="btn-confirm-delete"
                onClick={() =>
                  applyDayImport(
                    pendingDayImportItems.items,
                    false,
                    pendingDayImportItems.targetDayId,
                    pendingDayImportItems.autoParkFallback
                  )
                }
              >
                Yes, replace
              </button>
            </div>
          </div>
        )}

        {!initialized ? null : displayedItems.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">🗓</div>
            <p className="empty-text">No activities planned yet.</p>
            <p className="empty-hint">Tap &ldquo;+ Add&rdquo; to build your day.</p>
          </div>
        ) : (
          <ul className="timeline">
            {displayedItems.map((item, index) => (
              <li key={item.id} className="timeline-item">
                <div className="step-circle">{index + 1}</div>
                <div className="item-card">
                  <div className="item-top">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="item-name-row">
                        {item.type === "dining" ? <span aria-label="Dining" style={{ marginRight: "0.25rem" }}>🍽️</span> : item.type === "entertainment" ? <span aria-label="Entertainment" style={{ marginRight: "0.25rem" }}>🎆</span> : item.type === "experience" ? <span aria-label="Experience" style={{ marginRight: "0.25rem" }}>🎟️</span> : null}
                        <span className="item-name">{item.name}</span>
                        {(() => {
                          const w = lookupWait(item.name, waitMap, selectedResort === "DLR" ? ALIASES_DLR : ALIASES_WDW);
                          if (!w) return null;
                          const badge = getWaitBadgeProps({ status: w.status, waitMins: w.waitMins, refurbishment: w.refurbishment });
                          if (!badge) return null;
                          return (
                            <span
                              className="wait-badge"
                              style={badge.style}
                            >
                              {badge.label}
                            </span>
                          );
                        })()}
                      </div>
                      {(() => {
                        // Provenance caption for a fallback-only DOWN/CLOSED badge
                        // (waitSource, never inferred); live rows show nothing.
                        const w = lookupWait(item.name, waitMap, selectedResort === "DLR" ? ALIASES_DLR : ALIASES_WDW);
                        const label = w ? getFallbackStatusLabel({ status: w.status, waitSource: w.waitSource, refurbishment: w.refurbishment }) : null;
                        return label ? (
                          <div style={{ fontSize: "11px", lineHeight: 1.3, color: "var(--text-faint)", marginTop: "2px" }}>{label}</div>
                        ) : null;
                      })()}
                      {(() => {
                        // Single shared-metadata read per card: canonical
                        // name/location/lifecycle from getPlannerItemMetadata(),
                        // plus (attractions only) the refurbishment window from
                        // getClosureWindowForAttraction(). Same dayResort
                        // precedence as before (override > inferred from day
                        // items > combined cross-resort match when the day has
                        // no established context yet), and the same cleaned-name
                        // lookup used for type inference so a stored name like
                        // "fantasmic 10pm" still resolves.
                        const dayResort = resolveDayContextResort(item.dayId);
                        const lookupName = stripTrailingTimeForInference(item.name);
                        const { canonicalName, locationLine, lifecycle, parkId } =
                          resolvePlannerCardMetadata(lookupName, item.type, dayResort);
                        const refurbishment =
                          item.type === "attraction"
                            ? resolveRefurbishmentLine(canonicalName, parkId, dayMeta[item.dayId]?.date)
                            : undefined;
                        const availabilityType =
                          item.type === "entertainment"
                            ? getEntertainmentAvailabilityType(lookupName, dayResort ?? "DLR")
                            : undefined;
                        const availabilityLabel =
                          availabilityType === "seasonal"
                            ? "Seasonal Event"
                            : availabilityType === "limited"
                              ? "Limited-Time Entertainment"
                              : null;
                        return (
                          <>
                            {DISPLAY_CANONICAL_RIDE_NAME && canonicalName && canonicalName !== item.name && (
                              <div className="item-canonical">{canonicalName}</div>
                            )}
                            {locationLine && <div className="item-park">{locationLine}</div>}
                            {lifecycle === "legacy" && (
                              <div className="item-legacy">{LEGACY_ATTRACTION_WARNING}</div>
                            )}
                            {refurbishment && (
                              <div
                                className={
                                  refurbishment.variant === "warning"
                                    ? "item-refurb-warning"
                                    : "item-refurb-info"
                                }
                              >
                                {refurbishment.text}
                              </div>
                            )}
                            {availabilityLabel && (
                              <div className="item-availability">{availabilityLabel}</div>
                            )}
                          </>
                        );
                      })()}
                      {item.timeLabel && (
                        <div className="item-time">
                          {formatTimeLabel(item.timeLabel)}
                        </div>
                      )}
                    </div>
                    <div className="item-actions">
                      <button
                        className="icon-btn"
                        aria-label="Edit"
                        onClick={() => {
                          setDeleteConfirmId(null);
                          openEdit(item);
                        }}
                      >
                        ✏️
                      </button>
                      <button
                        className="icon-btn danger"
                        aria-label="Delete"
                        onClick={() =>
                          setDeleteConfirmId(
                            deleteConfirmId === item.id ? null : item.id
                          )
                        }
                      >
                        🗑
                      </button>
                    </div>
                  </div>

                  {invalidIds.has(item.id) ? (
                    <p style={{ fontSize: "0.8rem", color: "var(--status-danger)", margin: "0.25rem 0 0" }}>
                      ⚠️ End time is before start time
                    </p>
                  ) : (overlapCountById[item.id] ?? 0) > 0 ? (
                    <p style={{ fontSize: "0.8rem", color: "var(--status-warning)", margin: "0.25rem 0 0" }}>
                      ⚠️ Overlaps with {overlapCountById[item.id] === 1 ? "1 other item" : `${overlapCountById[item.id]} other items`}
                    </p>
                  ) : null}

                  {deleteConfirmId === item.id && (
                    <div className="confirm-row">
                      <span className="confirm-text">Remove this activity?</span>
                      <button
                        className="btn-cancel-delete"
                        onClick={() => setDeleteConfirmId(null)}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn-confirm-delete"
                        onClick={() => handleDelete(item.id)}
                      >
                        Yes, delete
                      </button>
                    </div>
                  )}

                  <div className="reorder-group">
                    <button
                      className="icon-btn"
                      aria-label="Move up"
                      disabled={index === 0}
                      onClick={() => moveUp(index, item.id)}
                    >
                      ↑
                    </button>
                    <button
                      className="icon-btn"
                      aria-label="Move down"
                      disabled={index === displayedItems.length - 1}
                      onClick={() => moveDown(item.id)}
                    >
                      ↓
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}

        {/* Phase 8.7.1 — Cross-Day Checks: active-day filtered, shown only when relevant entries exist */}
        {initialized && (() => {
          // Render-only filtering: only show groups that include the active day.
          // Detection logic (crossDayChecks) is unchanged.
          const activePlanDups = crossDayChecks.planDuplicates.filter((dup) =>
            dup.parkSections.some((sec) => sec.dayIds.includes(activeDayId))
          );
          const activeLightningDups = crossDayChecks.lightningDuplicates.filter((dup) =>
            dup.parkSections.some((sec) => sec.dayIds.includes(activeDayId))
          );
          const activeConflicts = crossDayChecks.lightningPlanConflicts.filter(
            (c) => c.planDayId === activeDayId
          );
          if (activePlanDups.length === 0 && activeLightningDups.length === 0 && activeConflicts.length === 0) return null;
          // Phase 9.3.3 — sub-group "Planned on multiple days" by planner item
          // type so attractions/dining/entertainment duplicates are visually
          // separated (mirrors Lightning's existing separate section). Render
          // each sub-group only when it has entries.
          const planDupsByType: Array<{ label: string; dups: CrossDayDuplicate[] }> = [
            { label: "Attractions", dups: activePlanDups.filter((d) => d.itemType === "attraction") },
            { label: "Dining", dups: activePlanDups.filter((d) => d.itemType === "dining") },
            { label: "Entertainment", dups: activePlanDups.filter((d) => d.itemType === "entertainment") },
            { label: "Experience", dups: activePlanDups.filter((d) => d.itemType === "experience") },
          ].filter((g) => g.dups.length > 0);
          return (
            <div className="cross-day-checks">
              <div className="cross-day-checks-title">Cross-Day Checks</div>
              {activePlanDups.length > 0 && (
                <>
                  <div className="cross-day-checks-group-label">Planned on multiple days</div>
                  {planDupsByType.map((group) => (
                    <div key={group.label}>
                      <div className="cross-day-checks-subgroup-label">{group.label}</div>
                      <ul className="cross-day-checks-list">
                        {group.dups.map((dup) => (
                          <li key={dup.identityKey} className="cross-day-checks-item" style={{ flexDirection: "column", alignItems: "flex-start", gap: "0.1rem" }}>
                            <span className="cross-day-checks-name">
                              {dup.displayName}
                              {dup.hasTimeConflict && <span className="cross-day-checks-time-flag"> · Same time</span>}
                            </span>
                            {dup.parkSections.map((sec) => (
                              <span key={sec.parkLabel} className="cross-day-checks-park-section">
                                <span className="cross-day-checks-park-label">{sec.parkLabel}</span>
                                <span className="cross-day-checks-days">
                                  {sec.dayIds.map((d, i) => (
                                    <span key={d}>
                                      {i > 0 && ", "}
                                      {d === activeDayId
                                        ? <strong>Current: {dayDisplayLabel(d, dayMeta, days)}</strong>
                                        : dayDisplayLabel(d, dayMeta, days)}
                                    </span>
                                  ))}
                                </span>
                              </span>
                            ))}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </>
              )}
              {activeLightningDups.length > 0 && (
                <>
                  <div className="cross-day-checks-group-label">Lightning Lane on multiple days</div>
                  <ul className="cross-day-checks-list">
                    {activeLightningDups.map((dup) => (
                      <li key={dup.identityKey} className="cross-day-checks-item" style={{ flexDirection: "column", alignItems: "flex-start", gap: "0.1rem" }}>
                        <span className="cross-day-checks-name">{dup.displayName}</span>
                        {dup.parkSections.map((sec) => (
                          <span key={sec.parkLabel} className="cross-day-checks-park-section">
                            <span className="cross-day-checks-park-label">{sec.parkLabel}</span>
                            <span className="cross-day-checks-days">
                              {sec.dayIds.map((d, i) => (
                                <span key={d}>
                                  {i > 0 && ", "}
                                  {d === activeDayId
                                    ? <strong>Current: {dayDisplayLabel(d, dayMeta, days)}</strong>
                                    : dayDisplayLabel(d, dayMeta, days)}
                                </span>
                              ))}
                            </span>
                          </span>
                        ))}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {activeConflicts.length > 0 && (
                <>
                  <div className="cross-day-checks-group-label">Lightning Lane conflicts</div>
                  <ul className="cross-day-checks-list">
                    {activeConflicts.map((c) => (
                      <li key={c.id} className="cross-day-checks-item">
                        <span className="cross-day-checks-name">{c.attractionName}</span>
                        <span className="cross-day-checks-days">
                          Plan {formatTimeLabel(c.planTime)} · Lightning {formatTimeLabel(c.lightningTime)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          );
        })()}
      </div>

      {/* Attribution — ThemeParks.wiki, once at the page bottom when park hours are presented (Waits & Shows footer pattern) */}
      {parkHoursPresented && (
        <div style={{ marginTop: "16px", padding: "0 16px", textAlign: "center", fontSize: "12px", lineHeight: 1.5, color: "var(--text-faint)" }}>
          Park hours powered by{" "}
          <ThemeParksAttribution linkOnly style={{ fontSize: "inherit", color: "var(--text-muted)", opacity: 1, textDecoration: "underline" }} />
        </div>
      )}

      {/* Phase 8.2 — Backup / Restore modal */}
      {showBackupRestore && (
        <div
          className="backdrop"
          onClick={() => {
            setShowBackupRestore(false);
            setRestoreConfirmPayload(null);
            setBackupRestoreError("");
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">Backup / Restore</h2>
            <div className="modal-body">

              {/* Export section */}
              <div className="form-field">
                <p className="form-label">Export</p>
                <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                  <button
                    className="btn-import"
                    style={{ width: "100%", textAlign: "center" }}
                    onClick={handleExportBackup}
                    title="Includes plans, Lightning selections, days, labels, and park overrides."
                  >
                    Full Backup
                  </button>
                  <button
                    className="btn-import"
                    style={{ width: "100%", textAlign: "center" }}
                    onClick={handleExportPlansBackup}
                    title="Includes plans, days, labels, and park overrides. Excludes Lightning selections."
                  >
                    Plans Backup
                  </button>
                  <button
                    className="btn-import"
                    style={{ width: "100%", textAlign: "center" }}
                    onClick={() => { handleExportDay(); }}
                    disabled={items.filter((it) => it.dayId === activeDayId).length === 0}
                    title="Exports this day, including plans and Lightning selections."
                  >
                    Day Export
                  </button>
                </div>
              </div>

              {/* Divider */}
              <div style={{ borderTop: "1px solid var(--border-soft)", margin: "1rem 0" }} />

              {/* Restore section */}
              <div className="form-field">
                <p className="form-label">Restore from backup</p>
                <p className="form-hint" style={{ marginBottom: "0.75rem" }}>
                  Replaces <strong>all</strong> days, items, and labels with the backup contents. This cannot be undone.
                </p>

                {restoreConfirmPayload ? (
                  <div>
                    <div style={{ marginBottom: "0.75rem", fontSize: "0.8125rem", color: "var(--text-muted)", lineHeight: 1.5 }}>
                      <div>
                        <strong>Created:</strong>{" "}
                        {(() => {
                          try {
                            return new Date(restoreConfirmPayload.exportedAt).toLocaleDateString("en-US", { month: "long", year: "numeric" });
                          } catch {
                            return restoreConfirmPayload.exportedAt;
                          }
                        })()}
                      </div>
                      <div><strong>Contains:</strong></div>
                      <ul style={{ margin: "0.25rem 0 0 1rem", padding: 0 }}>
                        <li>{restoreConfirmPayload.data.days.length} {restoreConfirmPayload.data.days.length === 1 ? "Day" : "Days"}</li>
                        <li>{restoreConfirmPayload.data.plans.length} {restoreConfirmPayload.data.plans.length === 1 ? "Plan" : "Plans"}</li>
                        {(restoreConfirmPayload.data.lightning?.length ?? 0) > 0 && (
                          <li>{restoreConfirmPayload.data.lightning!.length} Lightning {restoreConfirmPayload.data.lightning!.length === 1 ? "Selection" : "Selections"}</li>
                        )}
                      </ul>
                    </div>
                    <div className="confirm-row">
                      <span className="confirm-text">Replace entire planner with this backup?</span>
                      <button
                        className="btn-cancel-delete"
                        onClick={() => setRestoreConfirmPayload(null)}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn-confirm-delete"
                        onClick={handleRestoreConfirm}
                      >
                        Yes, restore
                      </button>
                    </div>
                  </div>
                ) : (
                  <label className="btn-file-label" style={{ width: "100%", justifyContent: "center", boxSizing: "border-box" }}>
                    📂 Choose backup file
                    <input
                      type="file"
                      accept=".json,application/json"
                      className="file-input-hidden"
                      onChange={handleRestoreFile}
                    />
                  </label>
                )}

                {backupRestoreError && (
                  <p className="form-error" style={{ marginTop: "0.5rem" }}>{backupRestoreError}</p>
                )}
              </div>
            </div>
            <div className="modal-actions">
              <button
                className="btn-cancel"
                onClick={() => {
                  setShowBackupRestore(false);
                  setRestoreConfirmPayload(null);
                  setBackupRestoreError("");
                }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {mode !== "view" && (
        <div className="backdrop" onClick={closeModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">
              {mode === "add"
                ? "Add activity"
                : mode === "edit"
                ? "Edit activity"
                : mode === "edit-day"
                ? `Edit day — ${editingDayId ? dayLabelFromId(editingDayId, days) : ""}`
                : "Import activities"}
            </h2>

            <div className="modal-body">
              {mode === "edit-day" ? (
                <>
                  <div className="form-field">
                    <label className="form-label" htmlFor="day-label">
                      Label{" "}
                      <span style={{ color: "var(--text-faint)", fontWeight: 400 }}>(optional)</span>
                    </label>
                    <input
                      id="day-label"
                      className="form-input"
                      type="text"
                      placeholder="e.g. Magic Kingdom Day"
                      value={editDayLabel}
                      onChange={(e) => setEditDayLabel(e.target.value)}
                      autoFocus
                    />
                    <p className="form-hint">
                      Leave blank to show the default day number.
                    </p>
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="day-date">
                      Date{" "}
                      <span style={{ color: "var(--text-faint)", fontWeight: 400 }}>(optional)</span>
                    </label>
                    <input
                      id="day-date"
                      className={`form-input${editDayDateError ? " error" : ""}`}
                      type="text"
                      placeholder="YYYY-MM-DD (e.g. 2025-05-12)"
                      value={editDayDate}
                      onChange={(e) => {
                        setEditDayDate(e.target.value);
                        if (editDayDateError) setEditDayDateError("");
                      }}
                    />
                    {editDayDateError ? (
                      <p className="form-error">{editDayDateError}</p>
                    ) : (
                      <p className="form-hint">
                        Informational only — shown alongside the label in the day selector.
                      </p>
                    )}
                  </div>
                  <div className="form-field" style={{ borderTop: "1px solid var(--surface-muted)", paddingTop: "1rem" }}>
                    <p style={{ fontSize: "0.875rem", color: "var(--text-muted)", marginBottom: "0.5rem" }}>
                      Clear this day
                    </p>
                    {editingDayId && (itemCountByDay[editingDayId] ?? 0) > 0 ? (
                      <button
                        className="btn-clear"
                        style={{ fontSize: "0.875rem", padding: "0.5rem 1rem", minHeight: 40 }}
                        onClick={() => {
                          // Fix 3: target the edited day, not activeDayId
                          // Fix 4: close modal and reset sibling confirms first
                          const target = editingDayId;
                          closeModal();
                          setRemoveConfirmDayId(null);
                          setClearConfirm(false);
                          if (target) setClearDayTargetId(target);
                        }}
                      >
                        Remove {itemCountByDay[editingDayId]} {itemCountByDay[editingDayId] === 1 ? "item" : "items"} from this day
                      </button>
                    ) : (
                      <p style={{ fontSize: "0.8rem", color: "var(--text-faint)" }}>
                        No items on this day.
                      </p>
                    )}
                  </div>
                </>
              ) : mode === "import" ? (
                <div className="form-field">
                  <label className="form-label" htmlFor="import-text">
                    Paste your schedule
                  </label>
                  <textarea
                    id="import-text"
                    className="form-textarea"
                    placeholder={
                      "One activity per line. Examples:\n" +
                      "Space Mountain 10am\n" +
                      "10:30 Haunted Mansion\n" +
                      "Fantasmic! 7:00pm-8:00pm\n" +
                      "10am-11am Morning Block"
                    }
                    value={importText}
                    onChange={(e) => {
                      setImportText(e.target.value);
                      if (importError) setImportError("");
                    }}
                    autoFocus
                  />
                  {importError && (
                    <p className="form-error">{importError}</p>
                  )}
                  <p className="form-hint" style={{ marginBottom: "0.75rem" }}>
                    Supports leading or trailing times in 24h (10:00) or AM/PM (10am, 10:00pm).
                    Ranges like 10am&ndash;11am or 10:00&ndash;11:00 are also supported.
                    En/em dashes are handled automatically.
                    Punctuation-only and time-only lines are skipped.
                  </p>
                  <p className="form-hint" style={{ marginTop: "1rem", marginBottom: "0.5rem" }}>
                    — or upload a file —
                  </p>
                  {/* Hidden file inputs — each scoped to its own format, triggered by buttons below */}
                  <input
                    ref={modalTxtInputRef}
                    type="file"
                    accept=".txt,text/plain"
                    className="file-input-hidden"
                    onChange={(e) => { handleDayImportFile(e); setMode("view"); }}
                  />
                  <input
                    ref={modalCsvInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    className="file-input-hidden"
                    onChange={(e) => { handleDayImportFile(e); setMode("view"); }}
                  />
                  <input
                    ref={modalJsonInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="file-input-hidden"
                    onChange={(e) => { handleDayImportFile(e); setMode("view"); }}
                  />
                  <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn-file-label"
                      onClick={() => modalTxtInputRef.current?.click()}
                    >
                      📂 Text (.txt)
                    </button>
                    <button
                      type="button"
                      className="btn-file-label"
                      onClick={() => modalCsvInputRef.current?.click()}
                    >
                      📊 Spreadsheet (.csv)
                    </button>
                    <button
                      type="button"
                      className="btn-file-label"
                      onClick={() => modalJsonInputRef.current?.click()}
                    >
                      📋 Day plan (.json)
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="form-field">
                    <label className="form-label" htmlFor="plan-name">
                      Activity name{" "}
                      <span style={{ color: "var(--status-danger)" }}>*</span>
                    </label>
                    <AttractionSuggestInput
                      id="plan-name"
                      value={formName}
                      onChange={(v) => {
                        setFormName(v);
                        if (formError) setFormError("");
                      }}
                      suggestions={suggestions}
                      placeholder="e.g. Space Mountain"
                      inputClassName={`form-input${formError ? " error" : ""}`}
                      autoFocus
                    />
                    {formError && <p className="form-error">{formError}</p>}
                  </div>

                  {(() => {
                    // Phase 9.6 — show the manual type selector only for
                    // names that don't match a known attraction/dining/
                    // entertainment/(EXP.1) experience item. Known items
                    // keep automatic inference and never show the selector.
                    const trimmedName = stripEnDashSuffix(formName.trim());
                    if (!trimmedName) return null;
                    const formDayId = mode === "edit" && editTarget ? editTarget.dayId : activeDayId;
                    const formExcludeId = mode === "edit" && editTarget ? editTarget.id : undefined;
                    if (isManualEntryKnown(trimmedName, formDayId, formExcludeId)) return null;
                    return (
                      <div className="form-field">
                        <label className="form-label" htmlFor="plan-custom-type">
                          Activity type{" "}
                          <span style={{ color: "var(--text-faint)", fontWeight: 400 }}>
                            (optional)
                          </span>
                        </label>
                        <select
                          id="plan-custom-type"
                          className="form-input"
                          value={formCustomType}
                          onChange={(e) => setFormCustomType(e.target.value as PlannerItemType)}
                        >
                          <option value="attraction">Attraction</option>
                          <option value="dining">Dining</option>
                          <option value="entertainment">Entertainment</option>
                          <option value="experience">Experience</option>
                        </select>
                        <p className="form-hint">
                          We didn&rsquo;t recognize this activity. Choose a type for icons and conflict checks.
                        </p>
                      </div>
                    );
                  })()}

                  <div className="form-field">
                    <label className="form-label" htmlFor="plan-time">
                      Time window{" "}
                      <span style={{ color: "var(--text-faint)", fontWeight: 400 }}>
                        (optional)
                      </span>
                    </label>
                    <input
                      id="plan-time"
                      className={`form-input${formTimeError ? " error" : ""}`}
                      type="text"
                      placeholder="e.g. 3pm, 15:00 or 15:00-16:00"
                      value={formTime}
                      onChange={(e) => {
                        setFormTime(e.target.value);
                        if (formTimeError) setFormTimeError("");
                      }}
                    />
                    {formTimeError ? (
                      <p className="form-error">{formTimeError}</p>
                    ) : (
                      <p className="form-hint">
                        Single time (3pm, 15:00, 1500) or range (3pm-4pm, 15:00-16:00).
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="modal-actions">
              <button className="btn-cancel" onClick={closeModal}>
                Cancel
              </button>
              <button
                className="btn-save"
                onClick={
                  mode === "import"
                    ? handleImport
                    : mode === "edit-day"
                    ? handleSaveDayMeta
                    : handleSave
                }
              >
                {mode === "import" ? "Parse & Add" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ============================================================
