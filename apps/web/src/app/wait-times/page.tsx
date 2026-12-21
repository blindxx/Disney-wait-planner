"use client";

/*
Async Fetch Safety Notes
This page fetches wait-time data based on the selected resort and park.
Critical invariants:
• Older async responses must never overwrite newer selections.
• Request token logic ensures only the newest refresh may commit state.
• Rapid park/resort switching must not produce stale UI state.
• Background refresh timers must respect the currently active selection.
Reviewers should verify that:
- request tokens remain monotonic
- stale responses are ignored
- async refresh behavior does not regress
*/

/**
 * Waits & Shows Page (route: /wait-times)
 * Displays current attraction wait times for Disneyland Resort (DLR) and
 * Walt Disney World (WDW) parks.
 * Allows filtering by resort, park, operating status, land, and sorting.
 *
 * Responsive layout:
 *   Mobile  — full-width stacked card list
 *   Tablet  — 2-column grid of cards
 *   Desktop — 3-column grid, wider container, tighter density
 */

import { getEntertainmentDisplayNameAt } from "../../lib/entertainmentDisplayName";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  type AttractionWait,
  type ParkId,
  type ResortId,
} from "@disney-wait-planner/shared";
import BackToTopButton from "../../components/BackToTopButton";
import { getWaitDataset, LIVE_ENABLED } from "../../lib/liveWaitApi";
import { applyVariantParkHours } from "../../lib/attractionVariants";
import { getWaitBadgeProps, getFallbackStatusLabel, FALLBACK_STATUS_LABEL } from "../../lib/waitBadge";
import { getSettingsDefaults, SETTINGS_RESORT_KEY, SETTINGS_PARK_KEY } from "../../lib/settingsDefaults";
import {
  bootstrapProfiles,
  getActiveProfileKeys,
  getActiveProfile,
  PROFILE_NAME_CHANGED_EVENT,
  PROFILES_LIST_KEY,
} from "../../lib/profileStorage";
import {
  PLANNED_CLOSURES,
  getClosureTiming,
  formatClosureDateRangeForDisplay,
} from "@/lib/plannedClosures";
import { getEntertainmentForPark, type EntertainmentPlace } from "../../lib/entertainmentSuggestions";
import ResortClock from "../../components/ResortClock";
import ThemeParksAttribution from "../../components/ThemeParksAttribution";
import { allEntertainmentHref, waitsEntertainmentSectionState } from "../../lib/entertainmentAll";
import ParkHoursLine from "../../components/ParkHoursLine";
import {
  describeParkHours,
  parkHoursForDisplay,
  resolveParkHoursResponse,
  type ParkHours,
} from "../../lib/parkHours";
import {
  PARTIAL_SHOWTIMES_NOTE,
  entryDisplayAt,
  resolveShowtimesResponse,
  showtimesForDisplay,
  type EntertainmentShowtimeEntry,
  type ParkEntertainmentShowtimes,
} from "../../lib/entertainmentShowtimes";
import { getResortLocalDate } from "../../lib/resortTime";
import { getPublishedScheduleLines } from "../../lib/publishedPerformanceSchedule";
import { applyRetainedInactivity, isEntertainmentHiddenToday, nextRetainedInactivity, partitionPartyEntertainment, type RetainedInactivity } from "../../lib/seasonalVisibility";
import { activeRetainedEvidence, findShowtimeEntry, getLegacyComebackPlaces, getLifecycleHiddenNames, legacyIdentityOptions, nextRetainedLifecycleEvidence, performingNamesFromShowtimes, type RetainedLifecycleEvidence } from "../../lib/entertainmentLifecycleVisibility";
import {
  EVENT_MEETS_UNAVAILABLE_MESSAGE,
  describeEventMeet,
  eventMeetsForDisplay,
  eventMeetsPresentQueueTimes,
  eventOfferingsSectionState,
  getPartySectionOrder,
  entertainmentSectionKeys,
  type EntertainmentSectionKey,
  EVENT_OFFERINGS_UNAVAILABLE_MESSAGE,
  eventMeetsSectionState,
  resolveEventMeetsResponse,
  type EventMeetEntry,
  type ParkEventMeets,
} from "../../lib/eventExclusiveMeets";

// PLANNED_CLOSURES is the single source of truth for refurbishment data.
// Imported from @/lib/plannedClosures — no local duplication.
// ENTERTAINMENT_PLACES (via getEntertainmentForPark) is the single source
// of truth for entertainment data — no local duplication.

// ============================================
// RESORT + PARK CONSTANTS
// ============================================

/** Parks grouped by resort */
const RESORT_PARKS: Record<ResortId, ParkId[]> = {
  DLR: ["disneyland", "dca"],
  WDW: ["mk", "epcot", "hs", "ak"],
};

/** Short label for each resort toggle button */
const RESORT_LABELS: Record<ResortId, string> = {
  DLR: "Disneyland Resort",
  WDW: "Walt Disney World",
};

/** Short tab labels that fit on narrow screens */
const PARK_TAB_LABELS: Record<ParkId, string> = {
  disneyland: "Disneyland",
  dca: "California Adventure",
  mk: "Magic Kingdom",
  epcot: "EPCOT",
  hs: "Hollywood Studios",
  ak: "Animal Kingdom",
};

/** Available sort options */
type SortOption = "wait-desc" | "name-asc";

const SORT_OPTIONS: { value: SortOption; label: string }[] = [
  { value: "wait-desc", label: "Wait (Longest)" },
  { value: "name-asc", label: "Name (A-Z)" },
];

// ============================================
// PERSISTENCE HELPERS
// ============================================

const STORAGE_RESORT_KEY = "dwp.selectedResort";
const STORAGE_PARK_KEY = "dwp.selectedPark";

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
 * Read and validate park from localStorage for the given resort.
 * Falls back to Settings default park (which itself falls back to first park for resort).
 * Only uses settings default when no page-specific stored value exists.
 */
function loadStoredPark(resort: ResortId, key: string = STORAGE_PARK_KEY): ParkId {
  try {
    const v = localStorage.getItem(key);
    if (v && (RESORT_PARKS[resort] as string[]).includes(v)) return v as ParkId;
  } catch {}
  // Use settings default park only if valid for this resort; otherwise first park.
  const { defaultPark } = getSettingsDefaults();
  return (RESORT_PARKS[resort] as string[]).includes(defaultPark)
    ? (defaultPark as ParkId)
    : RESORT_PARKS[resort][0];
}

// ============================================
// RESPONSIVE CSS
// ============================================

/**
 * All responsive styles live here so media queries can override properly.
 * Inline styles have higher specificity than class selectors, so any
 * property that changes across breakpoints MUST be in CSS only.
 */
