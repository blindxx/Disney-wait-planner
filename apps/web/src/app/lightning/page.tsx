"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import {
  parseAmPmToken,
  parse24hToken,
  parseMilToken,
  formatSingleTime,
  formatTimeLabel,
} from "@/lib/timeUtils";
import { detectTimeConflicts } from "@/lib/timeConflicts";
import {
  computeCrossDayChecks,
  pickWinningDays,
  pickWinningDayMeta,
  pickWinningDayParks,
  pickWinningItems,
  pruneOrphanedDayRecord,
  reconcilePlannerSnapshot,
  PARK_LABELS,
  PARK_TO_RESORT,
  isValidParkId,
} from "@/lib/crossDayChecks";
import { inferPlansContext } from "@/lib/plansContextInference";
import {
  mockAttractionWaits,
  type AttractionWait,
  type ParkId,
  type ResortId,
} from "@disney-wait-planner/shared";
import { applyMaintainedClosureDisplay, getWaitDatasetForResort, LIVE_ENABLED } from "@/lib/liveWaitApi";
import { expandVariantWaitRows, getVariantSuggestionNames } from "@/lib/attractionVariants";
import { getPlannerItemMetadata, resolveMismatchAttractionPark } from "@/lib/plannerItemMetadata";
import {
  resolveRefurbishmentLine,
  LEGACY_ATTRACTION_WARNING,
  type RefurbishmentLine,
} from "@/lib/plannerWarnings";
import { getSettingsDefaults } from "@/lib/settingsDefaults";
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
  commitOrdinaryLocalEdit,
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
import {
  normalizeKey,
  ALIASES_DLR,
  ALIASES_WDW,
  lookupWait,
  type WaitEntry,
} from "@/lib/plansMatching";
import { getWaitBadgeProps, getFallbackStatusLabel } from "@/lib/waitBadge";
import { AttractionSuggestInput } from "@/components/AttractionSuggestInput";

// ===== RESORT CONSTANTS =====

/** Shared with My Plans — both pages read/write the same key for consistency. */
const STORAGE_RESORT_KEY = "dwp.selectedResort";

const RESORT_LABELS: Record<ResortId, string> = {
  DLR: "Disneyland Resort",
  WDW: "Walt Disney World",
};

// SH.3.3 Codex follow-up — PARK_LABELS/PARK_TO_RESORT (friendly park names /
// resort membership, used to label reservation cards and validate dayParks
// overrides) are the single maintained source of truth in parkMetadata.ts,
// imported above via crossDayChecks.ts's re-export. This page previously
// held its own independently-maintained copy of both literals — a THIRD
// duplicate of the same authoritative set syncPayload.ts also duplicated —
// which this follow-up eliminates.

// ===== TYPES =====

// Phase 8.8 — Day metadata (read-only mirror of My Plans structure)
type DayMeta = {
  label?: string;
  date?: string;
};

type LightningItem = {
  id: string;
  name: string;
  startTime: string; // internal "H:MM" 24h format
  endTime: string;   // internal "H:MM" 24h format, or "" if no end time
  dayId: string;     // Phase 8.3 — canonical "day-1", "day-2", etc.
};

type StoredSchema = {
  version: 1;
  items: LightningItem[];
};

// ===== DAY NORMALIZATION (Phase 8.3) =====

// Canonical format: 1-based, no leading zeros — "day-1", "day-2", "day-10".
const VALID_DAY_ID_RE = /^day-([1-9]\d*)$/;

/**
 * Normalize any raw value to a canonical day ID.
 * Non-string, empty, whitespace-only, or malformed → "day-1".
 */
function normalizeDayId(raw: unknown): string {
  if (typeof raw !== "string") return "day-1";
  const trimmed = raw.trim();
  return VALID_DAY_ID_RE.test(trimmed) ? trimmed : "day-1";
}

/**
 * Normalize dayId on every Lightning item (idempotent).
 * Handles missing, empty, or non-string dayId values.
 * Returns the same array reference when no normalization is needed.
 */
function migrateLightningDayIds(items: LightningItem[]): LightningItem[] {
  const needsMigration = items.some(
    (it) => normalizeDayId(it.dayId as unknown) !== it.dayId
  );
  if (!needsMigration) return items;
  return items.map((it) => ({
    ...it,
    dayId: normalizeDayId(it.dayId as unknown),
  }));
}

// ===== DAY LIST LOADER (Phase 8.3.2) =====

/**
 * SH.2.1 P3 — parses the SAME sanitize/dedupe/day-1-baseline rules the
 * days domain always applies, from an already-read raw string. Mirrors
 * plans/page.tsx's own parseDaysRaw() exactly.
 */
function parseDaysRaw(raw: string | null): string[] {
  try {
    if (!raw) return ["day-1"];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return ["day-1"];
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const d of parsed as unknown[]) {
      const id = normalizeDayId(d);
      if (!seen.has(id)) { seen.add(id); valid.push(id); }
    }
    // Phase 11.2 — appended, not unshifted, so this defensive fallback never
    // overrides a genuinely persisted (positional) order.
    if (!seen.has("day-1")) valid.push("day-1");
    return valid;
  } catch {
    return ["day-1"];
  }
}

/**
 * Load the planner day list from profile storage (read-only on this page —
 * Plans page owns writes). Always guarantees "day-1" as the baseline. Used
 * by safeActiveDayId to validate the active day against the known planner
 * model, at mount and via the cross-tab 'storage' listener's own knownDays
 * update.
 *
 * SH.2.1 P3 — THE authority-bearing read for the days domain: canonical +
 * any still-unresolved local-edit fact (see readLatestDurableValue()'s own
 * doc in syncHelper.ts). Mirrors plans/page.tsx's own
 * loadEffectiveDurableDays() exactly, see its doc there for the full
 * rationale. This is now the ONLY reader of the days domain anywhere on
 * this page; the canonical-only loadKnownDays() this replaced was removed
 * once its last remaining caller (the storage listener) was routed through
 * this function instead.
 */
function loadEffectiveDurableDays(key: string): string[] {
  return parseDaysRaw(readLatestDurableValue(key));
}

// ===== DAY CONTEXT HELPERS (Phase 8.8) =====

/**
 * Default "Day N" label for a day with no custom label set.
 * Phase 11.2 — positional (mirrors plans/page.tsx): N is this day's 1-based
 * position within `knownDays` (the planner's persisted order), not derived
 * from the dayId's own numeric suffix. Falls back to the raw id if it isn't
 * present in knownDays (should not normally happen).
 */
function dayLabelFromId(dayId: string, knownDays: string[]): string {
  const idx = knownDays.indexOf(dayId);
  return idx === -1 ? dayId : `Day ${idx + 1}`;
}

/** Human-readable day label using optional dayMeta (no date formatting — label only). */
function dayContextLabel(dayId: string, meta: Record<string, DayMeta>, knownDays: string[]): string {
  const label = meta[dayId]?.label?.trim();
  return label || dayLabelFromId(dayId, knownDays);
}

/**
 * SH.3.3 — parsing/sanitization extracted from loadDayParks() below (mirrors
 * this file's own parseDayMetaRaw() extraction above exactly) so it can be
 * applied to either a plain canonical read (loadDayParks' own contract,
 * unchanged) OR the effective DURABLE raw value (readLatestDurableValue()) —
 * see loadEffectiveDurableDayParks() below, needed once dayParks becomes a
 * synced domain Lightning's own pull must carry through.
 */
function parseDayParksRaw(raw: string | null): Record<string, string> {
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

/** Load per-day park overrides from profile-scoped localStorage (read-only on Lightning page). */
function loadDayParks(key: string): Record<string, string> {
  try {
    return parseDayParksRaw(localStorage.getItem(key));
  } catch {
    return {};
  }
}

/**
 * SH.3.3 — the dayParks domain's own authority-bearing read for THIS page's
 * own independent pull cycle, mirroring loadEffectiveDurableDayMeta() (above)
 * exactly: reuses parseDayParksRaw() against the effective DURABLE raw value
 * (canonical + any surviving local-edit fact published by Plans' own
 * commitLocalDomainRawSync-backed saveDayParks()) rather than a plain
 * canonical read, so Lightning's own sync/conflict decisions for this shared
 * domain see the same durable local authority Plans itself does.
 */
function loadEffectiveDurableDayParks(key: string): Record<string, string> {
  return parseDayParksRaw(readLatestDurableValue(key));
}

/**
 * Strict calendar-date validator for YYYY-MM-DD strings — mirrors
 * plans/page.tsx's own isValidIsoCalendarDate() exactly (Phase 8.8 read-only
 * mirror; My Plans owns writes and does the same validation on save, but a
 * reader must not trust the raw stored string as-is).
 */
function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split("-");
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const d = parseInt(parts[2], 10);
  if (y < 2000 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(y, m - 1, d);
  return (
    date.getFullYear() === y &&
    date.getMonth() === m - 1 &&
    date.getDate() === d
  );
}

/**
 * SH.3.2 — parsing/sanitization extracted from loadDayMeta() below (mirrors
 * plans/page.tsx's own parseDayMetaRaw() extraction exactly) so it can be
 * applied to either a plain canonical read (loadDayMeta's own contract,
 * unchanged) OR the effective DURABLE raw value (readLatestDurableValue()) —
 * see loadEffectiveDurableDayMeta() below, needed once dayMeta becomes a
 * synced domain Lightning's own pull must carry through.
 */
function parseDayMetaRaw(raw: string | null): Record<string, DayMeta> {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, DayMeta> = {};
    for (const [dayId, rawMeta] of Object.entries(parsed as Record<string, unknown>)) {
      if (!VALID_DAY_ID_RE.test(dayId)) continue;
      if (typeof rawMeta !== "object" || rawMeta === null) continue;
      const entry = rawMeta as Record<string, unknown>;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const rawDate = typeof entry.date === "string" ? entry.date.trim() : "";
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

/**
 * Load day metadata from profile-scoped localStorage (read-only on Lightning
 * page). Reads both `label` and `date` — mirrors plans/page.tsx's own
 * loadDayMeta() exactly, since this page's refurbishment-warning resolution
 * needs the same day date My Plans uses (previously this only read `label`,
 * silently dropping `date` and starving resolveRefurbishmentLine() of the
 * day's actual plan date).
 */
function loadDayMeta(key: string): Record<string, DayMeta> {
  try {
    return parseDayMetaRaw(localStorage.getItem(key));
  } catch {
    return {};
  }
}

/**
 * SH.3.2 — the dayMeta domain's own authority-bearing read for THIS page's
 * own independent pull cycle, mirroring loadEffectiveDurableDays() (above)
 * exactly: reuses parseDayMetaRaw() against the effective DURABLE raw value
 * (canonical + any surviving local-edit fact published by Plans' own
 * commitLocalDomainRawSync-backed saveDayMeta()) rather than a plain
 * canonical read, so Lightning's own sync/conflict decisions for this
 * shared domain see the same durable local authority Plans itself does.
 */
function loadEffectiveDurableDayMeta(key: string): Record<string, DayMeta> {
  return parseDayMetaRaw(readLatestDurableValue(key));
}

/**
 * Load plan items for the active day from the profile's plans storage key.
 * Only name + dayId + timeLabel are needed — no other fields are read.
 * timeLabel is read (not just name) so the active-day Lightning conflict
 * section can compare plan times against Lightning times.
 * Handles both v0 (raw array) and v1 ({version,items}) schemas.
 *
 * SH.2.6 — reads Plans' EFFECTIVE DURABLE value (canonical + any still-
 * unresolved edit fact — see readLatestDurableValue()'s own doc in
 * syncHelper.ts), never a raw canonical-only localStorage.getItem(). This
 * is a user-visible Plans-derived conflict/display read: a "committed-
 * unprotected" persist can leave the newest durable Plans intent existing
 * only in an edit fact, not yet reflected on the canonical key, and this
 * function feeding the active-day Lightning conflict section from stale
 * canonical bytes would silently miss/mismatch against the user's actual
 * latest Plans edit.
 */
function loadPlanItemsForDay(plansKey: string, dayId: string): { name: string; timeLabel?: string }[] {
  try {
    const raw = readLatestDurableValue(plansKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    let items: unknown[];
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).items)
    ) {
      items = (parsed as { items: unknown[] }).items;
    } else if (Array.isArray(parsed)) {
      items = parsed;
    } else {
      return [];
    }
    return items
      .filter(
        (it): it is { name: string; dayId?: string; timeLabel?: string } =>
          typeof it === "object" &&
          it !== null &&
          typeof (it as Record<string, unknown>).name === "string"
      )
      .filter((it) => (it.dayId ?? "day-1") === dayId)
      .map((it) => ({ name: it.name, timeLabel: it.timeLabel }));
  } catch {
    return [];
  }
}

/**
 * Load plan items for ALL days from the profile's plans storage key.
 * Mirrors loadPlanItemsForDay but without the day filter — used by the
 * shared cross-day engine (computeCrossDayChecks) for full conflict parity
 * with My Plans and for the "Lightning Lane on Multiple Days" section.
 *
 * SH.2.6 — mirrors loadPlanItemsForDay's own fix: reads Plans' effective
 * durable value via readLatestDurableValue(), never canonical-only, so the
 * cross-day conflict engine can never regress behind a surviving Plans
 * edit fact.
 */
function loadAllPlanItems(plansKey: string): { name: string; dayId: string; timeLabel?: string }[] {
  try {
    const raw = readLatestDurableValue(plansKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    let items: unknown[];
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).items)
    ) {
      items = (parsed as { items: unknown[] }).items;
    } else if (Array.isArray(parsed)) {
      items = parsed;
    } else {
      return [];
    }
    return items
      .filter(
        (it): it is { name: string; dayId?: string; timeLabel?: string } =>
          typeof it === "object" &&
          it !== null &&
          typeof (it as Record<string, unknown>).name === "string"
      )
      .map((it) => ({ name: it.name, dayId: it.dayId ?? "day-1", timeLabel: it.timeLabel }));
  } catch {
    return [];
  }
}

/**
 * Parse a raw Plans storage string down to its FULL, untyped `items`
 * array (unlike loadAllPlanItems/loadPlanItemsForDay above, which project
 * each entry down to {name, dayId, timeLabel} for read-only UI display).
 * Codex P1 fix (4th round) — reconcilePlannerSnapshot's sibling-domain
 * output must be written back to Plans' own storage verbatim (id, type,
 * timeLabel and every other field intact) whenever this pull sanitizes a
 * stale Plans item, so this mirrors Plans page's own parseLightningRawItems:
 * full raw objects preserved, only used to read `dayId` for reconciliation.
 *
 * SH.2.1 P1 fix (Codex) — recognizes the SAME two Plans storage shapes
 * plans/page.tsx's own loadFromStorage()/parseDurablePlanItemsRaw()
 * recognize (see their docs there): the current v1 `{ version, items }`
 * object AND the supported legacy top-level array shape (unversioned data
 * that predates the v1 wrapper). This function previously recognized ONLY
 * the v1 object shape — a profile whose Plans data was still a legacy raw
 * array (never touched by Plans' own page/migration yet) parsed down to an
 * EMPTY candidate here. Since reconcilePlannerSnapshot trusts a
 * changedLocally-true candidate outright (see its own doc — a real,
 * possibly still-unpushed edit), that wrongly-empty candidate could be
 * written back over Plans' own storage as the "winning" content, silently
 * erasing valid, unsynced legacy Plans data. This mirrors the SAME
 * structural recognition rule Plans' own loader applies (an object without
 * `.items`, or non-array/non-object JSON, still safely falls through to
 * empty — malformed data is not newly trusted by this fix) without
 * depending on Plans' own PlanItem type or its migration-write side effect:
 * this function stays a pure parser, matching its own established
 * raw-passthrough contract exactly.
 */
function parsePlansRawItems(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    // v1 shape: { version, items: [...] }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).items)
    ) {
      return (parsed as Record<string, unknown>).items as unknown[];
    }
    // Legacy v0 shape: a bare top-level array — the same compatibility
    // rule plans/page.tsx's own loader applies to this exact shape.
    if (Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // malformed — treat as no items, same tier as every other opportunistic
    // read of this opaque sibling dataset on this page.
  }
  return [];
}

/**
 * Reference cases for parsePlansRawItems() — the REQUIRED cases from the
 * SH.2.1 (this round) architectural contract. Run from Node (extract the
 * function body verbatim, or transpile this file, into a scratch script —
 * this page is not part of the shared/crossDayChecks Node harness):
 *   DEV_PARSE_PLANS_RAW_ITEMS_CASES.forEach(c => {
 *     const got = parsePlansRawItems(c.raw);
 *     console.log(JSON.stringify(got) === JSON.stringify(c.expected) ? "✓" : "✗ FAIL", c.name);
 *   });
 */
const DEV_PARSE_PLANS_RAW_ITEMS_CASES: Array<{
  name: string;
  raw: string | null;
  expected: unknown[];
}> = [
  {
    name: "required case 1 — legacy top-level Plans array survives (Lightning-first reconciliation must not erase it)",
    raw: JSON.stringify([{ id: "1", name: "Space Mountain", timeLabel: "10:00 AM", dayId: "day-1", type: "attraction" }]),
    expected: [{ id: "1", name: "Space Mountain", timeLabel: "10:00 AM", dayId: "day-1", type: "attraction" }],
  },
  {
    name: "required case 1 — legacy top-level array, multiple items, verbatim fields preserved (no normalization applied)",
    raw: JSON.stringify([
      { id: "1", name: "A", timeLabel: "", dayId: "day-1", type: "attraction" },
      { id: "2", name: "B", timeLabel: "2:00 PM", dayId: "day-2", type: "dining" },
    ]),
    expected: [
      { id: "1", name: "A", timeLabel: "", dayId: "day-1", type: "attraction" },
      { id: "2", name: "B", timeLabel: "2:00 PM", dayId: "day-2", type: "dining" },
    ],
  },
  {
    name: "required case 1 — legacy empty top-level array is a valid (empty) Plans dataset, not \"unrecognized\"",
    raw: JSON.stringify([]),
    expected: [],
  },
  {
    name: "required case 2 — current v1 object shape remains correct, unaffected by the legacy-array fix",
    raw: JSON.stringify({ version: 1, items: [{ id: "1", name: "A", timeLabel: "", dayId: "day-1", type: "attraction" }] }),
    expected: [{ id: "1", name: "A", timeLabel: "", dayId: "day-1", type: "attraction" }],
  },
  {
    name: "required case 3 — malformed JSON fails safe to an empty candidate (never throws, never treated as legacy)",
    raw: "{not valid json",
    expected: [],
  },
  {
    name: "required case 3 — well-formed JSON but unsupported shape (object with no items array, not an array) fails safe to empty",
    raw: JSON.stringify({ version: 1, foo: "bar" }),
    expected: [],
  },
  {
    name: "required case 3 — well-formed JSON of an unsupported primitive type (a bare number) fails safe to empty",
    raw: "42",
    expected: [],
  },
  {
    name: "null raw (key never existed) is empty, same as before this fix",
    raw: null,
    expected: [],
  },
];

// ===== STORAGE =====

const STORAGE_KEY = "dwp.lightning.v1";