const RESPONSIVE_CSS = `
  /* ---- Animations ---- */
  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }
  .skeleton-pulse {
    animation: pulse 1.5s ease-in-out infinite;
  }

  /* ---- Page container ---- */
  .wait-page {
    max-width: 800px;
    margin: 0 auto;
    padding: 16px;
    overflow-x: hidden;
  }

  /* ---- Resort toggle buttons ---- */
  .resort-tab {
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
  }

  /* ---- Park tab buttons ---- */
  .park-tab {
    flex: 1 1 0%;
    padding: 10px 8px;
    border-radius: 8px;
    border: none;
    cursor: pointer;
    font-weight: 600;
    font-size: 14px;
    line-height: 1.2;
    text-align: center;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  /* ---- Grid container — mobile: bordered list ---- */
  .wait-grid {
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    overflow: hidden;
  }

  /* ---- Card — mobile: stacked rows ---- */
  .wait-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    min-height: 56px;
    border-bottom: 1px solid var(--border-soft);
    background-color: var(--surface);
  }
  .wait-card:last-child {
    border-bottom: none;
  }

  /* ---- Empty state ---- */
  .wait-empty {
    padding: 48px 20px;
    text-align: center;
    color: var(--text-muted);
    font-size: 15px;
    background-color: var(--surface);
  }

  /* ---- Entertainment grid — mobile: bordered list (same model as .wait-grid) ---- */
  .entertainment-grid {
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    overflow: hidden;
  }

  /* ---- Entertainment card — mobile: stacked rows, no wait-badge column ---- */
  .entertainment-card {
    padding: 12px 16px;
    min-height: 56px;
    border-bottom: 1px solid var(--border-soft);
    background-color: var(--surface);
  }
  .entertainment-card:last-child {
    border-bottom: none;
  }

  /* ============================================
     Tablet — 768px+  (2-column grid)
     ============================================ */
  @media (min-width: 768px) {
    .wait-page {
      padding: 20px;
    }

    .resort-tab {
      flex: 0 1 auto;
      padding: 8px 16px;
    }

    .park-tab {
      flex: 0 1 auto;
      padding: 10px 20px;
    }

    .wait-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 10px;
      border: none;
      border-radius: 0;
      overflow: visible;
    }

    .wait-card {
      border: 1px solid var(--border-soft);
      border-radius: 8px;
    }
    .wait-card:last-child {
      border: 1px solid var(--border-soft);
    }

    .wait-empty {
      grid-column: 1 / -1;
      border: 1px solid var(--border-soft);
      border-radius: 8px;
    }

    .entertainment-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 10px;
      border: none;
      border-radius: 0;
      overflow: visible;
    }

    .entertainment-card {
      border: 1px solid var(--border-soft);
      border-radius: 8px;
    }
    .entertainment-card:last-child {
      border: 1px solid var(--border-soft);
    }
  }

  /* ============================================
     Desktop — 1024px+  (3-column grid, wider)
     ============================================ */
  @media (min-width: 1024px) {
    .wait-page {
      max-width: 1100px;
      padding: 24px;
    }

    .wait-grid {
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
    }

    .wait-card {
      padding: 10px 14px;
      min-height: 52px;
    }

    .entertainment-grid {
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
    }

    .entertainment-card {
      padding: 10px 14px;
      min-height: 52px;
    }
  }

  /* ---- Section jump navigation (Attractions / Entertainment) ---- */
  .section-jump {
    display: flex;
    gap: 8px;
    margin-bottom: 12px;
  }
  .section-jump a {
    padding: 6px 14px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background-color: var(--surface);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
    min-height: 32px;
    display: inline-flex;
    align-items: center;
  }
  .section-jump a:hover { background-color: var(--surface-muted); }
  .section-jump a:focus-visible { outline: 2px solid var(--focus-ring-strong); outline-offset: 2px; }
  .wait-section { scroll-margin-top: 12px; }
  @media (prefers-reduced-motion: no-preference) {
    html { scroll-behavior: smooth; }
  }

  /* ---- Floating Back to Top — same look as /tom/help's .tomhg-back-to-top ---- */
  .tomhg-back-to-top {
    position: fixed;
    right: 20px;
    bottom: 24px;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 10px 16px;
    border-radius: 999px;
    border: none;
    background-color: var(--control-selected-bg);
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
  }
  .tomhg-back-to-top:hover { background-color: var(--control-selected-hover); }
  @media (max-width: 480px) {
    .tomhg-back-to-top {
      right: 16px;
      bottom: 16px;
      padding: 8px 14px;
      font-size: 12px;
    }
  }
`;

// ============================================
// HELPER COMPONENTS
// ============================================

/**
 * WaitBadge — single element conveying both status and wait time.
 * Color-coded by wait length for at-a-glance readability.
 */
function WaitBadge({ attraction }: { attraction: AttractionWait }) {
  const badge = getWaitBadgeProps({ status: attraction.status, waitMins: attraction.waitMins, refurbishment: attraction.refurbishment });
  // Fallback for OPERATING attractions whose waitMins is unexpectedly null
  const { label, style } = badge ?? {
    label: "\u2014",
    style: { backgroundColor: "var(--surface-muted)", color: "var(--text-muted)" },
  };

  return (
    <span
      style={{
        display: "inline-block",
        padding: "4px 10px",
        borderRadius: "6px",
        fontSize: "14px",
        fontWeight: 600,
        lineHeight: "1.2",
        whiteSpace: "nowrap",
        flexShrink: 0,
        minWidth: "64px",
        textAlign: "center",
        ...style,
      }}
    >
      {label}
    </span>
  );
}

/**
 * AttractionCard — responsive attraction display.
 * Layout and spacing adapt via .wait-card CSS class.
 */
function AttractionCard({ attraction }: { attraction: AttractionWait }) {
  return (
    <div className="wait-card">
      {/* Left: name + land */}
      <div style={{ flex: "1 1 0%", minWidth: 0 }}>
        <div
          style={{
            fontWeight: 600,
            fontSize: "15px",
            lineHeight: "1.3",
            color: "var(--text-strong)",
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical" as const,
            overflow: "hidden",
          }}
        >
          {attraction.displayName ?? attraction.name}
        </div>
        {attraction.land && (
          <div
            style={{
              fontSize: "13px",
              lineHeight: "1.3",
              color: "var(--text-muted)",
              marginTop: "2px",
            }}
          >
            {attraction.land}
          </div>
        )}
        {/*
          Shown ONLY when the numeric wait this card is displaying actually
          came from DWP's mock/fallback data rather than a usable Queue-Times
          live match — never inferred from status/waitMins/timestamp, only
          from the explicit waitSource provenance field (see liveWaitApi.ts).
        */}
        {getFallbackStatusLabel({ status: attraction.status, waitSource: attraction.waitSource, refurbishment: attraction.refurbishment }) ? (
          <div
            style={{
              fontSize: "11px",
              lineHeight: "1.3",
              color: "var(--text-faint)",
              marginTop: "2px",
            }}
          >
            {FALLBACK_STATUS_LABEL}
          </div>
        ) : attraction.waitSource === "fallback" && attraction.waitMins != null && (
          <div
            style={{
              fontSize: "11px",
              lineHeight: "1.3",
              color: "var(--text-faint)",
              marginTop: "2px",
            }}
          >
            Fallback wait &middot; not live
          </div>
        )}
      </div>

      {/* Right: wait badge */}
      <WaitBadge attraction={attraction} />
    </div>
  );
}

/**
 * EntertainmentCard — responsive entertainment display, modeled directly on
 * AttractionCard: same name/land treatment, no right-side badge column
 * (there is no wait time to show). Layout and spacing adapt via the
 * .entertainment-card CSS class (mirrors .wait-card's grid/border rules).
 */
function EntertainmentCard({
  entertainment,
  showtime,
  stale,
  now,
}: {
  entertainment: EntertainmentPlace;
  showtime?: EntertainmentShowtimeEntry;
  stale?: boolean;
  now: Date;
}) {
  // Not-yet-loaded entries render no showtime line. Unmapped entries (Phase
  // 14.4B) show their truthful "Showtimes not tracked" message instead of a
  // blank, distinct from "No showtimes posted". Passed performances are omitted
  // (re-evaluated at render); complete normalized data is untouched.
  const display = showtime ? entryDisplayAt(showtime, now) : null;
  // Phase 14.6B: official published schedule lines (EPCOT festival concerts + Candlelight Processional). Where the show has
  // no provider record, they replace the "Showtimes not tracked" placeholder; live provider data stays supplemental.
  const publishedLines = getPublishedScheduleLines(entertainment.parkId, entertainment.name, now);
  const showtimeText = !display || (publishedLines.length > 0 && display.status === "unmapped")
    ? null
    : display.status === "upcoming"
      ? display.remaining.map((p) => p.localTime).join(" • ")
      : display.message;
  const isUpcoming = display?.status === "upcoming";

  return (
    <div className="entertainment-card">
      <div
        style={{
          fontWeight: 600,
          fontSize: "15px",
          lineHeight: "1.3",
          color: "var(--text-strong)",
          display: "-webkit-box",
          WebkitLineClamp: 2,
          WebkitBoxOrient: "vertical" as const,
          overflow: "hidden",
        }}
      >
        {getEntertainmentDisplayNameAt(entertainment.parkId, entertainment.name, now)}
      </div>
      {entertainment.land && (
        <div
          style={{
            fontSize: "13px",
            lineHeight: "1.3",
            color: "var(--text-muted)",
            marginTop: "2px",
          }}
        >
          {entertainment.land}
        </div>
      )}
      {showtimeText && (
        <div
          style={{
            fontSize: "13px",
            lineHeight: "1.3",
            color: isUpcoming ? "var(--text)" : "var(--text-faint)",
            marginTop: "4px",
          }}
        >
          {showtimeText}
          {display?.partial && (
            <span style={{ color: "var(--text-faint)", fontSize: "12px" }}> ({PARTIAL_SHOWTIMES_NOTE})</span>
          )}
          {stale && <span title="Showtimes may be out of date"> (may be outdated)</span>}
        </div>
      )}
      {publishedLines.map((line) => (
        <div key={line} style={{ fontSize: "13px", lineHeight: "1.3", color: "var(--text)", marginTop: "4px" }}>
          {line}
        </div>
      ))}
    </div>
  );
}

/**
 * EventMeetCard — Phase 14.4C party-exclusive meet. Status, wait (only a
 * verified live Queue-Times wait) and schedule/hours are separate lines;
 * "Closed" before the party starts is normal.
 */
function EventMeetCard({ meet, stale, now }: { meet: EventMeetEntry; stale: boolean; now: Date }) {
  const v = describeEventMeet(meet, now);
  const line = { fontSize: "13px", lineHeight: "1.3", marginTop: "4px" } as const;
  return (
    <div className="entertainment-card">
      <div style={{ fontWeight: 600, fontSize: "15px", lineHeight: "1.3", color: "var(--text-strong)" }}>{meet.name}</div>
      {(v.statusText || v.waitText || v.waitNote) && (
        <div style={{ ...line, color: v.waitText ? "var(--text)" : "var(--text-faint)" }}>
          {[v.statusText, v.waitText ?? v.waitNote].filter(Boolean).join(" • ")}
        </div>
      )}
      {v.scheduleText && (
        <div style={{ ...line, color: "var(--text)" }}>
          {v.scheduleText}
          {stale && <span title="Showtimes may be out of date"> (may be outdated)</span>}
        </div>
      )}
    </div>
  );
}

/**
 * SkeletonCard — placeholder shown while switching parks.
 * Uses .wait-card class so skeletons match the responsive grid.
 */
function SkeletonCard() {
  return (
    <div className="wait-card">
      <div style={{ flex: "1 1 0%", minWidth: 0 }}>
        <div
          className="skeleton-pulse"
          style={{
            height: "14px",
            width: "65%",
            borderRadius: "4px",
            backgroundColor: "var(--skeleton)",
          }}
        />
        <div
          className="skeleton-pulse"
          style={{
            height: "12px",
            width: "40%",
            borderRadius: "4px",
            backgroundColor: "var(--surface-muted)",
            marginTop: "6px",
          }}
        />
      </div>
      <div
        className="skeleton-pulse"
        style={{
          height: "26px",
          width: "58px",
          borderRadius: "6px",
          backgroundColor: "var(--skeleton)",
          flexShrink: 0,
        }}
      />
    </div>
  );
}

// ============================================
// MAIN PAGE COMPONENT
// ============================================