/**
 * SH.2.1 closing audit round — parses the v1 Lightning-item shape from an
 * already-read raw string rather than reading localStorage itself.
 * Deliberately has NO destructive removeItem()-on-corrupt-data side effect
 * (unlike the canonical-only loadFromStorage() this replaced, now removed —
 * every remaining consumer of Lightning's authority-bearing content reads
 * through loadEffectiveDurableLightningItems() below): the raw string this
 * parses may come from a local-edit-fact key, never the canonical key
 * itself, so a parse failure here must never delete the CANONICAL key — an
 * unrelated key this function was never asked to touch.
 */
function parseDurableLightningItemsRaw(raw: string | null): LightningItem[] {
  try {
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as StoredSchema).version === 1 &&
      Array.isArray((parsed as StoredSchema).items)
    ) {
      return migrateLightningDayIds((parsed as StoredSchema).items as LightningItem[]);
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * SH.2.1 P3 — THE authority-bearing read for the Lightning domain: mirrors
 * plans/page.tsx's own loadEffectiveDurablePlanItems() exactly, see its
 * doc there for the full rationale. Use this — never a raw canonical
 * localStorage.getItem() — for any sync/conflict decision touching the
 * Lightning domain, including mount-time UI hydration and the cross-tab
 * 'storage' listener's own `items` update (both fixed in later rounds —
 * canonical rendering alone could show a stale value when a newer
 * local-edit fact survives unresolved, the documented cross-tab hydration
 * race). This is now the ONLY reader of Lightning's canonical/edit-fact
 * state anywhere on this page; the canonical-only loadFromStorage() this
 * replaced was removed once its last remaining caller (the storage
 * listener) was routed through this function instead.
 */
function loadEffectiveDurableLightningItems(key: string): LightningItem[] {
  return parseDurableLightningItemsRaw(readLatestDurableValue(key));
}

// SH.2 architecture (Codex P1, 12th round; primitive replaced 16th round) —
// routes through the shared commitLocalDomainRawSync primitive (see its own
// doc in syncHelper.ts) instead of a bare setItem: mirrors plans/page.tsx's
// own saveToStorage exactly — see its doc there for the full rationale.
//
// SH.4.1a Codex P1 follow-up — now via commitOrdinaryLocalEdit()
// (syncHelper.ts), which ALSO establishes this profile's local-content-
// owner marker for the currently authenticated identity the instant this
// write durably succeeds — see its own doc there, and plans/page.tsx's
// mirrored saveToStorage comment, for the full rationale.
//
// SH.4.1a Codex P1 follow-up (this round) — `isUserEdit` is REQUIRED (no
// default): ownership is stamped only when this call represents a genuine
// user-originated edit, never a mount/effect-driven persistence pass over
// already-hydrated (possibly foreign) bytes — see commitOrdinaryLocalEdit's
// own doc in syncHelper.ts and plans/page.tsx's mirrored saveToStorage
// comment for the full USER-ORIGINATED EDIT EVIDENCE rationale.
function saveToStorage(items: LightningItem[], key: string = STORAGE_KEY, isUserEdit: boolean): void {
  const schema: StoredSchema = { version: 1, items };
  commitOrdinaryLocalEdit(key, JSON.stringify(schema), isUserEdit);
}

// ===== ID GENERATION =====