export default function WaitTimesPage() {
  // State for resort, park, filter, and sort
  // Initial values are server-safe defaults; localStorage hydration runs in useEffect.
  const [selectedResort, setSelectedResort] = useState<ResortId>("DLR");
  const [selectedPark, setSelectedPark] = useState<ParkId>("disneyland");
  // Tracks whether localStorage hydration has completed — used to prevent a
  // visible DLR→WDW flip when a stored selection differs from the initial default.
  const [ready, setReady] = useState(false);
  // Mirror of dw:settings:* keys, kept in sync for reactive isAlreadyDefault.
  const [settingsResort, setSettingsResort] = useState<ResortId>("DLR");
  const [settingsPark, setSettingsPark] = useState<ParkId>("disneyland");
  const [operatingOnly, setOperatingOnly] = useState(false);
  const [sortBy, setSortBy] = useState<SortOption>("wait-desc");
  const [selectedLand, setSelectedLand] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  /** Attraction data for the current resort+park (live or mock). */
  const [attractions, setAttractions] = useState<AttractionWait[]>([]);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [dataSource, setDataSource] = useState<"live" | "mock">("mock");

  // Profile-aware storage key refs — set once on mount after bootstrapProfiles().
  // Initialized to STORAGE_* (runtime context keys), not SETTINGS_* (defaults).
  const resortKeyRef = useRef(STORAGE_RESORT_KEY);
  const parkKeyRef = useRef(STORAGE_PARK_KEY);

  const [activeProfileName, setActiveProfileName] = useState<string | null>(null);

  // Refs always hold the latest resort/park so refreshData stays stable
  // (avoids re-registering listeners on every selection change).
  const selectedResortRef = useRef(selectedResort);
  const selectedParkRef = useRef(selectedPark);
  useEffect(() => { selectedResortRef.current = selectedResort; }, [selectedResort]);
  useEffect(() => { selectedParkRef.current = selectedPark; }, [selectedPark]);

  // Monotonic token: incremented every time a new background refresh begins.
  // Only the response whose token still matches the latest value may commit
  // state — makes older in-flight responses self-discard automatically.
  const refreshTokenRef = useRef(0);

  // Hydrate resort + park from localStorage on client mount (runs once).
  // Sets ready=true at end so selectors render with the correct state (no flicker).
  useEffect(() => {
    bootstrapProfiles();
    const profileKeys = getActiveProfileKeys();
    resortKeyRef.current = profileKeys.selectedResort;
    parkKeyRef.current = profileKeys.selectedPark;
    setActiveProfileName(getActiveProfile().name);

    const { defaultResort, defaultPark } = getSettingsDefaults();
    setSettingsResort(defaultResort);
    setSettingsPark(defaultPark);
    const resort = loadStoredResort(resortKeyRef.current);
    const park = loadStoredPark(resort, parkKeyRef.current);
    setSelectedResort(resort);
    setSelectedPark(park);
    setReady(true);
  }, []);

  // Codex finding — a background reconciliation round (e.g. the GLOBAL
  // SessionProviderWrapper guard) can pull a fresher profile name
  // (profileStorage.ts's applyServerRenames) while this page is already
  // mounted; same-tab localStorage writes never fire the native `storage`
  // event, so without this the "Profile: X" label above would keep
  // showing the stale name until a reload/remount — see
  // PROFILE_NAME_CHANGED_EVENT's own doc. Also covers the CROSS-TAB half
  // of the same problem: a rename pulled while a DIFFERENT tab on this
  // browser is mounted writes `dwp.profiles` there, which fires the native
  // `storage` event in every OTHER tab (never the tab that wrote it) — see
  // PROFILES_LIST_KEY's own doc. Both listeners perform the identical
  // refresh, so they're co-located in one effect rather than duplicated.
  useEffect(() => {
    function handleProfileNameChanged() {
      setActiveProfileName(getActiveProfile().name);
    }
    function handleStorage(e: StorageEvent) {
      if (e.key === PROFILES_LIST_KEY) handleProfileNameChanged();
    }
    window.addEventListener(PROFILE_NAME_CHANGED_EVENT, handleProfileNameChanged);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(PROFILE_NAME_CHANGED_EVENT, handleProfileNameChanged);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  /** Handle resort change — reset park to first in new resort, clear land filter, and persist.
   * Persistence is explicit here (user-initiated) — NOT in a useEffect —
   * so initialization never auto-writes the default to localStorage. */
  function handleResortChange(resort: ResortId) {
    setSelectedResort(resort);
    setSelectedPark(RESORT_PARKS[resort][0]);
    setSelectedLand("");
    try {
      localStorage.setItem(resortKeyRef.current, resort);
      localStorage.setItem(parkKeyRef.current, RESORT_PARKS[resort][0]);
    } catch {}
  }

  // Fetch wait data when resort or park changes.
  // Uses getWaitDataset which returns live data (if enabled + reachable) or
  // falls back to mock — no crashes, same shape either way.
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);

    getWaitDataset({ resortId: selectedResort, parkId: selectedPark }).then(
      ({ data, dataSource: ds, lastUpdated: lu }) => {
        if (!cancelled) {
          setAttractions(data);
          setDataSource(ds);
          setLastUpdated(lu);
          setIsLoading(false);
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [selectedResort, selectedPark]);

  // Silent refresh — reads current resort/park from refs; intentionally does
  // NOT call setIsLoading so the existing list stays visible (no flicker).
  // Primary guard: monotonic request token — only the response whose token
  // still matches the latest issued token may commit state. This prevents
  // any older in-flight response from winning regardless of ref timing.
  // Secondary guard: resort/park value check retained as a belt-and-suspenders
  // sanity check for selection changes that arrive between token increment and
  // ref synchronization (which runs in an effect micro-task).
  const refreshData = useCallback(() => {
    const token = ++refreshTokenRef.current;
    const initiatingResort = selectedResortRef.current;
    const initiatingPark = selectedParkRef.current;
    getWaitDataset({
      resortId: initiatingResort,
      parkId: initiatingPark,
    }).then(({ data, dataSource: ds, lastUpdated: lu }) => {
      if (token !== refreshTokenRef.current) {
        return; // a newer refresh has already started — discard this response
      }
      if (
        selectedResortRef.current !== initiatingResort ||
        selectedParkRef.current !== initiatingPark
      ) {
        return; // selection changed while request was in flight — discard
      }
      setAttractions(data);
      setDataSource(ds);
      setLastUpdated(lu);
    });
  }, []); // stable — all reads go through refs

  // Phase 6.3 — Tab focus refresh (primary trigger).
  // Fires once when the user returns to this tab; TTL cache in getWaitDataset
  // ensures no redundant network request if data is still fresh.
  useEffect(() => {
    const handler = () => {
      if (document.visibilityState === "visible" && LIVE_ENABLED) {
        refreshData();
      }
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, [refreshData]);

  // Phase 6.3 — Guarded 120 s interval (secondary trigger).
  // Only active when live mode is on; skips tick if tab is hidden.
  useEffect(() => {
    if (!LIVE_ENABLED) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") {
        refreshData();
      }
    }, 120_000);
    return () => clearInterval(id);
  }, [refreshData]);

  /** Parks available for the currently selected resort */
  const resortParks = RESORT_PARKS[selectedResort];

  // Phase 12.3 — normalized showtimes for the selected park (server-side
  // ThemeParks.wiki boundary). A request failure/non-2xx never keeps the
  // previous showtimes on screen: resolveShowtimesResponse degrades it to the
  // normalized "unavailable" state, and showtimesForDisplay does the same for
  // data from a previous resort-local day. The `cancelled` flag drops
  // responses for a park that is no longer selected.
  const [showtimesRaw, setShowtimes] = useState<ParkEntertainmentShowtimes | null>(null);
  // Lifecycle hide evidence (names only) retained across transient refresh failures for the same
  // park + resort-local day, so hidden shows do not flicker back (see entertainmentLifecycleVisibility.ts).
  // Same-day confirmed-inactive names (seasonalVisibility.ts), same lifecycle as the lifecycle evidence.
  const [retainedInactivity, setRetainedInactivity] = useState<RetainedInactivity | null>(null);
  const [retainedLifecycle, setRetainedLifecycle] = useState<RetainedLifecycleEvidence | null>(null);
  useEffect(() => {
    // Wait for stored park hydration so the first request uses the real park.
    if (!ready) return;
    let cancelled = false;
    // Latest-request-wins: overlapping polls (a slow earlier request finishing
    // after a newer one) must not overwrite newer data or failure state.
    let latestRequest = 0;
    const load = () => {
      const token = ++latestRequest;
      fetch(`/api/entertainment/showtimes?parkId=${encodeURIComponent(selectedPark)}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body) => {
          if (cancelled || token !== latestRequest) return;
          const resolved = resolveShowtimesResponse(selectedPark, body);
          setShowtimes(resolved);
          setRetainedLifecycle((prev) => nextRetainedLifecycleEvidence(prev, selectedPark, resolved));
          setRetainedInactivity((prev) => nextRetainedInactivity(prev, selectedPark, resolved));
        });
    };
    setShowtimes(null);
    setRetainedLifecycle((prev) => (prev && prev.parkId === selectedPark ? prev : null));
    setRetainedInactivity((prev) => (prev && prev.parkId === selectedPark ? prev : null));
    load();
    // Same page-level triggers as the Queue-Times refresh above (Phase 6.3):
    // refresh when the tab returns to visible, plus a guarded 120 s interval
    // that skips hidden ticks. Not gated on LIVE_ENABLED — ThemeParks is an
    // independent provider; the server-side client's 60 s live cache absorbs
    // repeat requests. (The 15 s displayNow clock below never fetches.)
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(() => { if (document.visibilityState === "visible") load(); }, 120_000);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, selectedPark]);
  // Phase 14.4C — event-exclusive character meets (confirmed party dates only;
  // the server contacts providers only on such dates). Same lifecycle as
  // showtimes: latest-request-wins, park-change cancel, visibility refresh +
  // guarded 120 s poll. A failed request keeps nothing (section hidden).
  const [eventMeetsRaw, setEventMeets] = useState<ParkEventMeets | null>(null);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let latestRequest = 0;
    const load = () => {
      const token = ++latestRequest;
      fetch(`/api/entertainment/event-meets?parkId=${encodeURIComponent(selectedPark)}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body) => { if (!cancelled && token === latestRequest) setEventMeets(resolveEventMeetsResponse(selectedPark, body)); });
    };
    setEventMeets(null);
    load();
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(() => { if (document.visibilityState === "visible") load(); }, 120_000);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, selectedPark]);
  // Phase 12.4 — normalized park hours for the selected park (server-side
  // ThemeParks schedule boundary, independent of the showtimes/Queue-Times
  // requests). Same lifecycle as showtimes: latest-request-wins, park-change
  // cancel, visibility refresh + guarded 120 s poll (the server-side client's
  // 15 min schedule cache absorbs repeats). A failure never keeps old hours.
  const [parkHoursRaw, setParkHours] = useState<ParkHours | null>(null);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let latestRequest = 0;
    const load = () => {
      const token = ++latestRequest;
      fetch(`/api/park-hours?parkId=${encodeURIComponent(selectedPark)}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body) => { if (!cancelled && token === latestRequest) setParkHours(resolveParkHoursResponse(selectedPark, body)); });
    };
    setParkHours(null);
    load();
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(() => { if (document.visibilityState === "visible") load(); }, 120_000);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, selectedPark]);

  // Display clock: re-evaluates passed performances and resort-local date
  // rollover as time advances (same 15 s cadence as ResortClock) and
  // immediately when the tab becomes visible. Display-only — it never triggers
  // provider requests (those stay on the 120 s poll above).
  const [displayNow, setDisplayNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setDisplayNow(new Date());
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    tick();
    const id = setInterval(() => { if (document.visibilityState === "visible") tick(); }, 15_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  // Never use retained state from a previously selected park.
  const showtimesCurrent = showtimesForDisplay(showtimesRaw, displayNow);
  const showtimes = showtimesCurrent && showtimesCurrent.parkId === selectedPark ? showtimesCurrent : null;

  // Never show hours retained from a previously selected park or resort-local day.
  const parkHoursCurrent = parkHoursForDisplay(parkHoursRaw, displayNow);
  const parkHours = parkHoursCurrent && parkHoursCurrent.parkId === selectedPark ? parkHoursCurrent : null;
  // ThemeParks.wiki attribution is owed whenever its schedule data is presented.
  const parkHoursPresented = !!parkHours && describeParkHours(parkHours).presentsProviderData;

  /** Entertainment for the currently selected park, from the canonical catalog. */
  const parkEntertainment = useMemo(
    () => getEntertainmentForPark(selectedPark),
    [selectedPark],
  );

  // Phase 14.5C lifecycle hiding: reviewed registry decisions (applied immediately, static data) plus the
  // server-persisted auto-hidden names carried by the showtimes response. Fails open when the list is unknown.
  const lifecycleHidden = useMemo(
    () => {
      // Current response evidence wins; when it carries none (failed/unavailable refresh), fall back to
      // same-park, same-resort-day retained names. Performances are never retained.
      const retained = activeRetainedEvidence(retainedLifecycle, selectedPark, displayNow);
      return getLifecycleHiddenNames(
        selectedPark,
        showtimes?.lifecycleAutoHidden ?? retained?.autoHidden,
        performingNamesFromShowtimes(showtimes?.entries),
        undefined,
        showtimes?.lifecycleRegistryRestored ?? retained?.registryRestored,
      );
    },
    [selectedPark, showtimes, retainedLifecycle, displayNow],
  );

  /** Entertainment visible under the shared land filter (drives the section + its jump link). */
  const visibleEntertainment = useMemo(() => {
    const today = getResortLocalDate(selectedResort, displayNow);
    const inactivityEntries = applyRetainedInactivity(showtimes, retainedInactivity, selectedPark, displayNow);
    const active = parkEntertainment.filter(
      (p) =>
        (!selectedLand || p.land === selectedLand) &&
        !lifecycleHidden.has(p.name) &&
        !isEntertainmentHiddenToday(
          p,
          selectedResort,
          today,
          inactivityEntries,
          displayNow,
        ),
    );
    // Phase 14.5D: legacy shows the lifecycle monitor has persisted as comebacks (shared validation; same land filter).
    // Not subject to catalog seasonal/inactivity rules: their own 21-of-30 lifecycle decides the re-hide.
    const retained = activeRetainedEvidence(retainedLifecycle, selectedPark, displayNow);
    const legacy = getLegacyComebackPlaces(selectedPark, showtimes?.lifecycleLegacyComebacks ?? retained?.legacyComebacks, legacyIdentityOptions(showtimes?.lifecycleLegacyIdentities ?? retained?.legacyIdentities))
      .filter((p) => (!selectedLand || p.land === selectedLand) && !active.some((a) => a.name === p.name));
    return legacy.length > 0 ? [...active, ...legacy] : active;
  }, [parkEntertainment, selectedLand, selectedResort, selectedPark, displayNow, showtimes, lifecycleHidden, retainedInactivity, retainedLifecycle]);

  // PR #209 follow-up: on a confirmed party date, visible curated shows explicitly associated with that party
  // (registry + resort-local date, never showtimes/names) group into Party Entertainment; the rest stay regular.
  const { party: partyCurated, regular: regularEntertainment } = useMemo(
    () => partitionPartyEntertainment(visibleEntertainment, selectedResort, getResortLocalDate(selectedResort, displayNow), displayNow),
    [visibleEntertainment, selectedResort, displayNow],
  );

  // ThemeParks.wiki attribution is owed whenever its data is presented: a
  // successful response and at least one visible entry the provider was asked about.
  // Phase 14.4C: party meets are hidden under a land filter (their land is not
  // in the curated catalog), and never shown from another park/day.
  const eventMeets = !selectedLand ? eventMeetsForDisplay(eventMeetsRaw, selectedPark, displayNow) : null;
  const eventMeetsState = eventMeetsSectionState(eventMeets);
  const eventOfferingsState = eventOfferingsSectionState(eventMeets);
  // Queue-Times attribution is owed whenever its data is displayed, including meet waits/status shown while LIVE_ENABLED is off.
  const queueTimesPresented = LIVE_ENABLED || eventMeetsPresentQueueTimes(eventMeets);
  const showtimesPresented =
    eventMeetsState === "list" ||
    eventOfferingsState === "list" ||
    !!showtimes &&
    !showtimes.error &&
    showtimes.entries.some(
      (e) => e.status !== "unmapped" && (!selectedLand || parkEntertainment.some((p) => p.name === e.dwpName && p.land === selectedLand)),
    );

  /**
   * Unique sorted land names for the selected park — union of attraction
   * lands (from loaded wait data) and entertainment lands (from the
   * canonical catalog), so the filter covers both without a second land
   * taxonomy or duplicate/inconsistent labels.
   */
  const availableLands = useMemo(() => {
    const attractionLands = attractions.map((a) => a.land).filter((l): l is string => !!l);
    const entertainmentLands = parkEntertainment.filter((p) => !lifecycleHidden.has(p.name)).map((p) => p.land).filter((l): l is string => !!l);
    return [...new Set([...attractionLands, ...entertainmentLands])].sort();
  }, [attractions, parkEntertainment, lifecycleHidden]);

  // Phase 14.3.1: a variant display name (Monsters After Dark) reverts to the
  // canonical name once the existing park-hours data confirms every session
  // ended; status/wait are untouched and unknown hours never revert.
  const displayAttractions = useMemo(
    () => applyVariantParkHours(attractions, parkHours, displayNow),
    [attractions, parkHours, displayNow],
  );

  /**
   * Filter and sort attractions based on current settings.
   * Scoped strictly to selectedResort — no cross-resort data can appear.
   */
  const filteredAttractions = useMemo(() => {
    // attractions is already scoped to selectedResort+selectedPark by getWaitDataset
    let results = displayAttractions.slice();

    if (operatingOnly) {
      results = results.filter((a) => a.status === "OPERATING");
    }

    if (selectedLand) {
      results = results.filter((a) => a.land === selectedLand);
    }

    results.sort((a, b) => {
      if (sortBy === "wait-desc") {
        const waitA = a.waitMins ?? -1;
        const waitB = b.waitMins ?? -1;
        return waitB - waitA;
      } else {
        return a.name.localeCompare(b.name);
      }
    });

    return results;
  }, [displayAttractions, operatingOnly, selectedLand, sortBy]);

  // PR #209 follow-up: Waits & Shows section order on confirmed ticketed-event dates. Before the event's own
  // scheduled start (provider "Special Ticketed Event" window, resort-local) the regular list leads; from the start
  // on, the party sections lead. Recomputed on every `displayNow` tick, so it reorders without a reload.
  const partyOrder = getPartySectionOrder(selectedPark, parkHours, displayNow).order;
  const partyMeetsSection = (
    eventMeetsState !== "hidden" && eventMeets && (
          <div style={{ marginTop: "20px" }}>
            <h2
              id="party-meets"
              className="wait-section"
              style={{ fontSize: "16px", fontWeight: 700, color: "var(--text-strong)", margin: 0 }}
            >
              Party Character Meets
            </h2>
            {eventMeetsState === "unavailable" ? (
              <p style={{ fontSize: "12px", color: "var(--text-faint)", marginTop: "2px", marginBottom: "10px" }}>
                {EVENT_MEETS_UNAVAILABLE_MESSAGE}
              </p>
            ) : (<>
              <p style={{ fontSize: "12px", color: "var(--text-faint)", marginTop: 0, marginBottom: "10px" }}>
                Meets available only at tonight&apos;s ticketed party. Listed all day; most open at party start.
              </p>
              <div className="entertainment-grid">
                {eventMeets.entries.map((m) => (
                  <EventMeetCard key={m.id} meet={m} stale={eventMeets.stale} now={displayNow} />
                ))}
              </div>
            </>)}
          </div>
        )
  );
  const partyEntertainmentSection = (
    (partyCurated.length > 0 || (eventOfferingsState !== "hidden" && !!eventMeets)) && (
          <div style={{ marginTop: "20px" }}>
            <h2
              id="party-entertainment"
              className="wait-section"
              style={{ fontSize: "16px", fontWeight: 700, color: "var(--text-strong)", margin: 0 }}
            >
              Party Entertainment
            </h2>
            {eventOfferingsState === "unavailable" && (
              <p style={{ fontSize: "12px", color: "var(--text-faint)", marginTop: "2px", marginBottom: "10px" }}>
                {EVENT_OFFERINGS_UNAVAILABLE_MESSAGE}
              </p>
            )}
            {(partyCurated.length > 0 || eventOfferingsState === "list") && (<>
              <p style={{ fontSize: "12px", color: "var(--text-faint)", marginTop: 0, marginBottom: "10px" }}>
                Shows, dance parties and acts at tonight&apos;s ticketed party. Listed all day; times as published.
              </p>
              <div className="entertainment-grid">
                {partyCurated.map((show) => (
                  <EntertainmentCard
                    key={show.name}
                    entertainment={show}
                    showtime={findShowtimeEntry(showtimes, show.name)}
                    stale={showtimes?.stale}
                    now={displayNow}
                  />
                ))}
                {eventOfferingsState === "list" && eventMeets?.offerings.map((m) => (
                  <EventMeetCard key={m.id} meet={m} stale={eventMeets.stale} now={displayNow} />
                ))}
              </div>
            </>)}
          </div>
        )
  );
  const regularEntertainmentSection = (
    (() => {
          const entertainment = regularEntertainment;
          const section = waitsEntertainmentSectionState(entertainment.length);
          return (
            <div style={{ marginTop: "20px" }}>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", gap: "4px", marginBottom: "2px" }}>
                <h2
                  id="entertainment"
                  className="wait-section"
                  style={{
                    fontSize: "16px",
                    fontWeight: 700,
                    color: "var(--text-strong)",
                    margin: 0,
                  }}
                >
                  Entertainment
                </h2>
                {/* Phase 12.11 — hidden All Entertainment page; always reachable, even when a land filter leaves no curated shows. */}
                {section.showLink && (
                  <Link
                    href={allEntertainmentHref(selectedPark)}
                    style={{ fontSize: "13px", color: "var(--status-info)" }}
                  >
                    View All Entertainment &rarr;
                  </Link>
                )}
              </div>
              {section.showGrid && (<>
              <p
                style={{
                  fontSize: "12px",
                  color: "var(--text-faint)",
                  marginTop: 0,
                  marginBottom: "10px",
                }}
              >
                Entertainment and showtimes for this park.
              </p>
              <div className="entertainment-grid">
                {entertainment.map((show) => (
                  <EntertainmentCard
                    key={show.name}
                    entertainment={show}
                    showtime={findShowtimeEntry(showtimes, show.name)}
                    stale={showtimes?.stale}
                    now={displayNow}
                  />
                ))}
              </div>
              </>)}
            </div>
          );
        })()
  );
  const sectionNodes: Record<EntertainmentSectionKey, React.ReactNode> = {
    "party-entertainment": partyEntertainmentSection,
    "party-meets": partyMeetsSection,
    "entertainment": regularEntertainmentSection,
  };
  return (
    <>
      {/* Responsive styles — must be CSS (not inline) for media queries */}
      <style>{RESPONSIVE_CSS}</style>

      <div className="wait-page">
        {/* Page Header */}
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: "16px" }}>
          <h1 style={{ fontSize: "22px", fontWeight: 700, color: "var(--text-strong)", margin: 0 }}>
            Waits &amp; Shows
          </h1>
          {activeProfileName && (
            <span style={{ fontSize: "12px", color: "var(--text-faint)" }}>Profile: {activeProfileName}</span>
          )}
        </div>

        {/* Resort + Park selectors — only rendered after hydration to prevent
            a visible DLR→WDW flip when the stored selection differs from the
            server-safe initial state. Placeholders preserve layout height. */}
        {ready ? (
          <>
            {/* Resort Toggle — DLR | WDW */}
            <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
              {(Object.keys(RESORT_LABELS) as ResortId[]).map((resortId) => (
                <button
                  key={resortId}
                  className="resort-tab"
                  onClick={() => handleResortChange(resortId)}
                  style={{
                    backgroundColor: selectedResort === resortId ? "var(--control-selected-bg)" : "var(--surface-subtle)",
                    color: selectedResort === resortId ? "var(--control-selected-fg)" : "var(--text)",
                    borderColor: selectedResort === resortId ? "var(--control-selected-bg)" : "var(--border)",
                  }}
                >
                  {RESORT_LABELS[resortId]}
                </button>
              ))}
            </div>

            {/* Park Tabs — scoped to selected resort */}
            <div style={{ display: "flex", gap: "8px", marginBottom: "12px" }}>
              {resortParks.map((parkId) => (
                <button
                  key={parkId}
                  className="park-tab"
                  onClick={() => {
                    setSelectedPark(parkId);
                    setSelectedLand("");
                    try {
                      localStorage.setItem(parkKeyRef.current, parkId);
                      localStorage.setItem(resortKeyRef.current, selectedResort);
                    } catch {}
                  }}
                  style={{
                    backgroundColor: selectedPark === parkId ? "var(--accent-selected-bg)" : "var(--surface-muted)",
                    color: selectedPark === parkId ? "var(--control-selected-fg)" : "var(--text)",
                  }}
                >
                  {PARK_TAB_LABELS[parkId]}
                </button>
              ))}
            </div>

            {/* Set as default shortcut / "Default" label */}
            {selectedResort === settingsResort && selectedPark === settingsPark ? (
              <span
                style={{
                  display: "block",
                  padding: "4px 0",
                  marginBottom: "8px",
                  fontSize: "12px",
                  color: "var(--text-faint)",
                }}
              >
                Default
              </span>
            ) : (
              <button
                onClick={() => {
                  try {
                    localStorage.setItem(SETTINGS_RESORT_KEY, selectedResort);
                    localStorage.setItem(SETTINGS_PARK_KEY, selectedPark);
                    setSettingsResort(selectedResort);
                    setSettingsPark(selectedPark);
                  } catch {}
                }}
                style={{
                  background: "none",
                  border: "none",
                  padding: "4px 0",
                  marginBottom: "8px",
                  fontSize: "12px",
                  color: "var(--text-muted)",
                  cursor: "pointer",
                  textDecoration: "underline",
                  display: "block",
                }}
              >
                Set as default
              </button>
            )}

            {/* Resort-local clock — below park/default context, above filters */}
            <ResortClock resort={selectedResort} marginBottom={4} />
            <ParkHoursLine data={parkHours} />
          </>
        ) : (
          /* Skeleton placeholders preserve layout while hydration runs */
          <>
            <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
              <div style={{ flex: 1, height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
              <div style={{ flex: 1, height: 36, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
            </div>
            <div style={{ display: "flex", gap: "8px", marginBottom: "12px" }}>
              <div style={{ flex: 1, height: 32, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
              <div style={{ flex: 1, height: 32, borderRadius: 8, backgroundColor: "var(--surface-muted)" }} />
            </div>
            <div style={{ height: 20, marginBottom: "8px" }} />
            <div style={{ height: 35, marginBottom: "12px" }} />
          </>
        )}

        {/* Controls Row: Filter + Sort — wraps on narrow screens */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "10px",
            marginBottom: "12px",
            padding: "10px 12px",
            backgroundColor: "var(--surface-subtle)",
            borderRadius: "8px",
          }}
        >
          {/* Operating Only Toggle */}
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              cursor: "pointer",
              fontSize: "14px",
              color: "var(--text)",
              minHeight: "32px",
            }}
          >
            <input
              type="checkbox"
              checked={operatingOnly}
              onChange={(e) => setOperatingOnly(e.target.checked)}
              style={{ width: "18px", height: "18px", cursor: "pointer" }}
            />
            Operating only
          </label>

          {/* Land Filter */}
          <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0, maxWidth: "100%" }}>
            <span style={{ fontSize: "13px", color: "var(--text-muted)" }}>Land:</span>
            <select
              value={selectedLand}
              onChange={(e) => setSelectedLand(e.target.value)}
              style={{
                width: "200px",
                maxWidth: "100%",
                minWidth: 0,
                textOverflow: "ellipsis",
                padding: "6px 32px 6px 10px",
                borderRadius: "6px",
                border: "1px solid var(--border)",
                backgroundColor: "var(--surface)",
                color: "var(--text-strong)",
                fontSize: "14px",
                cursor: "pointer",
              }}
            >
              <option value="">All Lands</option>
              {availableLands.map((land) => (
                <option key={land} value={land}>
                  {land}
                </option>
              ))}
            </select>
          </div>

          {/* Spacer pushes sort to the right when room allows */}
          <div style={{ flex: "1 1 0%", minWidth: "8px" }} />

          {/* Sort Dropdown */}
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span style={{ fontSize: "13px", color: "var(--text-muted)" }}>Sort:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortOption)}
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid var(--border)",
                backgroundColor: "var(--surface)",
                color: "var(--text-strong)",
                fontSize: "14px",
                cursor: "pointer",
              }}
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Section jump links — both sections stay rendered (not tabs).
            Entertainment link only when that section has visible entries. */}
        {visibleEntertainment.length > 0 && (
          <nav className="section-jump" aria-label="Page sections">
            <a href="#attractions">Attractions</a>
            <a href="#entertainment">Entertainment</a>
          </nav>
        )}

        {/* Attractions Grid / List */}
        <h2
          id="attractions"
          className="wait-section"
          style={{ fontSize: "16px", fontWeight: 700, color: "var(--text-strong)", margin: "0 0 10px" }}
        >
          Attractions
        </h2>
        <div className="wait-grid">
          {isLoading ? (
            Array.from({ length: 9 }).map((_, i) => (
              <SkeletonCard key={i} />
            ))
          ) : filteredAttractions.length === 0 ? (
            <div className="wait-empty">
              No attractions match your filters.
            </div>
          ) : (
            filteredAttractions.map((attraction) => (
              <AttractionCard key={attraction.id} attraction={attraction} />
            ))
          )}
        </div>

        {/* Results Summary + last-updated trust affordance */}
        {!isLoading && (
          <div
            style={{
              marginTop: "10px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "4px",
            }}
          >
            <div
              style={{
                fontSize: "13px",
                color: "var(--text-faint)",
              }}
            >
              Showing {filteredAttractions.length} attraction
              {filteredAttractions.length !== 1 ? "s" : ""}
            </div>
            <div
              style={{
                fontSize: "12px",
                color: "var(--text-faint)",
              }}
            >
              {dataSource === "live" ? "Live" : "Mock"} &bull; Updated{" "}
              {lastUpdated != null
                ? new Date(lastUpdated).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })
                : "\u2014"}
            </div>
          </div>
        )}

        {entertainmentSectionKeys(partyOrder).map((k) => (
          <Fragment key={k}>{sectionNodes[k]}</Fragment>
        ))}
        {/* ---- Planned Closures (Refurbishments) ---- */}
        {(() => {
          const now = new Date();
          const timingOrder = { ACTIVE: 0, UPCOMING: 1, ENDED: 2 } as const;
          const refurbs = Array.from(PLANNED_CLOSURES.entries())
            .map(([key, entry]) => ({
              key,
              entry,
              timing: getClosureTiming(entry.dateRange, now, entry.closureType),
              startKey: entry.dateRange?.slice(0, 10) ?? "",
            }))
            .filter(
              ({ entry, timing }) =>
                entry.parkId === selectedPark &&
                (!selectedLand || entry.land === selectedLand) &&
                timing !== "ENDED",
            )
            .sort((a, b) => {
              const ta = timingOrder[a.timing];
              const tb = timingOrder[b.timing];
              if (ta !== tb) return ta - tb;
              return a.startKey.localeCompare(b.startKey);
            });
          if (refurbs.length === 0) return null;
          return (
            <div style={{ marginTop: "20px" }}>
              <h2
                style={{
                  fontSize: "16px",
                  fontWeight: 700,
                  color: "var(--text-strong)",
                  marginBottom: "10px",
                }}
              >
                Planned Closures
              </h2>
              <div
                style={{
                  border: "1px solid var(--border-soft)",
                  borderRadius: "8px",
                  overflow: "hidden",
                }}
              >
                {refurbs.map(({ key, entry, timing }) => (
                  <div
                    key={key}
                    style={{
                      padding: "12px 16px",
                      borderBottom: "1px solid var(--border-soft)",
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: "0 8px",
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 600,
                        fontSize: "15px",
                        color: "var(--text-strong)",
                        lineHeight: "1.3",
                        flex: "1 1 auto",
                        order: 1,
                      }}
                    >
                      {entry.name}
                    </div>
                    {entry.land && (
                      <div
                        style={{
                          fontSize: "13px",
                          color: "var(--text-muted)",
                          marginTop: "2px",
                          flex: "0 0 100%",
                          order: 3,
                        }}
                      >
                        {entry.land}
                      </div>
                    )}
                    {(entry.dateRange || entry.closureType === "PERMANENT") && (
                      <div
                        style={{
                          fontSize: "12px",
                          color: "var(--text-muted)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          backgroundColor: "var(--surface-muted)",
                          border: "1px solid var(--border-soft)",
                          whiteSpace: "nowrap",
                          flex: "0 0 auto",
                          order: 2,
                        }}
                      >
                        {formatClosureDateRangeForDisplay(entry.dateRange, entry.reopeningLabel, entry.closureType)}
                      </div>
                    )}
                    {timing === "UPCOMING" && (
                      <div
                        style={{
                          fontSize: "12px",
                          color: "var(--info-fg)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          backgroundColor: "var(--info-bg)",
                          border: "1px solid var(--info-border)",
                          whiteSpace: "nowrap",
                          flex: "0 0 auto",
                          order: 2,
                        }}
                      >
                        Upcoming Closure
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
      </div>

      {/* Attribution — Queue-Times (live data enabled) and ThemeParks.wiki (showtimes and/or park hours presented) */}
      {(queueTimesPresented || showtimesPresented || parkHoursPresented) && (
        <div
          style={{
            marginTop: "16px",
            padding: "0 16px",
            textAlign: "center",
            fontSize: "12px",
            lineHeight: 1.5,
            color: "var(--text-faint)",
          }}
        >
          {queueTimesPresented && (
            <>
              Wait times powered by{" "}
              <a
                href="https://queue-times.com"
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "var(--text-muted)", textDecoration: "underline" }}
              >
                Queue-Times.com
              </a>
            </>
          )}
          {queueTimesPresented && (showtimesPresented || parkHoursPresented) && " • "}
          {(showtimesPresented || parkHoursPresented) && (
            <>
              {parkHoursPresented && showtimesPresented ? "Park hours and showtimes" : parkHoursPresented ? "Park hours" : "Showtimes"} powered by{" "}
              <ThemeParksAttribution
                linkOnly
                style={{ fontSize: "inherit", color: "var(--text-muted)", opacity: 1, textDecoration: "underline" }}
              />
            </>
          )}
        </div>
      )}
      <BackToTopButton />
    </>
  );
}