function makeId(): string {
  return `ll-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// Time parsing helpers (parseAmPmToken, parse24hToken, parseMilToken,
// formatSingleTime) are imported from @/lib/timeUtils.

/**
 * Validate and normalize a single time input from the Lightning Lane form.
 * Returns:
 *   ""      — input was empty (no time specified)
 *   "H:MM"  — valid normalized 24h time
 *   null    — input was non-empty but invalid (caller should show error)
 *
 * Accepted formats: "15:00", "1500", "3pm", "3:30pm", "3:30 PM", etc.
 */
function normalizeTimeInput(raw: string): string | null {
  const s = raw.trim().replace(/[\u2013\u2014]/g, "-");
  if (!s) return "";

  // 4-digit military: "1500" => "15:00"
  const mil = parseMilToken(s);
  if (mil !== null) return mil;

  // Strict 24h: "H:MM" or "HH:MM"
  const h24 = parse24hToken(s);
  if (h24 !== null) return h24;

  // AM/PM: "3pm", "3:30pm", "3:30 PM", "3 pm", etc.
  const ampm = parseAmPmToken(s);
  if (ampm !== null) return ampm;

  return null;
}

// ===== COUNTDOWN HELPERS =====

/** Parse "H:MM" internal format to total minutes from midnight */
function toMinutes(t: string): number {
  const m = t.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return -1;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// Bucket 0=now, 1=soon (≤30m), 2=upcoming (>30m), 3=expired
type Bucket = "now" | "soon" | "upcoming" | "expired";

const BUCKET_ORDER: Record<Bucket, number> = {
  now: 0,
  soon: 1,
  upcoming: 2,
  expired: 3,
};

function getBucket(item: LightningItem, nowMinutes: number): Bucket {
  const start = toMinutes(item.startTime);
  if (nowMinutes < start) {
    return start - nowMinutes <= 30 ? "soon" : "upcoming";
  }
  if (item.endTime) {
    const end = toMinutes(item.endTime);
    if (nowMinutes > end) return "expired";
  }
  return "now";
}

/**
 * Return a sorted copy of items — never mutates state.
 * Sort key: (bucket priority, startTime ascending, id for stability).
 * Based only on startTime + id so items don't reshuffle on every 10s tick.
 */
function sortedItems(items: LightningItem[], nowMinutes: number): LightningItem[] {
  return [...items].sort((a, b) => {
    const orderDiff = BUCKET_ORDER[getBucket(a, nowMinutes)] - BUCKET_ORDER[getBucket(b, nowMinutes)];
    if (orderDiff !== 0) return orderDiff;
    const startDiff = toMinutes(a.startTime) - toMinutes(b.startTime);
    if (startDiff !== 0) return startDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Format a countdown string like "2h 30m" or "45m" for upcoming/soon reservations */
function formatCountdown(item: LightningItem, nowMinutes: number): string {
  const start = toMinutes(item.startTime);
  const diff = start - nowMinutes;
  if (diff <= 0) return "";
  const h = Math.floor(diff / 60);
  const m = diff % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function nowInMinutes(): number {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

// ===== PAGE COMPONENT =====

export default function LightningPage() {
  const [items, setItems] = useState<LightningItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Codex P1 #2 fix — ref that always holds the latest items, mirroring
  // itemsRef in plans/page.tsx: the cloud-pull's .then() callback is an
  // async context whose closure over `items` is fixed to whatever it was
  // when the effect was (re)created, not necessarily what's current by the
  // time the pull resolves — reading this ref instead lets the days-domain
  // reconciliation source day IDs from the CURRENT local items when local
  // Lightning wins its own conflict decision.
  const itemsRef = useRef<LightningItem[]>([]);
  itemsRef.current = items;

  // Profile-aware storage key refs — set once on mount after bootstrapProfiles().
  const lightningKeyRef = useRef(STORAGE_KEY);
  const resortKeyRef = useRef(STORAGE_RESORT_KEY);
  // Stable ref to the active profile id — used by sync effects.
  const activeProfileIdRef = useRef("default");
  // SH.2 architecture (Codex P1, 3rd round) — stable ref to the currently
  // authenticated user's identity, used ONLY to scope confirmed-baseline
  // reads/writes. Mirrors plans/page.tsx exactly — see its own detailed
  // doc for the full rationale.
  const activeUserIdRef = useRef<string | null>(null);
  // SH.4.1a Codex P1 follow-up (this round) — USER-ORIGINATED EDIT EVIDENCE.
  // Mirrors plans/page.tsx's own pendingNonUserItemsPersistRef exactly — see
  // its detailed doc there for the full rationale. `items` here is
  // persisted by ONE generic effect that fires for both genuine user edits
  // and non-user React-state changes (mount load, pull hydration mirroring,
  // AND — unique to this page — the cross-tab storage-listener resync).
  // Defaults to `true`; set `true` alongside each non-user setItems() call.
  const pendingNonUserItemsPersistRef = useRef(true);
  // Phase 8.3 — per-profile activeDayId key. Phase 9.4 — the day picker on this
  // page now also writes this key (handleSelectDay), shared with My Plans.
  const activeDayKeyRef = useRef("dwp:default:activeDayId");
  // Phase 8.3 — active day for filtering; read from localStorage on mount.
  const [activeDayId, setActiveDayId] = useState<string>("day-1");
  // Codex fix — ref that always holds the latest activeDayId, mirroring the
  // same pattern in plans/page.tsx: the cloud-pull's .then() callback is an
  // async context whose closure over activeDayId is fixed to whatever it
  // was when the effect was (re)created, not necessarily what's current by
  // the time the pull resolves — reading this ref instead avoids acting on
  // a stale snapshot when revalidating activeDayId against a newly
  // authoritative cloud days[] order.
  const activeDayIdRef = useRef(activeDayId);
  activeDayIdRef.current = activeDayId;
  // Phase 8.3.2 — per-profile days key. Plans page owns writes for normal
  // UI-driven day mutations (reorder/add/remove/duplicate) — Lightning has
  // no such controls. Codex fix (Phase 11.2) — the cloud-pull handler below
  // is a scoped exception: it writes the resolved authoritative synced
  // order here before reopening the sync gate, since a subsequent push
  // reads this key directly and must never revert what was just pulled.
  const daysKeyRef = useRef("dwp:default:days");
  // Phase 8.3.2 — known planner days for safe display-day validation.
  const [knownDays, setKnownDays] = useState<string[]>(["day-1"]);
  // SH.2 — ref that always holds the latest knownDays, mirroring daysRef in
  // plans/page.tsx: the cross-tab storage listener below (a mount-time-only
  // effect) needs the current value to tell a genuine cross-tab days[]
  // change apart from a no-op hydration write, which a closure over
  // `knownDays` captured at effect-creation time cannot provide.
  const knownDaysRef = useRef(knownDays);
  knownDaysRef.current = knownDays;
  // Phase 8.8 — per-day park overrides (read-only UI; Plans page owns
  // writes). SH.3.3 — this page's own independent pull now also carries the
  // dayParks domain through cloud sync (a pass-through, like `plans` below),
  // so a device that only ever opens Lightning still keeps dayParks
  // hydrated from cloud.
  const dayParksKeyRef = useRef("dwp:default:dayParks");
  const [dayParks, setDayParks] = useState<Record<string, string>>({});
  // SH.3.3 — mirrors itemsRef/knownDaysRef/dayMetaRef: always holds the
  // latest dayParks state, used inside the async pull callback to avoid a
  // stale closure.
  const dayParksRef = useRef(dayParks);
  dayParksRef.current = dayParks;
  // Phase 8.8 — day metadata for display labels (read-only UI; Plans page
  // owns editing). SH.3.2 — this page's own independent pull now also
  // carries the dayMeta domain through cloud sync (a pass-through, like
  // `plans` below), so a device that only ever opens Lightning still keeps
  // dayMeta hydrated from cloud.
  const dayMetaKeyRef = useRef("dwp:default:dayMeta");
  const [dayMeta, setDayMeta] = useState<Record<string, DayMeta>>({});
  // SH.3.2 — mirrors itemsRef/knownDaysRef: always holds the latest dayMeta
  // state, used inside the async pull callback to avoid a stale closure.
  const dayMetaRef = useRef(dayMeta);
  dayMetaRef.current = dayMeta;
  // Phase 8.8 — plan items for the active day, read from profile plans storage
  // so Lightning can infer the auto park the same way My Plans does.
  const plansKeyRef = useRef("dwp:default:plans");
  const [planDayItems, setPlanDayItems] = useState<{ name: string; timeLabel?: string }[]>([]);
  // Phase 9.4 — plan items across ALL days, used by the shared cross-day engine
  // (computeCrossDayChecks) for "Lightning Lane on Multiple Days" and full
  // conflict parity with My Plans (read-only; Plans page owns writes).
  const [allPlanItems, setAllPlanItems] = useState<{ name: string; dayId: string; timeLabel?: string }[]>([]);
  // Stable ref used inside storage event handler to get current safeActiveDayId
  // without adding it to the effect dependency array.
  const safeActiveDayIdRef = useRef("day-1");
  // SH.2 architecture — reconciliation-from-authoritative-state model,
  // mirroring plans/page.tsx (see its own detailed doc for the full
  // rationale). Repeated Codex findings on the previous ref-per-event-type
  // approach (localLightningEditRef/localDaysEditRef reset-on-pull-start
  // discarding a pre-existing unpushed edit; a permanent removed-day
  // tombstone in pendingRemovedDayIdsRef that could blacklist a
  // legitimately REUSED day ID; this page's own items able to re-add a
  // day another tab had already removed, before the coupled Lightning
  // deletion here happened to land) all traced back to the same root
  // cause: inferring "did local change" from whether/when a 'storage'
  // event fired, rather than from local storage's own content.
  // localStorage is the device-local authority; a 'storage' event is only
  // ever a notification, never proof of ordering or synchronization.
  //
  // itemsBaselineRef/daysBaselineRef hold this page's own FALLBACK
  // baseline — used only when no confirmed snapshot exists yet for this
  // profile (see buildPostFetchPullBaseline() below, the ONE place this
  // fallback is actually consulted). Captured once at mount, and updated
  // ONLY when a pull resolves and cloud wins a domain (local was unchanged,
  // so adopting cloud's value is safe) — NEVER merely because a pull effect
  // re-ran, and NEVER when local won a domain's conflict.
  // buildPostFetchPullBaseline() prefers a real confirmed snapshot over
  // these refs whenever one exists.
  const itemsBaselineRef = useRef<LightningItem[]>([]);
  const daysBaselineRef = useRef<string[]>([]);
  // SH.3.2 — same fallback concept as daysBaselineRef, applied to the newly
  // synced dayMeta domain Lightning now carries through its own pull (a
  // pass-through, mirroring plansRawBaselineRef below — Lightning has no
  // dayMeta editing UI, only Plans does).
  const dayMetaBaselineRef = useRef<Record<string, DayMeta>>({});
  // SH.3.3 — same fallback concept, applied to the newly synced dayParks
  // domain Lightning now carries through its own pull (a pass-through — see
  // dayMetaBaselineRef's own doc above; Lightning has no dayParks editing
  // UI, only Plans does).
  const dayParksBaselineRef = useRef<Record<string, string>>({});
  // Same fallback concept, applied to the OPPOSITE dataset (Plans' raw
  // storage) this page hydrates on every pull (Phase 7.6.3). Captured as
  // the raw string (Lightning never parses/normalizes Plans items) so
  // comparison is a simple, exact string check. A null baseline (key
  // absent at mount) legitimately compares unequal to any later non-null
  // read.
  const plansRawBaselineRef = useRef<string | null>(null);

  // SH.2.1 — mirrors plans/page.tsx exactly (see its own detailed doc for
  // the full architecture, the SH.2 18th round's P1 this replaced, and the
  // SH.2.1 P2 fix: a confirmed fact newer than this pull's own response, or
  // a response carrying no revision at all, must never be used as this
  // pull's baseline). buildPreFetchPullBaseline()/buildPostFetchPullBaseline()
  // below are pure page-local GLUE only, wired into the shared
  // capturePreFetchDomainSnapshot()/resolvePostFetchDomainBaseline()
  // functions (syncPayload.ts) — no baseline/conflict/recovery/staleness
  // DECISION lives in this file. Stage 2 is called UNCONDITIONALLY, exactly
  // once per pull — never conditionally skipped (see plans/page.tsx's own
  // doc for why that conditional was itself the P2 bug). Note this page's
  // "items" is the LIGHTNING domain (confirmed.lightning) and its
  // "plansRaw" is the SIBLING domain (confirmed.plans) — the mirror image
  // of plans/page.tsx throughout.
  //
  // `identity` is REQUIRED on stage 2 — never defaults to the live
  // activeUserIdRef/activeProfileIdRef refs, for the same reason as
  // plans/page.tsx (see its own doc).

  /**
   * FOREIGN BYTES CAN NEVER BECOME A FALLBACK CANDIDATE — mirrors
   * plans/page.tsx's own domainFallbackValue() exactly, see its doc there
   * for the full rationale.
   */
  function domainFallbackValue<T>(ref: { current: T }, neutral: T, contentOwnershipMismatch: boolean): T {
    return contentOwnershipMismatch ? neutral : ref.current;
  }

  /** Mirrors plans/page.tsx's own clearRefOnFallbackMismatch() exactly. */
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
   * STAGE 1 (pre-fetch) — mirrors plans/page.tsx's own
   * buildPreFetchPullBaseline() exactly, see its doc there for the full
   * rationale, including the SH.2.1 P3 fix: this is the domain's EFFECTIVE
   * DURABLE value (via loadEffectiveDurableLightningItems()/
   * loadEffectiveDurableDays()/readLatestDurableValue(), never a raw
   * canonical read) — required case 6, a conflict-recovery "recovered"
   * outcome reuses this frozen value, so it must already reflect durable
   * local intent.
   */
  function buildPreFetchPullBaseline(): {
    items: DomainPreFetchSnapshot<LightningItem[]>;
    days: DomainPreFetchSnapshot<string[]>;
    dayMeta: DomainPreFetchSnapshot<Record<string, DayMeta>>;
    dayParks: DomainPreFetchSnapshot<Record<string, string>>;
    plansRaw: DomainPreFetchSnapshot<string | null>;
  } {
    return {
      items: capturePreFetchDomainSnapshot(migrateLightningDayIds(loadEffectiveDurableLightningItems(lightningKeyRef.current))),
      days: capturePreFetchDomainSnapshot(loadEffectiveDurableDays(daysKeyRef.current)),
      dayMeta: capturePreFetchDomainSnapshot(loadEffectiveDurableDayMeta(dayMetaKeyRef.current)),
      dayParks: capturePreFetchDomainSnapshot(loadEffectiveDurableDayParks(dayParksKeyRef.current)),
      plansRaw: capturePreFetchDomainSnapshot(readLatestDurableValue(plansKeyRef.current)),
    };
  }

  /**
   * STAGE 2 (post-fetch) — mirrors plans/page.tsx's own
   * buildPostFetchPullBaseline() exactly, see its doc there for the full
   * rationale, including the revision-bound now enforced inside
   * resolvePostFetchDomainBaseline() itself, and (SH.2.6 P1) the
   * `contentUsable` content-usability gate.
   */
  function buildPostFetchPullBaseline(
    contentOwnershipMismatch: boolean,
    identity: { userId: string | null; profileId: string },
    cloudRevision: number | null,
    preFetch: {
      items: DomainPreFetchSnapshot<LightningItem[]>;
      days: DomainPreFetchSnapshot<string[]>;
      dayMeta: DomainPreFetchSnapshot<Record<string, DayMeta>>;
      dayParks: DomainPreFetchSnapshot<Record<string, string>>;
      plansRaw: DomainPreFetchSnapshot<string | null>;
    },
    contentUsable = true
  ): {
    items: DomainBaselineOutcome<LightningItem[]>;
    days: DomainBaselineOutcome<string[]>;
    dayMeta: DomainBaselineOutcome<Record<string, DayMeta>>;
    dayParks: DomainBaselineOutcome<Record<string, string>>;
    plansRaw: DomainBaselineOutcome<string | null>;
    // SH.2.2 (Codex P1 third follow-up round) — mirrors plans/page.tsx
    // exactly, see its own detailed doc: the RAW per-domain confirmed-state
    // read this call itself made, so the caller can freeze it as
    // `winnerSelectionAuthority` for a later, commit-time equality
    // comparison.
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
      confirmed.lightning,
      cloudRevision,
      (raw) => migrateLightningDayIds(raw.items as LightningItem[]),
      preFetch.items,
      domainFallbackValue(itemsBaselineRef, [] as LightningItem[], contentOwnershipMismatch),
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

    const plansRaw = resolvePostFetchDomainBaseline(
      confirmed.plans,
      cloudRevision,
      (raw) => JSON.stringify(raw),
      preFetch.plansRaw,
      domainFallbackValue(plansRawBaselineRef, null, contentOwnershipMismatch),
      contentUsable
    );
    clearRefOnFallbackMismatch(plansRawBaselineRef, plansRaw, null, contentOwnershipMismatch);

    return { items, days, dayMeta, dayParks, plansRaw, confirmed };
  }

  /**
   * Mirrors plans/page.tsx's own UnusableDomain type exactly.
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
        // SH.2.6 P1 — mirrors plans/page.tsx's own UnusableDomain arm
        // exactly, see its own detailed doc: this pull's response carried
        // a VALID revision but this domain's own cloud VALUE could not be
        // interpreted. Never auto-retried.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "unusable-content";
        cloudRevision: number | null;
      }
    | {
        // SH.2.2 — mirrors plans/page.tsx's own UnusableDomain arm exactly,
        // see its own detailed doc: a commit-time CAS supersession
        // (commitLocalDomainRaw() returned "superseded"), always safe to
        // auto-retry on its own via decideStaleResponseRecovery(), never
        // when mixed with a genuine "conflict"/"unusable-response".
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "local-edit-superseded";
      }
    | {
        // SH.2.2 (Codex P1 third follow-up round) — mirrors plans/page.tsx's
        // own UnusableDomain arm exactly, see its own detailed doc:
        // confirmed authority for this domain no longer IDENTICALLY matches
        // `winnerSelectionAuthority`.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "authority-changed";
        previousRevision: number | null;
        currentRevision: number | null;
      }
    | {
        // SH.2.2 (Codex P1 "make confirmed-authority scans atomic" round) —
        // mirrors plans/page.tsx's own UnusableDomain arm exactly, see its
        // own detailed doc: getConfirmedStateAtomic() could not be
        // performed (Web Locks unavailable) — FAIL CLOSED, never
        // auto-retried.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "authority-unavailable";
      }
    | {
        // SH.2.2 (Codex P1 "authority vs. hydration-provenance" round) —
        // mirrors plans/page.tsx's own UnusableDomain arm exactly, see its
        // own detailed doc: recordDomainProvenance() could not durably
        // record EITHER confirmed server authority OR hydration
        // provenance for this domain — FAIL CLOSED, never auto-retried.
        domain: "plans" | "lightning" | "days" | "dayMeta" | "dayParks";
        reason: "provenance-write-failed";
      };

  /**
   * Mirrors plans/page.tsx's own collectUnusableDomains() exactly, including
   * this round's "unusable-response" split and (SH.2.6 P1) "unusable-content"
   * (see that function's own doc).
   */
  function collectUnusableDomains(outcomes: {
    items: DomainBaselineOutcome<unknown>;
    days: DomainBaselineOutcome<unknown>;
    dayMeta: DomainBaselineOutcome<unknown>;
    dayParks: DomainBaselineOutcome<unknown>;
    plansRaw: DomainBaselineOutcome<unknown>;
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
    check("lightning", outcomes.items);
    check("plans", outcomes.plansRaw);
    check("days", outcomes.days);
    check("dayMeta", outcomes.dayMeta);
    check("dayParks", outcomes.dayParks);
    return unusable;
  }

  /**
   * Mirrors plans/page.tsx's own requireResolvedValue() exactly.
   */
  function requireResolvedValue<T>(outcome: DomainBaselineOutcome<T>): T {
    if (
      outcome.kind === "gated" ||
      outcome.kind === "stale-response" ||
      outcome.kind === "unusable-response" ||
      outcome.kind === "unusable-content"
    ) {
      throw new Error("SH.2.1: requireResolvedValue() called on an unusable domain outcome");
    }
    return outcome.value;
  }
  // Phase 8.9.2 — captured target day ID for Clear Day Lightning confirmation (null = not pending).
  const [clearDayLightningTarget, setClearDayLightningTarget] = useState<string | null>(null);

  // Auth session — used to trigger cloud pull on sign-in.
  const { data: session, status: sessionStatus } = useSession();
  // SH.2 architecture (Codex P1, 13th round) — mirrors plans/page.tsx
  // exactly, see its own detailed doc. The RESOLVED authenticated user id
  // as its own primitive value, used as an auth-transition-effect
  // dependency alongside `sessionStatus` so a genuine A -> B identity
  // switch re-runs that effect even when `sessionStatus` never leaves
  // "authenticated".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const authenticatedUserId =
    sessionStatus === "authenticated" ? ((session?.user as any)?.id ?? session?.user?.email ?? null) : null;
  // Gate: prevents scheduleSync() from running until the initial cloud pull
  // resolves. Same semantics as plans/page.tsx syncReady.
  const [syncReady, setSyncReady] = useState(false);
  // SH.4.1a — ACCOUNT-AWARE LOCAL CONTENT OWNERSHIP RENDER GATE. Mirrors
  // plans/page.tsx's own state of the same name exactly — see its detailed
  // doc there for the full rationale, including the SH.4 Codex P1 fix
  // ("Qualified storage ownership gate") that now keeps the authenticated
  // branch permanently at `false` — there is no shared physical copy left
  // for a DIFFERENT account's content to occupy now that these domains are
  // account-qualified.
  const [localContentWithheld, setLocalContentWithheld] = useState(false);
  // SH.2.1 (this round) — STALE-RESPONSE PULL RECOVERY. Mirrors
  // plans/page.tsx's own staleRetryTick/staleRetryPendingRef exactly — see
  // their doc there for the full rationale (required case 6: Plans and
  // Lightning stay symmetric).
  const [staleRetryTick, setStaleRetryTick] = useState(0);
  const staleRetryPendingRef = useRef(false);

  // Form state
  const [rideName, setRideName] = useState("");
  const [startRaw, setStartRaw] = useState("");
  const [endRaw, setEndRaw] = useState("");
  const [startError, setStartError] = useState("");
  const [endError, setEndError] = useState("");

  // Shared "now" state drives all countdowns — one interval for the whole page
  const [now, setNow] = useState(nowInMinutes);

  // Resort selection — shared localStorage key with My Plans for consistency
  const [selectedResort, setSelectedResort] = useState<ResortId>("DLR");
  // Prevents resort selector from briefly showing DLR when WDW is stored.
  const [ready, setReady] = useState(false);

  // Live attraction wait data for the selected resort (all parks merged)
  const [liveAttractions, setLiveAttractions] = useState<AttractionWait[]>([]);

  const [activeProfileName, setActiveProfileName] = useState<string | null>(null);

  /**
   * SH.4 Lightning slice — mirrors plans/page.tsx's own
   * retargetPlansStorageIdentity() exactly (see its detailed doc there for
   * the full rationale), closing the intentional Plans/Lightning namespace
   * split SH.4.1 left open. Wires this page's OWN "lightning" domain PLUS
   * every SHARED planner/day domain it reads or writes ("days",
   * "activeDayId", "dayMeta", "dayParks", "plans") to the identical
   * account-qualified local-storage architecture Plans already uses
   * (profileStorage.ts's buildAccountQualifiedKey/decideLegacyKeyAdoption/
   * adoptLegacyProfileValueIfSafe, SH.4.1d) — so Plans and Lightning always
   * agree on the SAME physical key for every domain they share, regardless
   * of which page was opened first or most recently.
   *
   * The mount effect below is this page's AUTH-INDEPENDENT initialization
   * (`[]` deps, always runs before `sessionStatus` first resolves) and
   * therefore always loads from the existing unqualified shape, exactly as
   * before this slice. This function is what corrects that once identity is
   * actually known — called from the auth-transition effect below whenever
   * the RESOLVED identity has genuinely changed since the last time it ran,
   * mirroring retargetPlansStorageIdentity()'s own call-site contract
   * exactly (never unconditionally — an unrelated re-run of that effect,
   * e.g. a staleRetryTick retry with the SAME identity, must not re-read
   * disk and clobber whatever is currently rendered).
   *
   * `userId` is the just-resolved identity: a real authenticated userId, or
   * null on sign-out/still-signed-out. For each domain:
   *   1. When authenticated, adoptLegacyProfileValueIfSafe(userId, profileId,
   *      baseKey) runs FIRST for every domain THIS page touches — including
   *      the shared ones — so a device where Lightning is opened before
   *      Plans ever runs still safely adopts legacy "days"/"dayMeta"/
   *      "dayParks"/"activeDayId"/"plans" bytes exactly once. This is safe
   *      to call from either page: adoptLegacyProfileValueIfSafe() never
   *      overwrites an existing qualified value (see its own doc), so
   *      whichever page runs it first "wins" and the other's later call is
   *      always a no-op.
   *   2. Every ref is retargeted via resolveAccountScopedKey() — the
   *      account-qualified key once authenticated, or the unchanged legacy
   *      key signed out (including the sign-OUT direction: retargeting
   *      every ref back to the legacy shape so signed-out behavior is
   *      genuinely unchanged).
   *   3. Rendered state is re-hydrated from the (possibly new) target,
   *      mirroring the mount effect's own load exactly (same loaders, same
   *      shape) — never a partial update that would leave `items`/
   *      `knownDays`/etc. reflecting the PREVIOUS identity's bytes while
   *      future persists/pull comparisons already target the new key.
   *      Marked as a non-user persist via pendingNonUserItemsPersistRef,
   *      mirroring the mount effect's own load exactly.
   *
   * This function's own read/write of each domain is itself entirely
   * within ONE identity at a time — every key it targets and every value it
   * loads in a single call is resolved from the SAME `userId`, never a mix
   * of the outgoing and incoming identity's keys within this one pass.
   */
  function retargetLightningStorageIdentity(userId: string | null): void {
    const profileId = activeProfileIdRef.current;
    if (userId) {
      adoptLegacyProfileValueIfSafe(userId, profileId, "lightning");
      adoptLegacyProfileValueIfSafe(userId, profileId, "days");
      adoptLegacyProfileValueIfSafe(userId, profileId, "activeDayId");
      adoptLegacyProfileValueIfSafe(userId, profileId, "dayMeta");
      adoptLegacyProfileValueIfSafe(userId, profileId, "dayParks");
      adoptLegacyProfileValueIfSafe(userId, profileId, "plans");
    }
    lightningKeyRef.current = resolveAccountScopedKey(userId, profileId, "lightning");
    daysKeyRef.current = resolveAccountScopedKey(userId, profileId, "days");
    activeDayKeyRef.current = resolveAccountScopedKey(userId, profileId, "activeDayId");
    dayMetaKeyRef.current = resolveAccountScopedKey(userId, profileId, "dayMeta");
    dayParksKeyRef.current = resolveAccountScopedKey(userId, profileId, "dayParks");
    plansKeyRef.current = resolveAccountScopedKey(userId, profileId, "plans");

    const loadedItems = loadEffectiveDurableLightningItems(lightningKeyRef.current);
    const migratedItems = migrateLightningDayIds(loadedItems);
    if (migratedItems !== loadedItems) {
      // Migration ran — persist migrated items so next load is clean. Not a
      // user edit — a one-time retarget-time normalization rewrite.
      saveToStorage(migratedItems, lightningKeyRef.current, false);
    }
    pendingNonUserItemsPersistRef.current = true;
    setItems(migratedItems);
    itemsBaselineRef.current = migratedItems;

    const loadedKnownDays = loadEffectiveDurableDays(daysKeyRef.current);
    setKnownDays(loadedKnownDays);
    daysBaselineRef.current = loadedKnownDays;
    setActiveDayId(normalizeDayId(localStorage.getItem(activeDayKeyRef.current)));

    const loadedDayMeta = loadEffectiveDurableDayMeta(dayMetaKeyRef.current);
    setDayMeta(loadedDayMeta);
    dayMetaBaselineRef.current = loadedDayMeta;

    const loadedDayParks = loadEffectiveDurableDayParks(dayParksKeyRef.current);
    setDayParks(loadedDayParks);
    dayParksBaselineRef.current = loadedDayParks;

    const loadedActiveDayId = normalizeDayId(localStorage.getItem(activeDayKeyRef.current));
    setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, loadedActiveDayId));
    setAllPlanItems(loadAllPlanItems(plansKeyRef.current));
    try {
      plansRawBaselineRef.current = localStorage.getItem(plansKeyRef.current);
    } catch {
      plansRawBaselineRef.current = null;
    }
  }

  // Load persisted reservations on mount
  useEffect(() => {
    bootstrapProfiles();
    const profileKeys = getActiveProfileKeys();
    lightningKeyRef.current = profileKeys.lightning;
    resortKeyRef.current = profileKeys.selectedResort;
    setActiveProfileName(getActiveProfile().name);
    const currentProfileId = getActiveProfileId();
    activeProfileIdRef.current = currentProfileId;
    // Phase 8.3 — set per-profile activeDayId key (read-only; Plans page owns writes).
    activeDayKeyRef.current = buildNamespacedKey(currentProfileId, "activeDayId");
    // Phase 8.3 — load the active day so Lightning reflects the current day.
    // normalizeDayId handles null (no stored value) → "day-1".
    setActiveDayId(normalizeDayId(localStorage.getItem(activeDayKeyRef.current)));
    // Phase 8.3.2 — load known planner days for safe display-day validation.
    daysKeyRef.current = buildNamespacedKey(currentProfileId, "days");
    // SH.2.1 P1 fix — reads the days domain's EFFECTIVE DURABLE value (see
    // loadEffectiveDurableDays()'s own doc above), never a raw canonical
    // read: rendering canonical bytes alone at mount could show a stale
    // value when a newer local-edit fact survives unresolved (the
    // documented cross-tab hydration race).
    const loadedKnownDays = loadEffectiveDurableDays(daysKeyRef.current);
    setKnownDays(loadedKnownDays);
    // Phase 8.8 — load day park overrides and metadata (read-only context display).
    dayParksKeyRef.current = buildNamespacedKey(currentProfileId, "dayParks");
    // SH.3.3 — read the domain's EFFECTIVE DURABLE value
    // (loadEffectiveDurableDayParks()), not a canonical-only read, mirroring
    // `loadedDayMeta` below for the same cross-tab-hydration-race reason.
    // Captured once so the SAME value seeds both the rendered state and
    // dayParksBaselineRef below — see that assignment's own doc.
    const loadedDayParks = loadEffectiveDurableDayParks(dayParksKeyRef.current);
    setDayParks(loadedDayParks);
    dayMetaKeyRef.current = buildNamespacedKey(currentProfileId, "dayMeta");
    // SH.3.2 Codex P1 follow-up — read the domain's EFFECTIVE DURABLE value
    // (loadEffectiveDurableDayMeta() — canonical + any surviving local-edit
    // fact), not a canonical-only read, mirroring `loadedKnownDays`/
    // `loadedItems` above for the same cross-tab-hydration-race reason.
    // Captured once so the SAME value seeds both the rendered state and
    // dayMetaBaselineRef below — see that assignment's own doc.
    const loadedDayMeta = loadEffectiveDurableDayMeta(dayMetaKeyRef.current);
    setDayMeta(loadedDayMeta);
    // Phase 8.8 — load plan items so auto park can be inferred the same way My Plans does.
    plansKeyRef.current = buildNamespacedKey(currentProfileId, "plans");
    const loadedActiveDayId = normalizeDayId(localStorage.getItem(buildNamespacedKey(currentProfileId, "activeDayId")));
    setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, loadedActiveDayId));
    setAllPlanItems(loadAllPlanItems(plansKeyRef.current));
    // Retarget the module-level sync to this profile.
    setSyncProfileId(currentProfileId);
    // SH.2.1 P1 fix — same rationale as `loadedKnownDays` just above: reads
    // the Lightning domain's effective durable value (see
    // loadEffectiveDurableLightningItems()'s own doc above), never a raw
    // canonical read, so mount-time rendering can never regress behind a
    // surviving local-edit fact.
    const loadedItems = loadEffectiveDurableLightningItems(lightningKeyRef.current);
    // SH.4.1a Codex P1 follow-up — initial mount load, never a user edit.
    // See pendingNonUserItemsPersistRef's own doc above.
    pendingNonUserItemsPersistRef.current = true;
    setItems(loadedItems);
    // SH.2 architecture — capture this page's own FALLBACK baselines from
    // the values just loaded above. This is only a STARTING assumption for
    // a profile that has never had a successful push yet (or is offline/
    // unauthenticated) — buildPostFetchPullBaseline() (declared above)
    // prefers a real confirmed snapshot the moment one exists, falling
    // back to these refs only
    // until then.
    itemsBaselineRef.current = loadedItems;
    daysBaselineRef.current = loadedKnownDays;
    // SH.3.2 Codex P1 follow-up — dayMeta's own mount-time baseline was
    // previously left at its `useRef({})` initial value, never seeded from
    // durable local state the way items/days are just above. An existing
    // browser can already have real durable dayMeta (set via Plans, before
    // this profile ever had a confirmed cloud fact) — with the baseline
    // wrongly stuck at `{}`, the first pull's fallback comparison would see
    // that real content as "differs from baseline" and misclassify
    // unchanged local metadata as a fresh edit, letting it win outright
    // over newer cloud state it never actually conflicted with. Seeded from
    // the SAME `loadedDayMeta` read above, mirroring itemsBaselineRef/
    // daysBaselineRef exactly.
    dayMetaBaselineRef.current = loadedDayMeta;
    // SH.3.3 — same mount-time baseline fix as dayMeta above, applied to the
    // newly synced dayParks domain: seeded from the SAME `loadedDayParks`
    // read above, mirroring itemsBaselineRef/daysBaselineRef/
    // dayMetaBaselineRef exactly.
    dayParksBaselineRef.current = loadedDayParks;
    // Same baseline concept for the opposite (Plans) dataset this page
    // hydrates on every pull — captured as the raw string since no
    // parsing/normalization is needed for a page that doesn't own that
    // domain.
    try {
      plansRawBaselineRef.current = localStorage.getItem(plansKeyRef.current);
    } catch {
      plansRawBaselineRef.current = null;
    }
    setLoaded(true);
  }, []);

  // Persist whenever items change (after initial load). SH.2 architecture —
  // no ref-marking needed here: a pull's own fresh read of localStorage at
  // resolution time (see the pull effect below) already reflects whatever
  // this effect just wrote, compared against the stable itemsBaselineRef.
  //
  // SH.4.1a Codex P1 follow-up (this round) — this effect fires for EVERY
  // `items` change, whether from a genuine user edit or a non-user React-
  // state change (mount load, pull hydration mirroring, cross-tab storage-
  // listener resync — see pendingNonUserItemsPersistRef's own doc above).
  // Consuming (and resetting) that ref here is what lets this SAME effect
  // correctly attribute ownership for a genuine edit while never doing so
  // for a mount/hydration/cross-tab-driven persistence pass.
  useEffect(() => {
    if (!loaded) return;
    const isUserEdit = !pendingNonUserItemsPersistRef.current;
    pendingNonUserItemsPersistRef.current = false;
    saveToStorage(items, lightningKeyRef.current, isUserEdit);
  }, [items, loaded]);

  // Schedule a debounced cloud push after every items change, but only once
  // syncReady is true (initial cloud pull resolved) AND user is authenticated.
  useEffect(() => {
    if (!loaded || !syncReady || sessionStatus !== "authenticated") return;
    scheduleSync();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, loaded, syncReady, sessionStatus]);

  // Manage syncReady gate based on auth state transitions — mirrors plans/page.tsx.
  useEffect(() => {
    // SH.2.1 (this round) — see plans/page.tsx's own doc on
    // staleRetryPendingRef for why this reset is unconditional.
    staleRetryPendingRef.current = false;
    if (sessionStatus === "loading") {
      cancelScheduledSync();
      // Codex P1 fix (13th round) — mirrors plans/page.tsx exactly: retarget
      // sync identity to "signed out" and advance the pull epoch, so any
      // authenticated pull still in flight is invalidated immediately.
      setSyncUserId(null);
      setSyncReady(false);
      return;
    }
    if (sessionStatus === "unauthenticated") {
      setSyncUserId(null);
      setSyncReady(true);
      // SH.4.1a — mirrors plans/page.tsx exactly: signed-out mode has no
      // competing authenticated identity to withhold content from.
      setLocalContentWithheld(false);
      // SH.4 Lightning slice — mirrors plans/page.tsx exactly: retarget this
      // page's own domain key refs (+ re-hydrate rendered state) back to the
      // unqualified/legacy shape ONLY when THIS mount had previously
      // retargeted them to a real authenticated identity
      // (activeUserIdRef.current still names it, since it is otherwise
      // never reset outside the authenticated branch below). A mount that
      // was NEVER authenticated (activeUserIdRef.current already null) must
      // not redundantly re-read/re-render — its refs already are, and
      // always were, the unqualified shape. See
      // retargetLightningStorageIdentity's own doc above.
      if (activeUserIdRef.current !== null) {
        activeUserIdRef.current = null;
        retargetLightningStorageIdentity(null);
      }
      return;
    }
    // authenticated
    if (!loaded) return;
    // SH.2 architecture (Codex P1, 3rd round; identity now sourced from the
    // authenticatedUserId dependency — 13th round) — resolve and record
    // this session's authenticated identity BEFORE anything else in this
    // branch. Mirrors plans/page.tsx exactly — see its own detailed doc.
    const resolvedUserId = authenticatedUserId;
    // SH.4 Codex P1 fix — "Qualified storage ownership gate." Mirrors
    // plans/page.tsx exactly — see its own detailed doc: this branch now
    // always operates on the account-qualified key (via
    // retargetLightningStorageIdentity() below), so there is no shared
    // physical copy left for a DIFFERENT account's content to occupy.
    // `contentOwnershipMismatch` is hardcoded `false` — never computed from
    // isLocalContentForeign()/getLocalContentOwner(profileId) here, which
    // predate qualification and could otherwise wrongly withhold this
    // account's OWN legitimate qualified data as "foreign." The surrounding
    // fallback-substitution plumbing below is left untouched (it simply
    // always no-ops now); getLocalContentOwner()/isLocalContentForeign()
    // remain exactly as before for where they are still needed —
    // profileStorage.ts's adoptLegacyProfileValueIfSafe() (first-sign-in
    // legacy-key adoption safety) is their one remaining consumer. No
    // account-qualified ownership marker is introduced. This page's
    // authenticated branch is ALWAYS "qualified" — see
    // shouldApplyLegacyForeignContentGate()'s own doc in syncHelper.ts
    // (its DEV-tested "qualified => never applies" case is exactly this
    // branch) for why that statically makes this always `false`.
    const contentOwnershipMismatch = false;
    // SH.4.1a — mirrors plans/page.tsx exactly: synchronize the render/edit
    // gate to this transition's own fresh — now permanently `false` —
    // verdict immediately, before the pull below starts. See
    // plans/page.tsx's own detailed doc.
    setLocalContentWithheld(contentOwnershipMismatch);
    // SH.4 Lightning slice — capture the identity this page's OWN key refs
    // currently target BEFORE activeUserIdRef is overwritten below, so the
    // retarget call just after can tell "this transition actually changes
    // which physical keys are correct" apart from an unrelated re-run of
    // this same effect (e.g. a staleRetryTick retry) under the SAME
    // already-resolved identity — mirrors plans/page.tsx's own
    // retargetPlansStorageIdentity() call site exactly.
    const previousUserId = activeUserIdRef.current;
    activeUserIdRef.current = resolvedUserId;
    setSyncUserId(resolvedUserId);
    // SH.4 Lightning slice — mirrors plans/page.tsx exactly: setSyncUserId()
    // just above unconditionally reset syncHelper.ts's
    // currentSyncPlansQualified flag to false, so it must be re-asserted
    // here on EVERY run of this branch, not only when
    // `previousUserId !== resolvedUserId` — an ordinary same-identity
    // re-run (e.g. Plans having mounted and reset it in between, then
    // navigating back to this already-authenticated Lightning mount) must
    // still leave doPush()/registerUnloadSync() reading every domain
    // (including Lightning's own) from the account-qualified key.
    setSyncPlansQualified(true);
    // SH.4 Lightning slice — safe legacy adoption + key retarget +
    // render-state re-hydration for the identity THIS transition
    // establishes, run BEFORE anything below (beginPullContext/
    // buildPreFetchPullBaseline) ever reads this page's own domain keys —
    // required so this pull's own pre-fetch disk snapshot is taken from the
    // CORRECT (account-qualified) location for an authenticated identity,
    // never the legacy key the mount effect optimistically loaded from
    // before identity was known.
    if (previousUserId !== resolvedUserId) {
      retargetLightningStorageIdentity(resolvedUserId);
    }
    cancelScheduledSync();
    // SH.2 architecture (Codex P1, 13th round) — capture this pull's
    // immutable execution context. Mirrors plans/page.tsx exactly — see its
    // own detailed doc in the module doc of syncHelper.ts ("Pull execution
    // context") for the full contract.
    const pullCtx = beginPullContext();
    let cancelled = false;
    // SH.2 architecture (Codex P1, 13th round) — the ONE helper every check
    // in this pull uses instead of scattered `if (cancelled)` conditions.
    // Mirrors plans/page.tsx exactly — see its own detailed doc.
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
    // ref — see buildPreFetchPullBaseline()'s own doc above. Every pull's
    // baseline DECISION is made once, unconditionally, in stage 2 below —
    // this is purely a disk-bytes freeze. Mirrors plans/page.tsx exactly.
    const preFetchBaseline = buildPreFetchPullBaseline();
    // SH.2 architecture (Codex P1, 7th round; generalized to a set in the
    // 9th; fairly bounded in the 10th) — read a BOUNDED, FAIRLY ROTATED
    // batch of still-pending unload-beacon opIds BEFORE this pull's fetch
    // starts. Mirrors plans/page.tsx exactly — see its own doc.
    const pendingOpIds = pullCtx.userId
      ? selectPendingOpBatch(pullCtx.userId, pullCtx.profileId)
      : [];
    void pullPlanner(pullCtx.profileId, pendingOpIds)
      .then(async (planner) => {
        // SH.2.5.1 Codex P1 follow-up (problem 1) — record this pull's own
        // observed server revision UNCONDITIONALLY, before the
        // isPullCurrent() bail-out below. Mirrors plans/page.tsx exactly —
        // see its own doc and getObservedServerRevision's doc in
        // syncHelper.ts for why this must never be gated on any domain
        // becoming cloud-confirmed.
        if (pullCtx.userId && planner && typeof planner.revision === "number" && Number.isFinite(planner.revision)) {
          recordObservedServerRevision(pullCtx.userId, pullCtx.profileId, planner.revision);
        }
        if (!isPullCurrent()) return;
        const cloud = planner?.lightning ?? null;
        // SH.2.2 (Codex P1 "keep raw cloud values for provenance checks"
        // round) — `cloudItemsRawForProvenance` is the LITERAL fetched
        // server value for this domain, untouched by migrateLightningDayIds()
        // below (which can rewrite a legacy/missing dayId). Mirrors
        // plans/page.tsx's own `cloudItemsRawForProvenance` exactly — see
        // its own detailed doc. `cloudLightningItems` (below) remains the
        // normalized value used for winner selection/reconciliation/UI
        // state — only the provenance-check call site uses the raw one.
        const cloudItemsRawForProvenance: unknown[] | null = cloud ? (cloud.items as unknown[]) : null;
        let cloudLightningItems: LightningItem[] | null = null;
        if (cloud) {
          // Phase 8.3 — normalize dayIds from cloud items so legacy items
          // (no dayId) are safely migrated to "day-1" on hydration.
          cloudLightningItems = migrateLightningDayIds(cloud.items as LightningItem[]);
        }
        const cloudDaysOrder = planner?.days;
        // SH.3.2 — dayMeta's own raw cloud value, mirrors plans/page.tsx
        // exactly. See pickWinningDayMeta()'s own doc for why `undefined`
        // and a present `{}` must never be conflated.
        const cloudDayMeta = planner?.dayMeta;
        // SH.3.3 — dayParks' own raw cloud value, mirrors cloudDayMeta above.
        const cloudDayParks = planner?.dayParks;

        // SH.2 architecture (Codex P1, 8th round; generalized 9th) — PULL
        // ORDER: resolve EVERY pending op's fate against THIS SAME GET
        // response BEFORE any winner is selected. Mirrors plans/page.tsx
        // exactly — see its own detailed doc for the full rationale.
        const opStatuses = planner?.opStatuses ?? [];
        // PULL OUTCOME CONTRACT (Codex P1, 17th round) — mirrors
        // plans/page.tsx exactly, see its own detailed doc.
        // SH.2.6 — `planner` may be a non-null envelope with unusable
        // content (`plans`/`lightning` both null — see pullPlanner's own
        // doc in syncHelper.ts); narrow on `planner.plans` before passing
        // it as a real SyncedPlannerPayload, mirroring the
        // `planner?.plans`/`planner?.lightning` truthy-checks used below.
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
        // P1, 13th round — mirrors plans/page.tsx exactly).
        if (!isPullCurrent()) return;
        // PULL OUTCOME CONTRACT (Codex P1, 17th round) — mirrors
        // plans/page.tsx exactly, see its own detailed doc: an accepted
        // beacon whose promotion could not be durably proven fails this
        // entire pull closed, leaving the pending op untouched for retry.
        if (!promotionOk) {
          try {
            console.error("SH.2: pull deferred — accepted beacon promotion could not be durably confirmed; pending op retained for retry.");
          } catch {}
          return;
        }
        // This pull's EFFECTIVE baseline for winner selection — SH.2.1
        // STAGE 2, called UNCONDITIONALLY, exactly once, every pull, now
        // that this pull's own authoritative response is known. Codex P1
        // (SH.2.1 P2) — the PREVIOUS conditional (`anyAccepted ||
        // preFetchGatedDomains.length > 0`) could skip re-reading confirmed
        // state entirely, so a race landing between pre-fetch and this call
        // was never checked against this pull's own revision at all. The
        // revision bound now lives INSIDE resolvePostFetchDomainBaseline()
        // itself (see its own doc in syncPayload.ts), so calling stage 2
        // unconditionally is what actually closes that race — a
        // `getConfirmedState()` read newer than this pull's own
        // `cloudRevision` resolves to "stale-response" rather than being
        // blindly trusted as this pull's baseline. Mirrors plans/page.tsx
        // exactly — see its own detailed doc.
        //
        // SH.2.6 P1 (Codex) — mirrors plans/page.tsx's own
        // `plannerContentUsable` exactly, see its own detailed doc: a 204
        // (`planner === null`) stays exactly as fallback-eligible as
        // before; only a 200 whose `plannerJson` was unreadable (`planner`
        // non-null with `planner.plans` null) forces every domain to
        // "unusable-content".
        const plannerContentUsable = planner === null || planner.plans !== null;
        const baselineOutcomes = buildPostFetchPullBaseline(
          contentOwnershipMismatch,
          { userId: pullCtx.userId, profileId: pullCtx.profileId },
          planner?.revision ?? null,
          preFetchBaseline,
          plannerContentUsable
        );
        // SH.2.2 (Codex P1 third follow-up round) — mirrors plans/page.tsx
        // exactly, see its own detailed doc: freeze the EXACT
        // confirmed-authority identity winner selection is about to use.
        // SH.2.2 ("make confirmed-authority scans atomic" round) — `let`,
        // not `const`, mirroring plans/page.tsx exactly — see its own
        // detailed doc near this SAME declaration for why: PARTIAL-APPLY
        // PROVENANCE advances a domain's confirmed authority the instant
        // this pull commits it, so this variable must ratchet forward
        // (ratchetWinnerSelectionAuthority() below) to avoid mistaking this
        // pull's OWN advance for an external authority change.
        let winnerSelectionAuthority: ConfirmedPlannerState = baselineOutcomes.confirmed;

        // CONFIRMED-STATE CONTRACT (Codex P1, 16th round; conflict recovery
        // added 17th; SH.2.1 P1 enforced by DomainBaselineOutcome's own
        // discriminated union; SH.2.1 P2 adds "stale-response" as a second,
        // equally unusable outcome kind) — mirrors plans/page.tsx exactly,
        // see its own detailed doc: a conflict at ANY domain's newest
        // confirmed revision that this pull could NOT repair, OR a
        // confirmed revision NEWER than this pull's own response, means the
        // entire pull bails out here rather than proceeding for the healthy
        // domains while leaving syncReady closed — since push always sends
        // plans+lightning+days combined in one request. Local storage is
        // left completely untouched; the next pull resolves it automatically
        // once a later unambiguous (or, for a stale-response domain, simply
        // a later/equal) revision resolves it.
        // SH.2.2 — COMMIT-TIME AUTHORITY & RECONCILIATION RECOVERY. Mirrors
        // plans/page.tsx exactly, see its own detailed doc for the full
        // architecture: a winner selected here must remain PROVISIONAL
        // until the instant it is actually committed — confirmed authority
        // can advance (an already-in-flight push resolves and confirms a
        // newer revision) and local authority can advance (an ordinary user
        // edit lands) during the awaited gaps between this baseline check
        // and each domain's own commitLocalDomainRaw() write, and again
        // between commits. `supersededDomains` accumulates every
        // commit-time supersession this pull observes (either kind) so ONE
        // recovery decision — deduplicated by the pre-existing
        // staleRetryPendingRef guard — covers all of them.
        const supersededDomains: UnusableDomain[] = [];
        // SH.2.2 — PARTIAL-APPLY PROVENANCE (Codex P1 follow-up round).
        // Mirrors plans/page.tsx exactly — see its own detailed doc near
        // its `supersededDomains` declaration for the full root-cause and
        // fix rationale: each domain's commitConfirmedBaseline() call is
        // fired PER DOMAIN, immediately once that domain's own eligibility
        // is known, never batched until this whole pull finishes — so an
        // earlier domain's already-durable hydration write always gets
        // matching confirmed-baseline provenance even if a LATER domain's
        // authority check then aborts the rest of this pull.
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
          // SH.2.1/SH.2.2 — see decideStaleResponseRecovery()'s own doc in
          // syncPayload.ts for the full, shared retry-eligibility rule.
          // Mirrors plans/page.tsx exactly.
          if (
            isPullCurrent() &&
            !staleRetryPendingRef.current &&
            decideStaleResponseRecovery(unusable) === "retry"
          ) {
            staleRetryPendingRef.current = true;
            setStaleRetryTick((t) => t + 1);
          }
        }
        // SH.2.2 (Codex P1 third follow-up round) — mirrors plans/page.tsx's
        // own authorityRevisionOf()/checkAuthorityChanged()/
        // revalidateAuthorityBeforeCommit() exactly, see their own detailed
        // docs: compares a FRESH getConfirmedState() read against
        // `winnerSelectionAuthority` via confirmedDomainResultsEqual()
        // (syncPayload.ts) — a STRICTER, DIFFERENT question than "is the
        // current state still usable relative to cloudRevision". No longer
        // calls buildPostFetchPullBaseline()/collectUnusableDomains() at all.
        function authorityRevisionOf(result: ConfirmedDomainResult<unknown>): number | null {
          if (result.status === "confirmed") return result.fact.revision;
          if (result.status === "conflict") return result.revision;
          return null;
        }
        // SH.2.2 ("stop adding isolated authority checks — consolidate
        // hydration commit semantics" round) — mirrors plans/page.tsx's own
        // commitDomain() exactly, see its own detailed doc: REPLACES the
        // previous three-separate-lock-cycle pattern with ONE call into
        // commitDomainHydration() (syncHelper.ts), which holds
        // confirmedAuthorityLockName()'s lock for the whole critical
        // section (authority validation, the canonical CAS write, and, when
        // eligible, the provenance/confirmed-fact write) and returns the
        // EXACT authority state this call itself established.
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
        // off each. Mirrors plans/page.tsx exactly.
        const effectiveBaseline = {
          items: requireResolvedValue(baselineOutcomes.items),
          days: requireResolvedValue(baselineOutcomes.days),
          dayMeta: requireResolvedValue(baselineOutcomes.dayMeta),
          dayParks: requireResolvedValue(baselineOutcomes.dayParks),
          plansRaw: requireResolvedValue(baselineOutcomes.plansRaw),
        };

        // SH.2 architecture — read CURRENT local state fresh, right now,
        // for both domains this page owns. This is what actually closes
        // the Codex findings: a domain's winner is determined by comparing
        // this fresh read against a STABLE baseline (never reset merely
        // because this effect re-ran), not by consulting a flag that could
        // have been reset or never set at all. See pickWinningItems/
        // pickWinningDays/reconcilePlannerSnapshot in crossDayChecks.ts
        // (and their DEV_*_CASES) for the full model and its regression
        // cases — mirrors plans/page.tsx exactly.
        //
        // SH.2.1 P3 — mirrors plans/page.tsx exactly: TWO deliberately
        // separate reads per domain, never conflated. `currentItemsRaw`/
        // `currentDaysRaw`/`currentPlansRaw` are the LITERAL canonical
        // key's raw bytes — used ONLY as commitLocalDomainRaw's
        // `expectedPreviousRaw` CAS argument below. `currentItems`/
        // `currentDays`/`currentPlansRawDurable` are THE authority-bearing
        // reads, via loadEffectiveDurableLightningItems()/
        // loadEffectiveDurableDays()/readLatestDurableValue() — used for
        // changed-locally/winner selection. See plans/page.tsx's own
        // detailed doc for the full rationale.
        const currentItemsRaw = localStorage.getItem(lightningKeyRef.current);
        const currentItems = migrateLightningDayIds(loadEffectiveDurableLightningItems(lightningKeyRef.current));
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
        const currentPlansRaw = localStorage.getItem(plansKeyRef.current);
        const currentPlansRawDurable = readLatestDurableValue(plansKeyRef.current);

        // SH.2 architecture (Codex P1, 5th round) — AUTHENTICATED CONFLICT
        // SESSION substitution — mirrors plans/page.tsx exactly (see its
        // own detailed doc). When this transition's ownership check found
        // the raw content in storage attributed to a different, known
        // identity, every "current" fed into a conflict decision below is
        // forced to equal this pull's own effective baseline instead of a
        // real (possibly foreign-owned) read.
        // SH.2.2 (Codex P1 "authority vs. hydration-provenance" round) —
        // HYDRATION-PROVENANCE SUBSTITUTION. Mirrors plans/page.tsx
        // exactly, see its own detailed doc: the SAME mechanism the
        // ownership-mismatch substitution immediately below already uses,
        // consulted for a different reason — disk content that diverges
        // from this pull's own baseline but matches an EARLIER pull's own
        // recorded hydration-provenance fact (at a revision no newer than
        // this pull's own cloudRevision) is recognized as that earlier
        // pull's own hydration output, not an unsynced user edit.
        // SH.2.2 (Codex P1 "hydration-provenance causality" round) —
        // mirrors plans/page.tsx exactly, see its own detailed doc:
        // hasSurvivingEditFact(key) is an ABSOLUTE VETO, checked FIRST — a
        // genuine, newer local edit whose bytes coincidentally match some
        // earlier hydration output must never be masked by that historical
        // match. Hydration provenance is consulted ONLY when no local-edit
        // fact currently survives for this domain's canonical key.
        const itemsHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(lightningKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "lightning",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            { version: 1, items: currentItems }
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
        const plansHydrationExplained =
          !!pullCtx.userId &&
          !hasSurvivingEditFact(plansKeyRef.current) &&
          hasHydrationProvenanceMatch(
            pullCtx.userId,
            pullCtx.profileId,
            "plans",
            planner?.revision ?? Number.POSITIVE_INFINITY,
            { version: 1, items: parsePlansRawItems(currentPlansRawDurable) }
          );
        const itemsForComparison =
          contentOwnershipMismatch || itemsHydrationExplained ? effectiveBaseline.items : currentItems;
        const daysForComparison =
          contentOwnershipMismatch || daysHydrationExplained ? effectiveBaseline.days : currentDays;
        const dayMetaForComparison =
          contentOwnershipMismatch || dayMetaHydrationExplained ? effectiveBaseline.dayMeta : currentDayMeta;
        const dayParksForComparison =
          contentOwnershipMismatch || dayParksHydrationExplained ? effectiveBaseline.dayParks : currentDayParks;
        const plansRawForComparison =
          contentOwnershipMismatch || plansHydrationExplained ? effectiveBaseline.plansRaw : currentPlansRawDurable;

        // SH.2 architecture (Codex P1, 2nd round) — resolve the SIBLING
        // (Plans) dataset's own local-vs-cloud CANDIDATE (winning items,
        // before removed-day sanitization) EARLY, so reconcilePlannerSnapshot
        // below can reconcile it structurally alongside Lightning's own
        // items — not just extend days[] with its day IDs. Same
        // baseline-comparison model as Lightning's own domains: a fresh
        // raw read compared against effectiveBaseline.plansRaw (this
        // pull's causal baseline, advanced ahead of any pre-fetch freeze if
        // an accepted beacon was just resolved above) tells whether Plans
        // changed since this pull started. Codex P1 fix (4th round) — the
        // actual hydration WRITE to Plans' storage is deferred until AFTER
        // reconciliation below (it needs the sanitized result, not the raw
        // cloud payload — see reconcilePlannerSnapshot's own doc), unlike
        // the 2nd round's version of this code which wrote here first.
        const plansChangedLocally = plansRawForComparison !== effectiveBaseline.plansRaw;
        const plansCandidateItems: unknown[] =
          !plansChangedLocally && planner?.plans
            ? (planner.plans.items as unknown[])
            : parsePlansRawItems(plansRawForComparison);

        const { items: itemsCandidate, changedLocally: itemsChangedLocally } = pickWinningItems(
          effectiveBaseline.items,
          itemsForComparison,
          cloudLightningItems
        );
        const { days: daysCandidate, changedLocally: daysChangedLocally } = pickWinningDays(
          effectiveBaseline.days,
          daysForComparison,
          cloudDaysOrder
        );
        // SH.3.2 — dayMeta's own local-vs-cloud winner, mirrors
        // plans/page.tsx exactly (see its own detailed doc): never
        // structurally reconciled against the sibling dataset, only pruned
        // against the FINAL winningDays (below, once known).
        const { dayMeta: dayMetaCandidate, changedLocally: dayMetaChangedLocally } = pickWinningDayMeta(
          effectiveBaseline.dayMeta,
          dayMetaForComparison,
          cloudDayMeta
        );
        // SH.3.3 — dayParks' own local-vs-cloud winner, mirrors dayMeta's
        // own comment above exactly.
        const { dayParks: dayParksCandidate, changedLocally: dayParksChangedLocally } = pickWinningDayParks(
          effectiveBaseline.dayParks,
          dayParksForComparison,
          cloudDayParks
        );
        // Structural reconciliation (Codex P1, 4th round) — reconciles
        // BOTH domains that will actually be persisted this pull, not just
        // Lightning's own items plus a derived Plans day-id list:
        // itemsCandidate/itemsChangedLocally is trusted outright when
        // locally-won (never filtered merely because winningDays omits a
        // day it references — reconciled back in instead, which is also
        // what still closes Codex finding #3 from an earlier round —
        // Lightning re-adding a removed day before the coupled deletion
        // here happened to land); plansCandidateItems/plansChangedLocally
        // get the SAME two-way treatment for ITS actual items, not merely
        // its day IDs — a stale (cloud/unchanged) Plans item referencing a
        // day the winning days[] removed is now filtered OUT of the
        // returned siblingItems array itself, closing the gap where such
        // an item could survive verbatim in Plans' own persisted storage
        // even after its day was correctly dropped from days[] — see
        // reconcilePlannerSnapshot's own doc for the full rule.
        const { items: winningLightningItems, siblingItems: winningPlansItems, days: winningDays } =
          reconcilePlannerSnapshot(
            { items: itemsCandidate, changedLocally: itemsChangedLocally },
            { items: plansCandidateItems, changedLocally: plansChangedLocally },
            effectiveBaseline.days,
            daysCandidate
          );

        // SH.2 architecture (Codex P1, 7th round) — DURABLE-BEFORE-OWNERSHIP
        // for THIS page's own PRIMARY domain (Lightning's own items).
        // Codex P1 fix (12th round) — routes through the shared
        // commitLocalDomainRaw primitive (see its own doc in syncHelper.ts)
        // instead of a bespoke read-current/choose-winner/setItem sequence:
        // mirrors plans/page.tsx exactly — see its own detailed doc for the
        // full rationale (never trusts itemsRef.current/knownDaysRef.current
        // for "is a write still needed" — Codex finding #2; never clobbers a
        // same-tab or cross-tab write that lands after `currentItemsRaw` was
        // captured above — Codex finding #1).
        const nextItemsRaw = JSON.stringify({ version: 1, items: winningLightningItems });
        // Cloud "won" the items domain when local hadn't changed and a
        // valid cloud payload existed — computed BEFORE the commit itself
        // so it can double as commitDomain()'s own provenance-eligibility
        // gate. Mirrors plans/page.tsx exactly.
        const itemsCloudWon = !itemsChangedLocally && cloudLightningItems !== null;
        const { result: itemsCommit, deferralReasons: itemsDeferralReasons } = await commitDomain(
          "lightning",
          lightningKeyRef.current,
          currentItemsRaw,
          nextItemsRaw,
          itemsCloudWon
            ? {
                candidateValue: winningLightningItems,
                // SH.2.2 "keep raw cloud values for provenance checks"
                // round — the LITERAL fetched server value, not the
                // normalized `cloudLightningItems` winner-selection uses.
                // See `cloudItemsRawForProvenance`'s own doc above.
                cloudValue: cloudItemsRawForProvenance,
                confirmedValue: { version: 1, items: winningLightningItems },
                hydrationValue: { version: 1, items: winningLightningItems },
              }
            : null
        );
        // Codex P1 fix (13th round) — re-check after EVERY awaited
        // local-domain commit, before using its result for anything.
        // Mirrors plans/page.tsx exactly — see its own detailed doc.
        if (!isPullCurrent()) return;
        // SH.2.2 — mirrors plans/page.tsx exactly, see its own detailed doc.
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
        // SH.2.2 — mirrors plans/page.tsx exactly: accumulate a genuine
        // local-edit CAS supersession (never "failed"/"aborted"/
        // "unavailable") so the end-of-pull recovery check schedules
        // exactly one replacement pull.
        if (itemsCommitStatus === "superseded") {
          supersededDomains.push({ domain: "lightning", reason: "local-edit-superseded" });
        }
        // Only touch React state once the durable write is confirmed (or
        // confirmed unnecessary) AND the winning result actually differs
        // from what's already rendered.
        if (primaryPersistSucceeded && JSON.stringify(winningLightningItems) !== JSON.stringify(itemsRef.current)) {
          // SH.4.1a Codex P1 follow-up — mirrors already-committed hydration
          // bytes into React state; not a user edit. See
          // pendingNonUserItemsPersistRef's own doc above.
          pendingNonUserItemsPersistRef.current = true;
          setItems(winningLightningItems);
        }
        if (itemsCloudWon) {
          // Codex P1 fix (7th round; commit outcome generalized 12th) —
          // only trust winningLightningItems as the new fallback baseline
          // when it is actually durably confirmed on disk (committed or
          // noop). Mirrors plans/page.tsx.
          if (primaryPersistSucceeded) {
            itemsBaselineRef.current = winningLightningItems;
            // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above
            // already attempted to record this domain's provenance —
            // mirrors plans/page.tsx exactly, see its own detailed doc.
            if (itemsCommit.status === "provenance-write-failed") {
              handlePullDeferral([...supersededDomains, ...itemsDeferralReasons]);
              return;
            }
          }
        }

        // Phase 7.6.3 — Sync Hydration Safety: hydrate Plans into
        // localStorage so sync pushes always include a complete dataset
        // regardless of which page loads first. Codex P1 fix (4th round) —
        // writes the RECONCILED/sanitized winningPlansItems (from
        // reconcilePlannerSnapshot above), not planner.plans verbatim: a
        // stale item this pull's days reconciliation determined should be
        // dropped (its day removed by the winning days[], and Plans itself
        // didn't win this domain locally) must never survive into Plans'
        // own persisted storage just because it was still present in the
        // raw cloud payload — that was the actual gap (days[] correctly
        // excluded the day, but the orphaned item itself was written
        // through verbatim). Performed here — BEFORE the Days domain block
        // below — so that block's own day-invalidation refresh (reading
        // Plans' storage fresh) sees the sanitized content, not a stale
        // pre-write copy.
        // Phase 7.6.4 — Hydration Guard: only open syncReady when the
        // opposite-dataset write succeeds. A failed write leaves the key
        // missing, which syncHelper would treat as empty data on the next
        // push — potentially overwriting valid cloud state.
        // Codex P1 fix (10th round; commit primitive 12th) — this commit is
        // UNCONDITIONAL on whether `planner?.plans` existed at all;
        // persistence depends ONLY on whether the durable value on disk
        // actually differs from the reconciled winningPlansItems. Mirrors
        // plans/page.tsx's own Lightning-sibling fix exactly.
        const winningPlansRawToWrite = JSON.stringify({ version: 1, items: winningPlansItems });
        // Codex P1 fix (1st round; commit outcome generalized 12th) —
        // tracks specifically whether THIS pull's final durable Plans value
        // would be CLOUD-SOURCED (distinct from hydration success, which is
        // also true on a "noop" outcome where disk already held that exact
        // value) — computed BEFORE the commit so it can double as
        // commitDomain()'s own provenance-eligibility gate.
        const plansCloudSourced = !plansChangedLocally && !!planner?.plans;
        const { result: plansCommit, deferralReasons: plansDeferralReasons } = await commitDomain(
          "plans",
          plansKeyRef.current,
          currentPlansRaw,
          winningPlansRawToWrite,
          plansCloudSourced && planner?.plans
            ? {
                // SH.2.2 "authority vs. hydration-provenance" round —
                // purity is checked against `planner.plans.items` alone.
                candidateValue: winningPlansItems,
                cloudValue: planner.plans.items,
                confirmedValue: { version: planner.plans.version, items: winningPlansItems },
                hydrationValue: { version: 1, items: winningPlansItems },
              }
            : null
        );
        if (!isPullCurrent()) return;
        // SH.2.2 — mirrors plans/page.tsx exactly, see its own detailed doc.
        if (plansCommit.status === "authority-changed") {
          handlePullDeferral([...supersededDomains, ...plansDeferralReasons]);
          return;
        }
        const plansCommitStatus = plansCommit.status;
        // SH.2.4.1 — see itemsCommit's own `primaryPersistSucceeded` doc
        // above: derived from `primaryCommitStatus`, not `status`.
        const hydrationSucceeded = plansCommit.primaryCommitStatus !== null;
        if (plansCommitStatus === "superseded") {
          supersededDomains.push({ domain: "plans", reason: "local-edit-superseded" });
        }
        const plansHydrationWritten = hydrationSucceeded && plansCloudSourced;
        if (hydrationSucceeded) {
          plansRawBaselineRef.current = winningPlansRawToWrite;
        }
        // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
        // attempted to record Plans' own confirmed-baseline fact or
        // hydration provenance, whichever applies.
        if (plansHydrationWritten && plansCommit.status === "provenance-write-failed") {
          handlePullDeferral([...supersededDomains, ...plansDeferralReasons]);
          return;
        }

        // Days domain — same shared commit primitive as Lightning's own
        // items.
        const nextDaysRaw = JSON.stringify(winningDays);
        const daysProvenanceEligible =
          itemsCloudWon && primaryPersistSucceeded && !plansChangedLocally && !daysChangedLocally;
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
        // SH.2.2 — mirrors plans/page.tsx exactly, see its own detailed doc.
        if (daysCommit.status === "authority-changed") {
          handlePullDeferral([...supersededDomains, ...daysDeferralReasons]);
          return;
        }
        const daysCommitStatus = daysCommit.status;
        // SH.2.4.1 — see itemsCommit's own `primaryPersistSucceeded` doc
        // above: derived from `primaryCommitStatus`, not `status`. The
        // explicit `daysCommit.status === "provenance-write-failed"` check
        // further below still defers the pull (fail closed) before
        // syncReady/ownership are ever reached.
        const daysWriteFailed = daysCommit.primaryCommitStatus === null;
        if (daysCommitStatus === "superseded") {
          supersededDomains.push({ domain: "days", reason: "local-edit-superseded" });
        }
        // Codex P2 (SH.2.2 cleanup round) — `effectiveActiveDayId` tracks
        // the day THIS PULL itself just decided is active, independent of
        // React renders: `safeActiveDayIdRef.current` (used further below)
        // is a `useMemo` mirrored into a ref by a plain per-render
        // assignment — it only reflects a NEW active day once the
        // `setActiveDayId` call below has actually triggered a re-render,
        // which cannot have happened yet inside this SAME async callback.
        // Defaults to `activeDayIdRef.current` (also render-derived, but
        // correct whenever the day did NOT change this pull); overridden
        // to the freshly-chosen day the INSTANT this pull decides to
        // switch, so the unconditional planDayItems refresh further below
        // sees the true post-pull day rather than a stale pre-pull one.
        let effectiveActiveDayId = activeDayIdRef.current;
        if (!daysWriteFailed && winningDays.join(",") !== knownDaysRef.current.join(",")) {
          setKnownDays(winningDays);
          // Revalidate activeDayId against the newly winning order: another
          // device may have removed the day this device currently has
          // active (e.g. Remove Day there, synced here). Mirrors the exact
          // same fallback plans/page.tsx already uses locally. Reads
          // activeDayIdRef (not the closure `activeDayId`) since this async
          // callback's closure could otherwise be stale relative to a
          // day-picker switch the user made while the pull was in flight.
          if (!winningDays.includes(activeDayIdRef.current)) {
            const nextActiveDayId = winningDays[0];
            setActiveDayId(nextActiveDayId);
            try {
              localStorage.setItem(activeDayKeyRef.current, nextActiveDayId);
            } catch {}
            effectiveActiveDayId = nextActiveDayId;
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

        // SH.3.2 — dayMeta domain: this page's own independent pull carries
        // it through cloud sync too (a pass-through, mirroring `plans`
        // below — Lightning has no dayMeta editing UI, only Plans does),
        // gated on `!daysWriteFailed` (winningDays is only authoritative
        // once the days write itself durably landed) so pruning dayMeta
        // against it never reconciles against a value that never became
        // authoritative. Pruned via the same pruneOrphanedDayRecord()
        // Plans' own local dayMeta lifecycle already uses, so the "dayMeta
        // entries only belong to valid durable day IDs" invariant holds
        // regardless of which page's pull last touched it.
        let dayMetaWriteFailed = false;
        if (!daysWriteFailed) {
          const prunedDayMeta = pruneOrphanedDayRecord(dayMetaCandidate, winningDays).result;
          const nextDayMetaRaw = JSON.stringify(prunedDayMeta);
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
          if (dayMetaCommit.status === "provenance-write-failed") {
            handlePullDeferral([...supersededDomains, ...dayMetaDeferralReasons]);
            return;
          }
        }

        // SH.3.3 — dayParks domain: this page's own independent pull carries
        // it through cloud sync too (a pass-through, mirroring dayMeta above
        // — Lightning has no dayParks editing UI, only Plans does), gated on
        // `!daysWriteFailed` for the identical reason dayMeta's own gating
        // comment above gives. Pruned via the same pruneOrphanedDayRecord()
        // Plans' own local dayParks lifecycle already uses, so the "dayParks
        // entries only belong to valid durable day IDs" invariant holds
        // regardless of which page's pull last touched it.
        let dayParksWriteFailed = false;
        if (!daysWriteFailed) {
          const prunedDayParks = pruneOrphanedDayRecord(dayParksCandidate, winningDays).result;
          const nextDayParksRaw = JSON.stringify(prunedDayParks);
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
          if (dayParksCommit.status === "provenance-write-failed") {
            handlePullDeferral([...supersededDomains, ...dayParksDeferralReasons]);
            return;
          }
        }
        // SH.2.2 — PARTIAL-APPLY PROVENANCE: commitDomain() above already
        // attempted to record Days' own confirmed-baseline fact or
        // hydration provenance, whichever applies, gated by
        // `daysProvenanceEligible` (computed before the commit). A
        // "provenance-write-failed" outcome must still fail this pull
        // closed here.
        if (daysCommit.status === "provenance-write-failed") {
          handlePullDeferral([...supersededDomains, ...daysDeferralReasons]);
          return;
        }

        // Same-tab writes do not fire a storage event, so refresh
        // planDayItems/allPlanItems explicitly after every pull. Reads
        // fresh from the storage KEY (not from `planner.plans` directly),
        // so this correctly reflects whichever data is actually in storage
        // — the cloud snapshot just written above, the foreign tab's newer
        // edit that write was skipped to protect, or (Codex P1, 10th round)
        // the reconciled B-safe/empty content this pull just wrote on a
        // 204/no-cloud-plans ownership transfer. Unconditional on
        // `planner?.plans` now — gating this UI refresh on cloud's presence
        // let it keep showing a previous identity's stale cross-referenced
        // plan items even after the underlying storage was correctly
        // overwritten. Codex P2 (SH.2.2 cleanup round) — uses
        // `effectiveActiveDayId` (this pull's OWN post-revalidation day),
        // never `safeActiveDayIdRef.current`: that ref only updates on the
        // NEXT render, so — when this SAME pull just removed the
        // previously-active day above — it was still pointing at the OLD,
        // now-invalid day at this exact point in the callback, and this
        // unconditional refresh would silently re-clobber the correct
        // items the revalidation step just computed with stale ones for a
        // day that no longer exists. `safeActiveDayId`/crossDayChecks/
        // dayParks inference (render-time useMemo) pick up the corrected
        // `planDayItems`/`activeDayId`/`knownDays` automatically on the
        // re-render `setActiveDayId`/`setKnownDays`/`setPlanDayItems`
        // above schedule — no further explicit refresh needed here.
        setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, effectiveActiveDayId));
        setAllPlanItems(loadAllPlanItems(plansKeyRef.current));
        // Codex fix — a failed authoritative days[] write (daysWriteFailed)
        // keeps the gate closed exactly like a failed plans-hydration write
        // already does, so a stale locally-persisted order can never be
        // pushed back over the cloud's actual value. Codex P1 fix (7th
        // round) — also requires `primaryPersistSucceeded` (this page's own
        // Lightning items write). Mirrors plans/page.tsx.
        // SH.3.2 — dayMeta's own write failure gates syncReady/ownership
        // transfer identically to days'/plans' own failures, mirroring
        // plans/page.tsx exactly.
        // SH.3.3 — dayParks' own write failure gates identically.
        if (
          hydrationSucceeded &&
          !daysWriteFailed &&
          !dayMetaWriteFailed &&
          !dayParksWriteFailed &&
          primaryPersistSucceeded
        )
          setSyncReady(true);

        // SH.4 Codex P1 fix — "Qualified storage ownership gate." Mirrors
        // plans/page.tsx exactly — see its own detailed doc: the DURABLE
        // TRANSFER BOUNDARY write that used to live here
        // (setLocalContentOwner(pullCtx.profileId, pullCtx.userId), SH.2
        // architecture Codex P1 6th/7th rounds) is removed — this pull
        // operates entirely on the account-qualified key and never touches
        // the legacy slot, so writing this marker unconditionally on every
        // successful qualified pull would wrongly stamp `resolvedUserId` as
        // owning legacy bytes it may never have touched, corrupting a
        // LATER, unrelated account's own first-sign-in adoption decision.
        // No account-qualified ownership marker replaces it.

        // SH.2 architecture (Codex P1, 8th round) — beacon resolution was
        // MOVED to the top of this `.then()`, before winner selection.
        // Mirrors plans/page.tsx exactly — see its own detailed doc.

        // SH.2.2 — PARTIAL-APPLY PROVENANCE (Codex P1 follow-up round):
        // each domain's confirmed-baseline fact was already recorded, per
        // domain, immediately after ITS OWN commit resolved above — see
        // this pull's own doc near `supersededDomains`. No batched
        // end-of-pull commit remains here. Mirrors plans/page.tsx exactly.

        // SH.2.2 — mirrors plans/page.tsx exactly, see its own detailed
        // doc: schedules the ONE replacement pull needed when this pull
        // reached the end of its commit sequence with one or more domains
        // having lost their own commitLocalDomainRaw() CAS to a genuine
        // local edit along the way. No-op when `supersededDomains` is
        // empty (the ordinary, no-conflict pull).
        handlePullDeferral(supersededDomains);
      })
      .catch(() => {
        if (!isPullCurrent()) return;
        // Cloud state is uncertain — keep push gate closed.
      });
    return () => { cancelled = true; };
  // `session` itself is deliberately excluded — mirrors plans/page.tsx
  // exactly, see its own detailed doc. `authenticatedUserId` (Codex P1,
  // 13th round) is included so this effect DOES still re-run on a genuine
  // authenticated-identity change even when `sessionStatus` never leaves
  // "authenticated". `staleRetryTick` (SH.2.1, this round) is included so a
  // stale-response bail-out's own scheduled replacement pull actually runs
  // this effect again — mirrors plans/page.tsx exactly, see its own doc.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionStatus, loaded, authenticatedUserId, staleRetryTick]);

  // SH.2.5.1 Codex P1 follow-up (problem 2) — mirrors plans/page.tsx
  // exactly, see its own detailed doc: a second trigger source for the SAME
  // replacement-pull mechanism above, fed by doPush()'s
  // STALE_OPERATION_REJECTED_EVENT (syncHelper.ts) since that module owns
  // no page lifecycle of its own.
  useEffect(() => {
    function handleStaleOperationRejected(e: Event): void {
      const detail = (e as CustomEvent<StaleOperationRejectedDetail>).detail;
      if (!detail) return;
      if (detail.userId !== activeUserIdRef.current || detail.profileId !== activeProfileIdRef.current) return;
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
  useEffect(() => {
    if (!syncReady || sessionStatus !== "authenticated") return;
    const cleanup = registerUnloadSync();
    return cleanup;
  }, [syncReady, sessionStatus]);

  // Single interval updates "now" every 10 seconds
  useEffect(() => {
    const id = setInterval(() => {
      setNow(nowInMinutes());
    }, 10_000);
    return () => clearInterval(id);
  }, []);

  // Hydrate selectedResort from localStorage on client mount (runs once).
  // If no page-specific stored resort exists, fall back to Settings default.
  // Sets ready=true last so the selector renders with the correct value — no flicker.
  // Note: bootstrapProfiles() has already run in the load effect above, setting resortKeyRef.
  useEffect(() => {
    try {
      const v = localStorage.getItem(resortKeyRef.current);
      if (v === "DLR" || v === "WDW") {
        setSelectedResort(v);
      } else {
        setSelectedResort(getSettingsDefaults().defaultResort);
      }
    } catch {}
    setReady(true);
  }, []);

  // Fetch live wait data for all parks in the selected resort.
  // Shares the same TTL cache as My Plans / Wait Times — no second fetch path.
  useEffect(() => {
    if (!LIVE_ENABLED) return;
    let cancelled = false;
    getWaitDatasetForResort(selectedResort).then(({ data }) => {
      if (!cancelled) setLiveAttractions(data);
    });
    return () => { cancelled = true; };
  }, [selectedResort]);

  // Build a deterministic wait lookup map scoped to selectedResort.
  // Identical pattern to My Plans — resort-scoped, park-aware (no cross-park collisions).
  const waitMap = useMemo(() => {
    const source =
      LIVE_ENABLED && liveAttractions.length > 0 ? liveAttractions : applyMaintainedClosureDisplay(mockAttractionWaits);
    const map = new Map<string, WaitEntry>();
    for (const a of expandVariantWaitRows(source)) {
      if (a.resortId !== selectedResort) continue;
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

  // Park name lookup: canonical normalized name → friendly park label.
  // Built from the same source as waitMap — no extra fetch.
  const parkMap = useMemo(() => {
    const source =
      LIVE_ENABLED && liveAttractions.length > 0 ? liveAttractions : applyMaintainedClosureDisplay(mockAttractionWaits);
    const map = new Map<string, string>();
    for (const a of expandVariantWaitRows(source)) {
      if (a.resortId !== selectedResort) continue;
      map.set(normalizeKey(a.name), PARK_LABELS[a.parkId] ?? a.parkId);
    }
    return map;
  }, [selectedResort, liveAttractions]);

  // Inline edit state — tracks which card is being edited (name + start/end times)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [editingStart, setEditingStart] = useState("");
  const [editingEnd, setEditingEnd] = useState("");
  const [editingStartErr, setEditingStartErr] = useState("");
  const [editingEndErr, setEditingEndErr] = useState("");

  // Canonical attraction names for autocomplete, scoped to selectedResort.
  const suggestions = useMemo(
    () => Array.from(new Set([
      ...Array.from(waitMap.values()).map((v) => v.canonicalName),
      ...getVariantSuggestionNames(selectedResort),
    ])),
    [waitMap, selectedResort]
  );

  // Phase 8.3.2 — Safe display-day resolution using the known planner day model (BUG A fix).
  // Rule: if activeDayId is a valid known planner day, use it exactly — even when zero
  // Lightning items exist for that day. A blank valid day must stay blank.
  // Fallback (stale/invalid activeDayId only): show first Lightning-populated day if
  // one exists; otherwise "day-1". Nothing is persisted or globally mutated here.
  const safeActiveDayId = useMemo(() => {
    if (knownDays.includes(activeDayId)) return activeDayId;
    if (items.length > 0) return items[0].dayId;
    return "day-1";
  }, [activeDayId, knownDays, items]);

  // Phase 8.8 — Listen for storage changes from My Plans (active day, dayParks, dayMeta).
  // Plans page owns writes; Lightning page reads reactively.
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      // Codex finding — a profile rename PULLED while a DIFFERENT tab on
      // this same browser is mounted writes `dwp.profiles` there; the
      // native `storage` event fires in every OTHER tab (never the one that
      // wrote it — see PROFILE_NAME_CHANGED_EVENT's own same-tab doc), so
      // this is the cross-tab half of the same fix, reusing this page's own
      // EXISTING `storage` listener rather than adding a new one.
      if (e.key === PROFILES_LIST_KEY) {
        setActiveProfileName(getActiveProfile().name);
      }
      if (e.key === activeDayKeyRef.current && e.newValue !== null) {
        const newDay = normalizeDayId(e.newValue);
        setActiveDayId(newDay);
        // Reload plan items scoped to the newly active day.
        setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, newDay));
        setAllPlanItems(loadAllPlanItems(plansKeyRef.current));
      }
      if (e.key === daysKeyRef.current) {
        // SH.2 architecture — UI-reactivity only: refresh this tab's
        // displayed knownDays to match what another tab just persisted,
        // purely to avoid a stale display. Conflict resolution no longer
        // depends on this listener at all — the pull effect above always
        // re-reads localStorage fresh and compares it against a stable
        // baseline (pickWinningDays/reconcilePlannerSnapshot in
        // crossDayChecks.ts), so there is nothing here to "protect" a
        // pending pull from; a genuine days[] change and a no-op hydration
        // write are treated identically since both are equally irrelevant
        // to the pull's own independent, storage-event-free comparison.
        //
        // SH.2.1 closing audit fix — reads the days domain's EFFECTIVE
        // DURABLE value (see loadEffectiveDurableDays()'s own doc above),
        // never a raw canonical read: symmetric with the lightningKeyRef
        // branch below (and with plans/page.tsx's own mirrored fix) —
        // knownDays here is display-only on THIS page (Plans owns writes),
        // but a stale canonical read here is still the same missed
        // consumer of the established durable-authority abstraction the
        // closing audit required routing through it.
        const next = loadEffectiveDurableDays(daysKeyRef.current);
        const isGenuineChange = next.join(",") !== knownDaysRef.current.join(",");
        if (isGenuineChange) {
          setKnownDays(next);
        }
      }
      if (e.key === dayParksKeyRef.current) {
        setDayParks(loadDayParks(dayParksKeyRef.current));
      }
      if (e.key === dayMetaKeyRef.current) {
        setDayMeta(loadDayMeta(dayMetaKeyRef.current));
      }
      if (e.key === plansKeyRef.current) {
        // Plans changed — re-infer using current active day. SH.2
        // architecture — UI-reactivity only, same rationale as the
        // daysKeyRef branch above: the pull effect's own fresh read plus
        // baseline comparison is what actually protects against a stale
        // cloud overwrite, not this listener.
        setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, safeActiveDayIdRef.current));
        setAllPlanItems(loadAllPlanItems(plansKeyRef.current));
      }
      // Phase 11.0 review fix — reconcile this page's own Lightning items when
      // another tab (e.g. My Plans doing Remove Day) writes the active profile's
      // Lightning storage key directly. Without this, a stale tab's in-memory
      // `items` still holds the removed day's entries, and the very next local
      // edit here would persist that stale array — resurrecting entries Remove
      // Day already deleted. This only ever fires for writes from OTHER tabs
      // (the tab that wrote the key never receives its own 'storage' event), so
      // it cannot clobber an in-progress edit made in this tab. SH.2
      // architecture — no ref-marking needed: the pull effect's own fresh
      // read of this same key at resolution time already reflects whatever
      // was just reloaded here, compared against the stable itemsBaselineRef.
      //
      // SH.2.1 closing audit fix (Codex finding) — reads the Lightning
      // domain's EFFECTIVE DURABLE value (see
      // loadEffectiveDurableLightningItems()'s own doc above), never a raw
      // canonical read: `items` is this page's
      // authoritative React state and has its OWN auto-persist effect
      // (saveToStorage(items, ...) on every items change), so adopting a
      // stale canonical value here would get republished as a BRAND-NEW
      // edit fact on the very next render — permanently retiring whatever
      // genuinely newer edit fact was surviving. This is the exact
      // stale-canonical-outranks-a-durable-fact shape every other SH.2.1
      // round has closed, left open at this one remaining consumer.
      if (e.key === lightningKeyRef.current) {
        // SH.4.1a Codex P1 follow-up — this reloads a value ANOTHER tab just
        // wrote (this tab's own writes never trigger a 'storage' event); it
        // is a resync, not this tab's own user edit. See
        // pendingNonUserItemsPersistRef's own doc above.
        pendingNonUserItemsPersistRef.current = true;
        setItems(loadEffectiveDurableLightningItems(lightningKeyRef.current));
      }
      // SH.2 architecture — no confirmed-snapshot listener here (removed —
      // obsolete under the pull-start-baseline model). Each pull captures
      // its own causal baseline fresh, once, at pull start (see
      // buildPreFetchPullBaseline()) — a live cross-tab listener
      // that could update an in-use baseline mid-pull is exactly the
      // mechanism Codex P1 #2 flagged.
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Keep safeActiveDayIdRef in sync so the storage handler can read it without
  // capturing a stale closure.
  safeActiveDayIdRef.current = safeActiveDayId;

  // Phase 8.8 — Resolved park for the active day, matching My Plans resolution order:
  //   1. Manual override (dayParks entry) that matches selectedResort → Manual mode
  //      (same resort guard as My Plans: PARK_TO_RESORT[override] === selectedResort)
  //   2. Infer from plan items for this day via inferPlansContext → Auto mode
  //   3. null → Auto mode, "no park set yet"
  const { resolvedDayPark, dayParkMode } = useMemo<{
    resolvedDayPark: string | null;
    dayParkMode: "Manual" | "Auto";
  }>(() => {
    const override = dayParks[safeActiveDayId];
    if (override && PARK_TO_RESORT[override] === selectedResort) {
      return { resolvedDayPark: override, dayParkMode: "Manual" };
    }
    const inferred = inferPlansContext(
      planDayItems.map((it, i) => ({ id: String(i), name: it.name, timeLabel: "" }))
    );
    if (inferred.park) {
      return { resolvedDayPark: inferred.park, dayParkMode: "Auto" };
    }
    return { resolvedDayPark: null, dayParkMode: "Auto" };
  }, [dayParks, safeActiveDayId, planDayItems, selectedResort]);

  // Resort to use for mismatch lookups: prefer the resort of the resolved day park
  // so that MK-day + DLR overlay still resolves MK attractions correctly.
  const mismatchResort: ResortId =
    (resolvedDayPark ? (PARK_TO_RESORT[resolvedDayPark] ?? null) : null) ?? selectedResort;

  // Codex P2 — the day's ACTUAL resort context for canonical identity/
  // lifecycle/refurbishment metadata, independent of the selectedResort
  // wait-overlay toggle. Same precedence as My Plans's own
  // resolveDayContextResort() (plans/page.tsx), extended with a Lightning-
  // reservation inference step for a Lightning-only day:
  //   1. explicit manual park override (whatever resort it belongs to) —
  //      authoritative.
  //   2. resort inferred from the day's My Plans items (via
  //      inferPlansContext) — authoritative whenever it yields a signal.
  //   3. resort inferred from the day's own Lightning reservations (same
  //      inferPlansContext helper) — only reached when the day has no
  //      manual override AND no My Plans items/signal, so a Lightning-only
  //      day (e.g. a lone WDW-only DINOSAUR reservation, no My Plans items
  //      for that day at all) still establishes its real resort instead of
  //      falling through to whatever the wait-overlay toggle happens to be
  //      set to.
  //   4. selectedResort — final no-signal fallback only (same "no park set
  //      yet" case mismatchResort already used, unchanged).
  //
  // Deliberately NOT mismatchResort: that value's manual-override branch
  // requires `PARK_TO_RESORT[override] === selectedResort` (see its own
  // comment above) because mismatchResort exists only to drive the add/
  // edit-form park-mismatch warning against whichever resort's attractions
  // are currently on screen. Reusing it for identity meant a day manually
  // set to a WDW park silently lost that override — and fell back to
  // whatever selectedResort was — the instant the wait-overlay toggle was
  // switched to DLR.
  const identityResort: ResortId = useMemo(() => {
    const override = dayParks[safeActiveDayId];
    const overrideResort = override ? PARK_TO_RESORT[override] : undefined;
    if (overrideResort) return overrideResort;

    const plansInferred = inferPlansContext(
      planDayItems.map((it, i) => ({ id: String(i), name: it.name, timeLabel: "" }))
    );
    if (plansInferred.resort) return plansInferred.resort;

    const dayLightningItems = items.filter((it) => it.dayId === safeActiveDayId);
    const lightningInferred = inferPlansContext(
      dayLightningItems.map((it, i) => ({ id: String(i), name: it.name, timeLabel: "" }))
    );
    if (lightningInferred.resort) return lightningInferred.resort;

    return selectedResort;
  }, [dayParks, safeActiveDayId, planDayItems, items, selectedResort]);

  // Phase 8.8 — Build wait and park-id maps scoped to mismatchResort.
  // Scoping to one resort eliminates same-name cross-resort collisions (e.g. Space Mountain
  // exists in both DLR and WDW with different parks) and ensures lookupWait receives entries
  // from the resort the day actually belongs to, not the Lightning overlay resort.
  const { mismatchWaitMap, mismatchParkIdMap } = useMemo(() => {
    const source =
      LIVE_ENABLED && liveAttractions.length > 0 ? liveAttractions : applyMaintainedClosureDisplay(mockAttractionWaits);
    const wMap = new Map<string, WaitEntry>();
    const pMap = new Map<string, string>();
    for (const a of expandVariantWaitRows(source)) {
      if (a.resortId !== mismatchResort) continue;
      wMap.set(normalizeKey(a.name), {
        status: a.status,
        waitMins: a.waitMins,
        canonicalName: a.name,
      });
      pMap.set(normalizeKey(a.name), a.parkId as string);
    }
    return { mismatchWaitMap: wMap, mismatchParkIdMap: pMap };
  }, [mismatchResort, liveAttractions]);

  // Phase 8.8 — Mismatch warning for add form.
  // Shown whenever the resolved day park (manual or auto-inferred) differs from the
  // attraction's park. No resolved park → no warning.
  const addFormMismatchWarning = useMemo<string | null>(() => {
    if (!resolvedDayPark || !rideName.trim()) return null;
    const aliases = mismatchResort === "DLR" ? ALIASES_DLR : ALIASES_WDW;
    const waitEntry = lookupWait(rideName.trim(), mismatchWaitMap, aliases);
    const attractionPark = resolveMismatchAttractionPark(rideName.trim(), mismatchResort, waitEntry, mismatchParkIdMap);
    if (!attractionPark || attractionPark === resolvedDayPark) return null;
    const attractionParkLabel = PARK_LABELS[attractionPark as ParkId] ?? attractionPark;
    const dayParkLabel = PARK_LABELS[resolvedDayPark as ParkId] ?? resolvedDayPark;
    return `This attraction is in ${attractionParkLabel}, but this day is currently set to ${dayParkLabel}.`;
  }, [resolvedDayPark, mismatchResort, rideName, mismatchWaitMap, mismatchParkIdMap]);

  // Phase 8.8 — Mismatch warning for inline edit form.
  const editMismatchWarning = useMemo<string | null>(() => {
    if (!resolvedDayPark || !editingName.trim()) return null;
    const aliases = mismatchResort === "DLR" ? ALIASES_DLR : ALIASES_WDW;
    const waitEntry = lookupWait(editingName.trim(), mismatchWaitMap, aliases);
    const attractionPark = resolveMismatchAttractionPark(editingName.trim(), mismatchResort, waitEntry, mismatchParkIdMap);
    if (!attractionPark || attractionPark === resolvedDayPark) return null;
    const attractionParkLabel = PARK_LABELS[attractionPark as ParkId] ?? attractionPark;
    const dayParkLabel = PARK_LABELS[resolvedDayPark as ParkId] ?? resolvedDayPark;
    return `This attraction is in ${attractionParkLabel}, but this day is currently set to ${dayParkLabel}.`;
  }, [resolvedDayPark, mismatchResort, editingName, mismatchWaitMap, mismatchParkIdMap]);

  // Phase 8.3 — Items visible in the active day (display-only; storage unchanged).
  // All items are stored together; this view is scoped to the current day.
  const displayedItems = useMemo(
    () => items.filter((it) => it.dayId === safeActiveDayId),
    [items, safeActiveDayId]
  );

  // Compute time conflict sets from current day's items only (Phase 8.3),
  // substituting live edit values for the item currently being edited
  // so warnings update on every keystroke.
  const { invalidIds: llInvalidIds, overlapCountById: llOverlapCountById } = useMemo(() => {
    const conflictInput = displayedItems.map((item) => {
      if (item.id === editingId) {
        // Use live editing values when valid; fall back to stored values otherwise.
        const liveStart = normalizeTimeInput(editingStart) || item.startTime;
        const rawEnd = editingEnd.trim()
          ? (normalizeTimeInput(editingEnd) ?? item.endTime)
          : item.endTime;
        return { id: item.id, start: liveStart, end: rawEnd || undefined };
      }
      return { id: item.id, start: item.startTime, end: item.endTime || undefined };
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
  }, [displayedItems, editingId, editingStart, editingEnd]);

  // Phase 9.4 — Lightning Lane cross-day awareness, reusing the exact same
  // identity resolution, duplicate grouping, and overlap-test semantics as My
  // Plans' crossDayChecks (now shared via computeCrossDayChecks) instead of a
  // separate, narrower reimplementation. detectTimeConflicts silently drops any
  // item lacking a valid end time from overlap consideration, which is what
  // previously caused point-time-plan-vs-Lightning-window conflicts to be missed.
  const crossDayChecks = useMemo(() => {
    // Codex P2 — ignore Lightning entries whose dayId no longer exists in
    // knownDays (e.g. a deleted planner day) before building the by-day map.
    const knownDaySet = new Set(knownDays);
    const llItemsByDay = new Map<string, Array<{ name: string; startTime: string; endTime: string }>>();
    for (const it of items) {
      if (!knownDaySet.has(it.dayId)) continue;
      const bucket = llItemsByDay.get(it.dayId) ?? [];
      bucket.push({ name: it.name, startTime: it.startTime, endTime: it.endTime });
      llItemsByDay.set(it.dayId, bucket);
    }
    const planItemsWithIds = allPlanItems.map((it, i) => ({
      id: `p${i}`,
      name: it.name,
      dayId: it.dayId,
      timeLabel: it.timeLabel ?? "",
    }));
    return computeCrossDayChecks(planItemsWithIds, llItemsByDay, knownDays, dayParks);
  }, [items, allPlanItems, knownDays, dayParks]);

  // Lightning-vs-Plan conflicts for the active day only (same scope as before).
  const activeDayLightningConflicts = useMemo(
    () => crossDayChecks.lightningPlanConflicts.filter((c) => c.planDayId === safeActiveDayId),
    [crossDayChecks, safeActiveDayId]
  );

  // "Lightning Lane on Multiple Days" — same attraction booked via Lightning
  // on 2+ distinct days. Filtered to groups that include the active day, with
  // the active day emphasized, mirroring My Plans' active-day filtering.
  const activeDayLightningDuplicates = useMemo(
    () =>
      crossDayChecks.lightningDuplicates.filter((dup) =>
        dup.parkSections.some((sec) => sec.dayIds.includes(safeActiveDayId))
      ),
    [crossDayChecks, safeActiveDayId]
  );

  function handleStartEdit(item: LightningItem) {
    setEditingId(item.id);
    setEditingName(item.name);
    // Prefill times in 12h format for friendly editing (stored as 24h, displayed as 12h)
    setEditingStart(item.startTime ? formatSingleTime(item.startTime) : "");
    setEditingEnd(item.endTime ? formatSingleTime(item.endTime) : "");
    setEditingStartErr("");
    setEditingEndErr("");
  }

  function handleSaveEdit() {
    if (!editingId || !editingName.trim()) return;
    const normStart = normalizeTimeInput(editingStart);
    if (!normStart) {
      setEditingStartErr("Invalid time. Try: 3pm, 3:30 PM, 15:30, or 1530");
      return;
    }
    const normEnd = editingEnd.trim() ? normalizeTimeInput(editingEnd) : "";
    if (normEnd === null) {
      setEditingEndErr("Invalid time. Try: 4pm, 4:30 PM, 16:30, or 1630");
      return;
    }
    setItems((prev) =>
      prev.map((it) =>
        it.id === editingId
          ? { ...it, name: editingName.trim(), startTime: normStart, endTime: normEnd }
          : it
      )
    );
    setEditingId(null);
    setEditingName("");
    setEditingStart("");
    setEditingEnd("");
    setEditingStartErr("");
    setEditingEndErr("");
  }

  function handleCancelEdit() {
    setEditingId(null);
    setEditingName("");
    setEditingStart("");
    setEditingEnd("");
    setEditingStartErr("");
    setEditingEndErr("");
  }

  // Derived form validity
  const nameValid = rideName.trim().length > 0;
  const startNorm = normalizeTimeInput(startRaw);
  const endNorm = normalizeTimeInput(endRaw);
  const startValid = startNorm !== null && startNorm !== "";
  const endFieldEmpty = endRaw.trim() === "";
  const endValid = endFieldEmpty || (endNorm !== null && endNorm !== "");
  const formValid = nameValid && startValid && endValid && !startError && !endError;

  function handleAdd() {
    const s = normalizeTimeInput(startRaw);
    if (!s) {
      setStartError("Invalid time. Try: 3pm, 3:30 PM, 15:30, or 1530");
      return;
    }

    let e = "";
    if (!endFieldEmpty) {
      const en = normalizeTimeInput(endRaw);
      if (!en) {
        setEndError("Invalid time. Try: 4pm, 4:30 PM, 16:30, or 1630");
        return;
      }
      e = en;
    }

    const newItem: LightningItem = {
      id: makeId(),
      name: rideName.trim(),
      startTime: s,
      endTime: e,
      dayId: safeActiveDayId, // Phase 8.3.2 — creation day === displayed day (BUG B fix)
    };

    setItems((prev) => [...prev, newItem]);
    setRideName("");
    setStartRaw("");
    setEndRaw("");
    setStartError("");
    setEndError("");
  }

  function handleRemove(id: string) {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }

  // Phase 9.4 — Day picker write path. Writes the same per-profile activeDayId
  // key that My Plans owns, so switching days here stays in sync with My Plans
  // (same-tab writes don't fire 'storage', so planDayItems is refreshed inline).
  function handleSelectDay(dayId: string) {
    const normalized = normalizeDayId(dayId);
    try {
      localStorage.setItem(activeDayKeyRef.current, normalized);
    } catch {}
    setActiveDayId(normalized);
    setPlanDayItems(loadPlanItemsForDay(plansKeyRef.current, normalized));
  }

  // Phase 8.9.2 — removes all Lightning entries for the captured target day only.
  // Uses setItems() so the existing persist + scheduleSync effects fire normally.
  function handleClearDayLightning() {
    const target = clearDayLightningTarget;
    if (!target) return;
    setItems((prev) => {
      if (!prev.some((item) => item.dayId === target)) return prev;
      return prev.filter((item) => item.dayId !== target);
    });
    setClearDayLightningTarget(null);
  }

  function handleStartBlur() {
    if (!startRaw.trim()) {
      setStartError("");
      return;
    }
    if (normalizeTimeInput(startRaw) === null) {
      setStartError("Invalid time. Try: 10am, 10:30 AM, 10:30, or 1030");
    } else {
      setStartError("");
    }
  }

  function handleEndBlur() {
    if (!endRaw.trim()) {
      setEndError("");
      return;
    }
    if (normalizeTimeInput(endRaw) === null) {
      setEndError("Invalid time. Try: 11am, 11:30 AM, 11:30, or 1130");
    } else {
      setEndError("");
    }
  }

  // SH.4.1a — ACCOUNT-AWARE LOCAL CONTENT OWNERSHIP RENDER GATE. Mirrors
  // plans/page.tsx's own gate exactly, placed after every hook above — see
  // its detailed doc there for the full rationale, including why
  // `items`/`days`/`dayMeta`/`dayParks` React state is deliberately left
  // completely untouched (this page's own persist effect at line ~1287
  // would otherwise immediately overwrite this profile's actual stored
  // bytes with an empty value).
  //
  // SH.4 Lightning slice — "Session-loading protection." Mirrors
  // plans/page.tsx's own SH.4.1 Plans-migration Codex P1 fix exactly, see
  // its detailed doc there for the full rationale: `localContentWithheld`
  // alone only reflects a KNOWN-foreign verdict, computed by the
  // auth-transition effect's "authenticated" branch — which never runs at
  // all while `sessionStatus === "loading"`, so this gate previously stayed
  // open (whatever it was on the prior render) for the entire loading
  // window. Routed through evaluateLocalContentWithheld() (syncHelper.ts,
  // the SAME shared pure function Plans already uses) so an unresolved
  // session ALSO withholds outright, closing the session-loading exposure
  // this page previously carried on its own edit/content controls.
  if (evaluateLocalContentWithheld(sessionStatus === "loading", localContentWithheld)) {
    return (
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "2rem 1rem", textAlign: "center" }}>
        <p>Verifying your account&rsquo;s saved data for this profile&hellip;</p>
        <p style={{ color: "var(--text-muted)", fontSize: "0.9rem" }}>This only takes a moment.</p>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 560, margin: "0 auto" }}>
      <div className="lightning-header">
        <h1 className="title" style={{ margin: 0 }}>Lightning Lane</h1>
        <div className="lightning-header-actions">
          {activeProfileName && (
            <span style={{ fontSize: "12px", color: "var(--text-faint)" }}>Profile: {activeProfileName}</span>
          )}
          <button
            style={{
              background: "var(--surface)",
              color: "var(--status-danger)",
              border: "1px solid var(--status-danger-border)",
              borderRadius: 8,
              fontSize: "0.85rem",
              fontWeight: 600,
              padding: "0.4rem 0.75rem",
              cursor: displayedItems.length === 0 ? "not-allowed" : "pointer",
              whiteSpace: "nowrap",
              opacity: displayedItems.length === 0 ? 0.3 : 1,
            }}
            disabled={displayedItems.length === 0}
            onClick={() => setClearDayLightningTarget(safeActiveDayId)}
            title="Clear Lightning selections from this day only. Plans are preserved."
          >
            Clear Day Lightning
          </button>
        </div>
      </div>
      <style jsx>{`
        .lightning-header {
          display: flex;
          align-items: baseline;
          justify-content: space-between;
          margin-bottom: 1rem;
        }
        .lightning-header-actions {
          display: flex;
          align-items: center;
          gap: 0.5rem;
        }
        @media (max-width: 480px) {
          .lightning-header {
            flex-direction: column;
            align-items: stretch;
            gap: 0.5rem;
          }
          .lightning-header-actions {
            flex-wrap: wrap;
          }
        }
      `}</style>

      {/* Phase 8.9.2 — Clear Day Lightning confirmation (target captured at click time) */}
      {clearDayLightningTarget !== null && (
        <div style={{ marginBottom: "1rem", padding: "0.6rem 1rem", background: "var(--danger-bg)", border: "1px solid var(--status-danger-border)", borderRadius: 8, display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
          <span style={{ fontSize: "0.9rem", color: "var(--danger-fg)", flex: "1 1 auto", minWidth: 0 }}>
            {`Clear all Lightning selections from ${dayContextLabel(clearDayLightningTarget, dayMeta, knownDays)}?`}
          </span>
          <button
            style={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 6, padding: "0.3rem 0.75rem", cursor: "pointer", fontSize: "0.85rem", whiteSpace: "nowrap" }}
            onClick={() => setClearDayLightningTarget(null)}
          >
            Cancel
          </button>
          <button
            style={{ background: "var(--danger-solid-bg)", color: "#fff", border: "none", borderRadius: 6, padding: "0.3rem 0.75rem", cursor: "pointer", fontSize: "0.85rem", fontWeight: 600, whiteSpace: "nowrap" }}
            onClick={handleClearDayLightning}
          >
            Yes, clear
          </button>
        </div>
      )}

      {/* Phase 9.4 — Day Picker, shared with My Plans via the same active-day
          storage key. Switching days here updates the same per-profile
          activeDayId used by My Plans, so both pages stay in sync. */}
      {loaded && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", marginBottom: "0.75rem" }}>
          {knownDays.map((dayId) => {
            const isActive = safeActiveDayId === dayId;
            return (
              <button
                key={dayId}
                aria-pressed={isActive}
                onClick={() => handleSelectDay(dayId)}
                style={{
                  background: isActive ? "var(--control-selected-bg)" : "var(--surface-subtle)",
                  color: isActive ? "#fff" : "var(--text)",
                  border: `1px solid ${isActive ? "var(--control-selected-bg)" : "var(--border)"}`,
                  borderRadius: 8,
                  fontSize: "0.85rem",
                  fontWeight: 600,
                  padding: "0.4rem 0.75rem",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {dayContextLabel(dayId, dayMeta, knownDays)}
              </button>
            );
          })}
        </div>
      )}

      {/* ── Phase 8.8: Active Day Context Banner ── */}
      {loaded && (
        <div
          style={{
            background: "var(--info-bg)",
            border: "1px solid var(--info-border)",
            borderRadius: 10,
            padding: "0.6rem 1rem",
            marginBottom: "1rem",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "0.5rem",
          }}
        >
          <div>
            <div style={{ fontSize: "0.85rem", fontWeight: 700, color: "var(--info-fg-strong)", lineHeight: 1.3 }}>
              {dayContextLabel(safeActiveDayId, dayMeta, knownDays)}
            </div>
            {resolvedDayPark ? (
              <div style={{ fontSize: "0.78rem", color: "var(--info-accent)", marginTop: 1 }}>
                {PARK_LABELS[resolvedDayPark as ParkId] ?? resolvedDayPark}{" "}
                <span style={{ color: "var(--info-fg-soft)" }}>({dayParkMode})</span>
              </div>
            ) : (
              <div style={{ fontSize: "0.78rem", color: "var(--info-fg-soft)", marginTop: 1 }}>
                Auto — no park set yet
              </div>
            )}
          </div>
        </div>
      )}

      {/* Phase 9.4 — Lightning Lane on Multiple Days: same attraction booked via
          Lightning on 2+ distinct days. Uses the same duplicate detection /
          canonical matching as My Plans' cross-day checks; hidden when empty.
          The active day is emphasized the same way My Plans does it. */}
      {loaded && activeDayLightningDuplicates.length > 0 && (
        <div
          style={{
            marginBottom: "1rem",
            padding: "0.75rem 1rem",
            background: "var(--warning-bg)",
            border: "1px solid var(--warning-border)",
            borderRadius: 8,
          }}
        >
          <div style={{ fontSize: "0.75rem", fontWeight: 600, color: "var(--warning-fg-strong)", textTransform: "uppercase", letterSpacing: "0.04em", marginTop: "0.4rem", marginBottom: "0.2rem" }}>
            Lightning Lane on Multiple Days
          </div>
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {activeDayLightningDuplicates.map((dup, i) => (
              <li
                key={dup.identityKey}
                style={{
                  fontSize: "0.8rem",
                  color: "var(--warning-fg)",
                  padding: "0.25rem 0",
                  borderTop: i === 0 ? "none" : "1px solid var(--warning-border-soft)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.1rem",
                }}
              >
                <span style={{ fontWeight: 500 }}>{dup.displayName}</span>
                {dup.parkSections.map((sec) => (
                  <span key={sec.parkLabel} style={{ color: "var(--warning-fg)" }}>
                    {sec.parkLabel}:{" "}
                    {sec.dayIds.map((d, di) => (
                      <span key={d}>
                        {di > 0 && ", "}
                        {d === safeActiveDayId ? (
                          <strong>Current: {dayContextLabel(d, dayMeta, knownDays)}</strong>
                        ) : (
                          dayContextLabel(d, dayMeta, knownDays)
                        )}
                      </span>
                    ))}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Phase 9.4 — Lightning Lane conflicts for the active day. Mirrors the
          "Lightning Lane conflicts" section on My Plans; hidden when empty.
          Cross-day duplicate warnings are shown separately above. */}
      {loaded && activeDayLightningConflicts.length > 0 && (
        <div
          style={{
            marginBottom: "1rem",
            padding: "0.75rem 1rem",
            background: "var(--warning-bg)",
            border: "1px solid var(--warning-border)",
            borderRadius: 8,
          }}
        >
          <div style={{ fontSize: "0.75rem", fontWeight: 600, color: "var(--warning-fg-strong)", textTransform: "uppercase", letterSpacing: "0.04em", marginTop: "0.4rem", marginBottom: "0.2rem" }}>
            Lightning Lane conflicts
          </div>
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {activeDayLightningConflicts.map((c, i) => (
              <li
                key={c.id}
                style={{
                  fontSize: "0.8rem",
                  color: "var(--warning-fg)",
                  padding: "0.25rem 0",
                  borderTop: i === 0 ? "none" : "1px solid var(--warning-border-soft)",
                }}
              >
                <span style={{ fontWeight: 500 }}>{c.attractionName}</span>
                <span style={{ color: "var(--warning-fg)" }}>
                  {" "}
                  — Plan {formatTimeLabel(c.planTime)} · Lightning {formatTimeLabel(c.lightningTime)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── Add Form ── */}
      <div
        style={{
          background: "var(--surface)",
          borderRadius: 12,
          padding: "1.25rem",
          marginBottom: "1.5rem",
          boxShadow: "0 1px 4px rgba(0,0,0,0.1)",
        }}
      >
        <h2
          style={{
            fontSize: "1.05rem",
            fontWeight: 600,
            marginBottom: "1rem",
            color: "var(--text-title)",
          }}
        >
          Add Reservation
        </h2>

        {/* Ride Name */}
        <div style={{ marginBottom: "0.875rem" }}>
          <label style={labelStyle}>
            Ride name <span style={{ color: "var(--status-danger)" }}>*</span>
          </label>
          <AttractionSuggestInput
            value={rideName}
            onChange={setRideName}
            suggestions={suggestions}
            placeholder="e.g. Space Mountain"
            inputStyle={inputStyle()}
            onKeyDown={(e) => { if (e.key === "Enter" && formValid) handleAdd(); }}
          />
        </div>

        {/* Phase 8.8 — Park mismatch warning (informational only, does not block save) */}
        {addFormMismatchWarning && (
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "0.4rem",
              background: "var(--warning-bg)",
              border: "1px solid var(--warning-border)",
              borderRadius: 8,
              padding: "0.5rem 0.75rem",
              marginBottom: "0.875rem",
              fontSize: "0.8rem",
              color: "var(--warning-fg)",
            }}
          >
            <span style={{ flexShrink: 0 }}>⚠</span>
            <span>{addFormMismatchWarning}</span>
          </div>
        )}

        {/* Start Time */}
        <div style={{ marginBottom: "0.875rem" }}>
          <label style={labelStyle}>
            Return window start <span style={{ color: "var(--status-danger)" }}>*</span>
          </label>
          <input
            type="text"
            value={startRaw}
            onChange={(e) => {
              setStartRaw(e.target.value);
              setStartError("");
            }}
            onBlur={handleStartBlur}
            onKeyDown={(e) => { if (e.key === "Enter" && formValid) handleAdd(); }}
            placeholder="e.g. 3pm, 3:30 PM, 15:30"
            style={inputStyle(!!startError)}
          />
          {startError && <p style={errorStyle}>{startError}</p>}
        </div>

        {/* End Time (optional) */}
        <div style={{ marginBottom: "1.25rem" }}>
          <label style={labelStyle}>
            Return window end{" "}
            <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>(optional)</span>
          </label>
          <input
            type="text"
            value={endRaw}
            onChange={(e) => {
              setEndRaw(e.target.value);
              setEndError("");
            }}
            onBlur={handleEndBlur}
            onKeyDown={(e) => { if (e.key === "Enter" && formValid) handleAdd(); }}
            placeholder="e.g. 4pm, 4:30 PM, 16:30"
            style={inputStyle(!!endError)}
          />
          {endError && <p style={errorStyle}>{endError}</p>}
        </div>

        <button
          onClick={handleAdd}
          disabled={!formValid}
          style={{
            width: "100%",
            padding: "0.875rem",
            fontSize: "1rem",
            fontWeight: 600,
            borderRadius: 8,
            border: "none",
            background: formValid ? "var(--btn-primary-bg)" : "var(--border-disabled)",
            color: formValid ? "#fff" : "var(--text-disabled)",
            cursor: formValid ? "pointer" : "not-allowed",
            minHeight: 48,
            transition: "background 0.15s",
          }}
        >
          Add Reservation
        </button>
      </div>

      {/* ── Resort Toggle — scopes live wait overlay to selected resort.
          Gated by ready to prevent a DLR→WDW flip when WDW is stored. ── */}
      {ready ? (
        <div style={{ display: "flex", gap: 8, marginBottom: "0.5rem" }}>
          {(Object.keys(RESORT_LABELS) as ResortId[]).map((resortId) => (
            <button
              key={resortId}
              onClick={() => {
                setSelectedResort(resortId);
                try { localStorage.setItem(resortKeyRef.current, resortId); } catch {}
              }}
              style={{
                flex: "1 1 0%",
                padding: "8px 6px",
                borderRadius: 8,
                border: `1px solid ${selectedResort === resortId ? "var(--control-selected-bg)" : "var(--border)"}`,
                cursor: "pointer",
                fontWeight: 600,
                fontSize: 13,
                lineHeight: 1.2,
                textAlign: "center",
                backgroundColor: selectedResort === resortId ? "var(--control-selected-bg)" : "var(--surface-subtle)",
                color: selectedResort === resortId ? "#fff" : "var(--text)",
                minHeight: 36,
              }}
            >
              {RESORT_LABELS[resortId]}
            </button>
          ))}
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, marginBottom: "0.5rem" }}>
          <div style={{ flex: "1 1 0%", height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
          <div style={{ flex: "1 1 0%", height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
        </div>
      )}
      <p style={{ fontSize: "0.7rem", color: "var(--text-faint)", marginBottom: "0.75rem" }}>
        Wait overlay: {selectedResort}
      </p>

      {/* ── Reservation List ── */}
      {!loaded ? null : displayedItems.length === 0 ? (
        <p
          style={{
            color: "var(--text-faint)",
            textAlign: "center",
            padding: "2.5rem 1rem",
            fontSize: "0.95rem",
          }}
        >
          No reservations yet. Add one above.
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          {sortedItems(displayedItems, now).map((item) => {
            const bucket = getBucket(item, now);
            const aliases = selectedResort === "DLR" ? ALIASES_DLR : ALIASES_WDW;
            const waitEntry = lookupWait(item.name, waitMap, aliases);
            const parkLabel = waitEntry
              ? (parkMap.get(normalizeKey(waitEntry.canonicalName)) ?? null)
              : null;
            // Canonical lifecycle/refurbishment — same shared contracts and
            // presentation logic as My Plans (plannerWarnings.ts), resolved
            // against identityResort (the day's actual resort context,
            // independent of the selectedResort wait-overlay toggle — see
            // identityResort's own comment for why this must not be
            // mismatchResort).
            const attractionMeta = getPlannerItemMetadata(item.name, "attraction", identityResort);
            const refurbishment = resolveRefurbishmentLine(
              attractionMeta.canonicalName,
              attractionMeta.parkId,
              dayMeta[item.dayId]?.date
            );
            return (
              <ReservationCard
                key={item.id}
                item={item}
                bucket={bucket}
                now={now}
                onRemove={() => handleRemove(item.id)}
                waitEntry={waitEntry}
                parkLabel={parkLabel}
                isLegacy={attractionMeta.lifecycle === "legacy"}
                refurbishment={refurbishment}
                isEditing={editingId === item.id}
                editingName={editingName}
                editingStart={editingStart}
                editingEnd={editingEnd}
                editingStartErr={editingStartErr}
                editingEndErr={editingEndErr}
                onEditNameChange={setEditingName}
                onEditStartChange={(v) => { setEditingStart(v); setEditingStartErr(""); }}
                onEditEndChange={(v) => { setEditingEnd(v); setEditingEndErr(""); }}
                onEdit={() => handleStartEdit(item)}
                onEditSave={handleSaveEdit}
                onEditCancel={handleCancelEdit}
                suggestions={suggestions}
                isInvalid={llInvalidIds.has(item.id)}
                overlapCount={llOverlapCountById[item.id] ?? 0}
                editMismatchWarning={editingId === item.id ? editMismatchWarning : null}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

// ===== RESERVATION CARD =====

function ReservationCard({
  item,
  bucket,
  now,
  onRemove,
  waitEntry,
  parkLabel,
  isLegacy,
  refurbishment,
  isEditing,
  editingName,
  editingStart,
  editingEnd,
  editingStartErr,
  editingEndErr,
  onEditNameChange,
  onEditStartChange,
  onEditEndChange,
  onEdit,
  onEditSave,
  onEditCancel,
  suggestions,
  isInvalid,
  overlapCount,
  editMismatchWarning,
}: {
  item: LightningItem;
  bucket: Bucket;
  now: number;
  onRemove: () => void;
  waitEntry: WaitEntry | null;
  parkLabel: string | null;
  isLegacy: boolean;
  refurbishment: RefurbishmentLine | undefined;
  isEditing: boolean;
  editingName: string;
  editingStart: string;
  editingEnd: string;
  editingStartErr: string;
  editingEndErr: string;
  onEditNameChange: (v: string) => void;
  onEditStartChange: (v: string) => void;
  onEditEndChange: (v: string) => void;
  onEdit: () => void;
  onEditSave: () => void;
  onEditCancel: () => void;
  suggestions: string[];
  isInvalid: boolean;
  overlapCount: number;
  editMismatchWarning: string | null;
}) {
  const showCountdown = bucket === "soon" || bucket === "upcoming";
  const countdown = showCountdown ? formatCountdown(item, now) : "";

  // Compute live wait badge — same logic as My Plans (getWaitBadgeProps).
  // Status overrides minutes: Down/Closed show status label, operating shows "X min".
  const liveBadge = (() => {
    if (!waitEntry) return null;
    return getWaitBadgeProps({ status: waitEntry.status, waitMins: waitEntry.waitMins, refurbishment: waitEntry.refurbishment });
  })();

  const borderColor =
    bucket === "now"
      ? "var(--success-solid-bg)"
      : bucket === "soon"
      ? "var(--status-warning)"
      : bucket === "upcoming"
      ? "var(--status-info)"
      : "var(--border)";

  const countdownColor = bucket === "soon" ? "var(--status-warning)" : "var(--status-info)";

  return (
    <div
      style={{
        background: bucket === "expired" ? "var(--surface-subtle)" : "var(--surface)",
        borderRadius: 12,
        padding: "1rem 1.25rem",
        boxShadow: "0 1px 4px rgba(0,0,0,0.08)",
        opacity: bucket === "expired" ? 0.7 : 1,
        borderLeft: `${bucket === "soon" ? 6 : 4}px solid ${borderColor}`,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "0.75rem",
        }}
      >
        {/* Left: ride info + status */}
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* Ride name + live wait badge — or inline edit panel */}
          {isEditing ? (
            <div style={{ marginBottom: "0.5rem" }}>
              {/* Attraction name */}
              <AttractionSuggestInput
                value={editingName}
                onChange={onEditNameChange}
                suggestions={suggestions}
                placeholder="Ride name"
                inputStyle={{
                  width: "100%",
                  padding: "0.5rem 0.65rem",
                  fontSize: "1rem",
                  borderRadius: 8,
                  border: "1.5px solid var(--accent-selected-bg)",
                  outline: "none",
                  boxSizing: "border-box",
                  background: "var(--surface)",
                }}
                onKeyDown={(e) => { if (e.key === "Escape") onEditCancel(); }}
                autoFocus
              />
              {/* Phase 8.8 — Park mismatch warning in inline edit (informational only) */}
              {editMismatchWarning && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "0.3rem",
                    background: "var(--warning-bg)",
                    border: "1px solid var(--warning-border)",
                    borderRadius: 6,
                    padding: "0.35rem 0.6rem",
                    marginTop: 6,
                    fontSize: "0.75rem",
                    color: "var(--warning-fg)",
                  }}
                >
                  <span style={{ flexShrink: 0 }}>⚠</span>
                  <span>{editMismatchWarning}</span>
                </div>
              )}
              {/* Start time (prefilled in 12h, accepts any format) */}
              <div style={{ marginTop: 6 }}>
                <input
                  type="text"
                  value={editingStart}
                  onChange={(e) => onEditStartChange(e.target.value)}
                  placeholder="Start time (e.g. 3:00 PM, 15:00)"
                  style={{
                    width: "100%",
                    padding: "0.45rem 0.65rem",
                    fontSize: "0.9rem",
                    borderRadius: 8,
                    border: `1.5px solid ${editingStartErr ? "var(--status-danger)" : "var(--border)"}`,
                    outline: "none",
                    boxSizing: "border-box",
                    background: "var(--surface)",
                  }}
                />
                {editingStartErr && (
                  <p style={{ color: "var(--status-danger)", fontSize: "0.75rem", margin: "0.2rem 0 0" }}>
                    {editingStartErr}
                  </p>
                )}
              </div>
              {/* End time (optional) */}
              <div style={{ marginTop: 6 }}>
                <input
                  type="text"
                  value={editingEnd}
                  onChange={(e) => onEditEndChange(e.target.value)}
                  placeholder="End time (optional)"
                  style={{
                    width: "100%",
                    padding: "0.45rem 0.65rem",
                    fontSize: "0.9rem",
                    borderRadius: 8,
                    border: `1.5px solid ${editingEndErr ? "var(--status-danger)" : "var(--border)"}`,
                    outline: "none",
                    boxSizing: "border-box",
                    background: "var(--surface)",
                  }}
                />
                {editingEndErr && (
                  <p style={{ color: "var(--status-danger)", fontSize: "0.75rem", margin: "0.2rem 0 0" }}>
                    {editingEndErr}
                  </p>
                )}
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                <button
                  onClick={onEditSave}
                  disabled={!editingName.trim()}
                  style={{
                    flex: 1,
                    padding: "0.4rem 0.75rem",
                    fontSize: "0.85rem",
                    fontWeight: 600,
                    borderRadius: 7,
                    border: "none",
                    background: editingName.trim() ? "var(--btn-primary-bg)" : "var(--border-disabled)",
                    color: editingName.trim() ? "#fff" : "var(--text-disabled)",
                    cursor: editingName.trim() ? "pointer" : "not-allowed",
                    minHeight: 36,
                  }}
                >
                  Save
                </button>
                <button
                  onClick={onEditCancel}
                  style={{
                    flex: 1,
                    padding: "0.4rem 0.75rem",
                    fontSize: "0.85rem",
                    borderRadius: 7,
                    border: "1.5px solid var(--border-soft)",
                    background: "none",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    minHeight: 36,
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: "0.35rem", marginBottom: "0.2rem" }}>
              <span
                style={{
                  fontWeight: 600,
                  fontSize: "1.05rem",
                  color: bucket === "expired" ? "var(--text-muted)" : "var(--text-title)",
                  wordBreak: "break-word",
                }}
              >
                {item.name}
              </span>
              {liveBadge && (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "0.7rem",
                    fontWeight: 600,
                    padding: "0.15rem 0.45rem",
                    borderRadius: 4,
                    whiteSpace: "nowrap",
                    lineHeight: 1.4,
                    flexShrink: 0,
                    ...liveBadge.style,
                  }}
                >
                  {liveBadge.label}
                </span>
              )}
            </div>
          )}

          {/* Canonical attraction name + park line — only when a match exists */}
          {waitEntry &&
            (waitEntry.status === "DOWN" || waitEntry.status === "CLOSED" || waitEntry.waitMins != null) && (
            <>
              {normalizeKey(waitEntry.canonicalName) !== normalizeKey(item.name) && (
                <div
                  style={{
                    fontSize: "0.7rem",
                    color: "var(--text-faint)",
                    fontStyle: "italic",
                    lineHeight: 1.3,
                    marginTop: "0.1rem",
                    wordBreak: "break-word",
                  }}
                >
                  {waitEntry.canonicalName}
                </div>
              )}
              {parkLabel && (
                <div
                  style={{
                    fontSize: "0.7rem",
                    color: "var(--text-faint)",
                    lineHeight: 1.3,
                    marginTop: "0.1rem",
                    marginBottom: "0.15rem",
                    wordBreak: "break-word",
                  }}
                >
                  {parkLabel}
                </div>
              )}
              {getFallbackStatusLabel({ status: waitEntry.status, waitSource: waitEntry.waitSource, refurbishment: waitEntry.refurbishment }) && (
                <div style={{ fontSize: "0.7rem", color: "var(--text-faint)", lineHeight: 1.3, marginTop: "0.1rem" }}>
                  {getFallbackStatusLabel({ status: waitEntry.status, waitSource: waitEntry.waitSource, refurbishment: waitEntry.refurbishment })}
                </div>
              )}
            </>
          )}

          {/* Canonical legacy/refurbishment notice — same shared contracts
              and wording as My Plans (plannerWarnings.ts). Reservation is
              never blocked or removed; this is informational only. */}
          {isLegacy && (
            <div
              style={{
                fontSize: "0.7rem",
                color: "var(--status-warning)",
                fontWeight: 600,
                lineHeight: 1.3,
                marginTop: "0.1rem",
                marginBottom: "0.15rem",
                wordBreak: "break-word",
              }}
            >
              {LEGACY_ATTRACTION_WARNING}
            </div>
          )}
          {refurbishment && (
            <div
              style={{
                fontSize: "0.7rem",
                color: refurbishment.variant === "warning" ? "var(--status-warning)" : "var(--text-faint)",
                lineHeight: 1.3,
                marginTop: "0.1rem",
                marginBottom: "0.15rem",
                wordBreak: "break-word",
              }}
            >
              {refurbishment.text}
            </div>
          )}

          {/* Time window */}
          <div
            style={{
              fontSize: "0.875rem",
              color: "var(--text-muted)",
              marginBottom: "0.6rem",
            }}
          >
            {formatSingleTime(item.startTime)}
            {item.endTime ? `\u2013${formatSingleTime(item.endTime)}` : ""}
          </div>

          {/* Status indicators */}
          {bucket === "now" && (
            <span
              style={{
                display: "inline-block",
                background: "var(--success-solid-bg)",
                color: "#fff",
                fontWeight: 700,
                fontSize: "0.95rem",
                padding: "0.3rem 0.85rem",
                borderRadius: 20,
                letterSpacing: "0.06em",
              }}
            >
              NOW
            </span>
          )}

          {showCountdown && countdown && (
            <div style={{ display: "flex", alignItems: "baseline", gap: "0.35rem" }}>
              <span
                style={{
                  fontSize: bucket === "soon" ? "1.9rem" : "1.6rem",
                  fontWeight: 700,
                  color: countdownColor,
                  lineHeight: 1,
                }}
              >
                {countdown}
              </span>
              <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                until start
              </span>
            </div>
          )}

          {bucket === "expired" && (
            <span
              style={{
                fontSize: "0.8rem",
                color: "var(--text-faint)",
                fontStyle: "italic",
              }}
            >
              Expired
            </span>
          )}

          {isInvalid ? (
            <p style={{ fontSize: "0.8rem", color: "var(--status-danger)", margin: "0.3rem 0 0" }}>
              ⚠️ End time is before start time
            </p>
          ) : overlapCount > 0 ? (
            <p style={{ fontSize: "0.8rem", color: "var(--status-warning)", margin: "0.3rem 0 0" }}>
              ⚠️ Overlaps with {overlapCount === 1 ? "1 other item" : `${overlapCount} other items`}
            </p>
          ) : null}
        </div>

        {/* Edit + Remove buttons */}
        {!isEditing && (
          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            {/* Edit — matches Plans .icon-btn style exactly */}
            <button
              onClick={onEdit}
              aria-label={`Edit ${item.name}`}
              style={{
                background: "none",
                border: "1px solid var(--border-soft)",
                borderRadius: 6,
                padding: 0,
                fontSize: "1rem",
                color: "var(--text-muted)",
                cursor: "pointer",
                minWidth: 44,
                minHeight: 44,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "background-color 0.15s",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.backgroundColor = "var(--surface-subtle)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.backgroundColor = "";
              }}
            >
              ✏️
            </button>
            {/* Delete — matches Plans .icon-btn.danger style exactly */}
            <button
              onClick={onRemove}
              aria-label={`Remove ${item.name}`}
              style={{
                background: "none",
                border: "1px solid var(--status-danger-border)",
                borderRadius: 6,
                padding: 0,
                fontSize: "1rem",
                color: "var(--status-danger)",
                cursor: "pointer",
                minWidth: 44,
                minHeight: 44,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "background-color 0.15s",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.backgroundColor = "var(--danger-bg)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.backgroundColor = "";
              }}
            >
              🗑
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ===== SHARED STYLES =====

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: "0.875rem",
  fontWeight: 500,
  marginBottom: "0.3rem",
  color: "var(--text)",
};

const errorStyle: React.CSSProperties = {
  color: "var(--status-danger)",
  fontSize: "0.8rem",
  marginTop: "0.25rem",
};

function inputStyle(hasError = false): React.CSSProperties {
  return {
    width: "100%",
    padding: "0.65rem 0.75rem",
    fontSize: "1rem",
    borderRadius: 8,
    border: `1.5px solid ${hasError ? "var(--status-danger)" : "var(--border)"}`,
    outline: "none",
    boxSizing: "border-box",
    background: "var(--surface)",
  };
}
