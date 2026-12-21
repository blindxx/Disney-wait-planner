/**
 * tomScheduleContext.ts — Phase 12.7 Ask Tom Schedule Intelligence (server-only).
 *
 * Enriches the server-side /api/tom/ask request with provider-backed schedule
 * context, strictly through DWP's normalized services:
 *   - exact-date park hours  → parkHoursService.getParkHoursForDate()
 *   - current-day showtimes  → entertainmentShowtimesService.getParkEntertainmentShowtimes()
 * Tom and the planner snapshot never touch ThemeParks.wiki. The planner
 * snapshot stays a compact local read-only summary: this module only READS
 * its `days[].date`, `days[].park`, `dayAutoFallbacks` and `plans` — the
 * existing effective-day-park authority (manual park, else Auto/fallback) —
 * and never invents a park/date resolution of its own.
 *
 * Fetch bounding (no broad provider fetching):
 *   - only days with a valid date that is resort-local today or later, with an
 *     effective park, are considered (past/invalid dates make no provider call);
 *   - (park, date) pairs are deduped, ordered soonest-first, and capped at
 *     MAX_HOURS_TARGETS; days beyond the cap are listed as `not_fetched`;
 *   - showtimes are fetched (one park-wide call, no per-show calls) only for
 *     parks with a planner day dated resort-local TODAY, capped at
 *     MAX_SHOWTIME_PARKS. Entries are limited to that park's curated active DWP
 *     Entertainment with an explicit "mapped" ThemeParks mapping, whether or
 *     not planned; provider-only and unmapped entries are never sent.
 *
 * Showtimes are TODAY-ONLY: a future planner date never receives showtimes
 * (and today's /live performances are never relabelled as another date's).
 *
 * Failure semantics: provider failure/partial/unpublished data is passed
 * through as the normalized non-confident status (`unavailable`,
 * `not_yet_available`, incomplete showtimes). Nothing is fabricated; a thrown
 * service error degrades that one target to `unavailable`.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { getResortLocalDate } from "./resortTime";
import { resolveSeasonalNameLookup, seasonalLookupMessage, type SeasonalNameLookup } from "./seasonalEntertainmentDisplayNames";
import { PARK_LABELS, PARK_TO_RESORT, isValidParkId } from "./parkMetadata";
import { comparePlannerDateToResortToday } from "./resortTime";
import { resolveCanonicalIdentity } from "./plannerContextSnapshot";
import { ENTERTAINMENT_PLACES } from "./entertainmentSuggestions";
import { getEntertainmentProviderMapping } from "./themeParksEntertainmentMapping";
import { getParkHoursForDate } from "./parkHoursService";
import { getParkEntertainmentShowtimes } from "./entertainmentShowtimesService";
import { THEMEPARKS_ATTRIBUTION_NAME, THEMEPARKS_ATTRIBUTION_URL } from "./themeParksProviders";
import { getPlannerPublishedScheduleFacts, type PlannerScheduleItemInput } from "./plannerPublishedSchedule";
import type { ParkDateHours, ParkHoursWindow } from "./parkHours";
import type { ParkEntertainmentShowtimes } from "./entertainmentShowtimes";

export const MAX_HOURS_TARGETS = 4;
export const MAX_SHOWTIME_PARKS = 2;
/**
 * Phase 14.6C published_performances limits: Tom's deployed parser reads only the first 8 days and the first 8
 * shows per day (tom-morrow-bot `_SCHEDULE_PUB_MAX_DAYS` / `_SCHEDULE_PUB_MAX_SHOWS`), so DWP never sends more.
 */
export const MAX_PUBLISHED_DAYS = 8;
export const MAX_PUBLISHED_SHOWS = 8;
export const PUBLISHED_PERFORMANCES_SOURCE = "Official Disney schedule via Disney Wait Planner";

export interface TomScheduleWindow {
  type: string;
  description: string | null;
  opens: string;
  closes: string;
}

export interface TomScheduleHoursEntry {
  dayId: string;
  dayLabel: string;
  date: string;
  park: ParkId;
  parkName: string;
  /** "hours" | "closed" | "not_yet_available" | "unavailable" (normalized; verbatim) */
  status: ParkDateHours["status"];
  unavailableReason: ParkDateHours["unavailableReason"];
  /** Primary park-hours windows, resort-local (empty unless status "hours"). */
  operating: TomScheduleWindow[];
  /** Provider-described supplemental windows; meaning only as the provider's own type/description says. */
  additional: TomScheduleWindow[];
  stale: boolean;
}

export interface TomScheduleShowtimeEntry {
  name: string;
  /** upcoming | all_passed | none_posted | unavailable | unmapped */
  status: string;
  /** Today's known performances, resort-local start times. */
  times: Array<{ time: string; passed: boolean }>;
  /** True when the known list may be partial. */
  incomplete: boolean;
}

/**
 * Tom's validated `published_performances` contract (tom-morrow-bot #198): official, date-specific schedule from
 * DWP's 14.6B resolver — NOT provider data. `performance` = the official schedule lists the date (`times: []` =
 * confirmed date-only, times not published); `no_performance` = a COMPLETE official schedule does not list it;
 * `unknown` = nothing official is known for that date (never "does not perform"). Only these fields are sent.
 */
export interface TomPublishedShow {
  name: string;
  state: "performance" | "no_performance" | "unknown";
  /** performance only: resort-local 24h "HH:mm"; required list there ([] = date-only). */
  times?: string[];
  performer_label?: string;
  performers?: string[];
  note?: string;
}
export interface TomPublishedDay {
  dayId: string;
  dayLabel: string;
  /** Exact planner date, resort-local YYYY-MM-DD. */
  date: string;
  /** The show's canonical park (the planner day's effective park for catalog shows of that park). */
  park: ParkId;
  shows: TomPublishedShow[];
}
export interface TomPublishedPerformances {
  scope: "date_specific";
  source: string;
  days: TomPublishedDay[];
}

export interface TomScheduleContext {
  source: "ThemeParks.wiki via Disney Wait Planner";
  attribution: { name: string; url: string };
  hours: TomScheduleHoursEntry[];
  /** Days with a dated effective park that were not fetched (cap reached). */
  not_fetched: Array<{ dayId: string; date: string; park: ParkId }>;
  entertainment_showtimes?: {
    scope: "today_only";
    parks: Array<{
      park: ParkId;
      parkName: string;
      localDate: string;
      stale: boolean;
      /** Set when the provider call failed outright: no showtimes known. */
      error: string | null;
      entries: TomScheduleShowtimeEntry[];
    }>;
  };
  /** Official date-specific schedules (Phase 14.6C). Absent when no planner day has a covered show to report. */
  published_performances?: TomPublishedPerformances;
  note: string;
}

export interface TomScheduleDeps {
  /** Fixed clock (deterministic DEV tests). */
  instant?: Date;
  /** Injectable clock, read again after provider work (rollover DEV tests). Wins over `instant`. */
  now?: () => Date;
  getHours?: (parkId: ParkId, date: string) => Promise<ParkDateHours>;
  getShowtimes?: (parkId: ParkId) => Promise<ParkEntertainmentShowtimes>;
}

interface Target {
  dayId: string;
  dayLabel: string;
  date: string;
  park: ParkId;
  resort: ResortId;
  today: boolean;
  index: number;
}

const NOTE =
  "Schedule data is provider-published and may change. Only statuses 'hours' and 'closed' are confirmed; 'not_yet_available' and 'unavailable' mean the schedule is NOT known — do not state hours for them. Entertainment showtimes cover today only; no showtimes are available for any other date.";

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Effective day park from the snapshot's own authority: manual days[].park, else dayAutoFallbacks. */
function effectivePark(day: Record<string, unknown>, fallbacks: Record<string, unknown> | null): ParkId | null {
  const manual = typeof day.park === "string" ? day.park : null;
  if (manual && isValidParkId(manual)) return manual;
  const id = typeof day.id === "string" ? day.id : null;
  const auto = id && fallbacks && Object.prototype.hasOwnProperty.call(fallbacks, id) ? fallbacks[id] : null;
  return typeof auto === "string" && isValidParkId(auto) ? auto : null;
}

function targetsFromPlanner(planner: Record<string, unknown>, instant: Date): Target[] {
  const days = Array.isArray(planner.days) ? planner.days : [];
  const fallbacks = obj(planner.dayAutoFallbacks);
  const out: Target[] = [];
  days.forEach((d, index) => {
    const day = obj(d);
    if (!day || typeof day.id !== "string" || typeof day.date !== "string") return;
    const park = effectivePark(day, fallbacks);
    if (!park) return;
    const resort = PARK_TO_RESORT[park] as ResortId;
    const rel = comparePlannerDateToResortToday(resort, day.date, instant);
    if (rel !== "today" && rel !== "future") return; // past / invalid: no provider call
    out.push({ dayId: day.id, dayLabel: typeof day.label === "string" ? day.label : day.id, date: day.date, park, resort, today: rel === "today", index });
  });
  return out.sort((a, b) => (a.date === b.date ? a.index - b.index : a.date < b.date ? -1 : 1));
}

const windowOut = (w: ParkHoursWindow): TomScheduleWindow => ({ type: w.type, description: w.description, opens: w.opens, closes: w.closes });

function hoursEntry(t: Target, h: ParkDateHours): TomScheduleHoursEntry {
  const confirmed = h.status === "hours";
  return {
    dayId: t.dayId, dayLabel: t.dayLabel, date: t.date, park: t.park, parkName: PARK_LABELS[t.park],
    status: h.status,
    unavailableReason: h.unavailableReason,
    operating: confirmed ? h.operating.map(windowOut) : [],
    additional: confirmed || h.status === "closed" ? h.additional.map(windowOut) : [],
    stale: h.stale,
  };
}

const unavailableHours = (t: Target): TomScheduleHoursEntry => ({
  dayId: t.dayId, dayLabel: t.dayLabel, date: t.date, park: t.park, parkName: PARK_LABELS[t.park],
  status: "unavailable", unavailableReason: "request_failed", operating: [], additional: [], stale: false,
});

/**
 * Canonical identities of the park's curated active DWP Entertainment entries
 * (ENTERTAINMENT_PLACES) that the explicit, park-qualified ThemeParks mapping
 * marks "mapped" (unmapped entries have no provider showtimes to fetch and are
 * never fabricated). No fuzzy/name-based provider matching; provider-only
 * entities are never in this set.
 */
function mappedEntertainmentIdentities(park: ParkId, resort: ResortId): Set<string> {
  const ids = new Set<string>();
  for (const place of ENTERTAINMENT_PLACES) {
    if (place.parkId !== park) continue;
    if (getEntertainmentProviderMapping(place.name, park)?.disposition !== "mapped") continue;
    ids.add(resolveCanonicalIdentity(place.name, "entertainment", resort, ""));
  }
  return ids;
}

type ShowtimeParkEntry = NonNullable<TomScheduleContext["entertainment_showtimes"]>["parks"][number];

/**
 * One park-wide showtimes fetch (no per-show calls) for `expectedDate`, limited
 * to the `wanted` mapped curated identities. Shared by the planner-derived
 * enrichment and the planner-independent lookup so both apply identical
 * today-only, rollover and filtering rules. Returns null when the result must
 * be discarded: the actual resort-local date (read AFTER the provider work) or
 * the provider payload's own localDate is no longer `expectedDate`.
 */
async function fetchParkShowtimesEntry(
  park: ParkId,
  resort: ResortId,
  expectedDate: string,
  wanted: Set<string>,
  getShowtimes: (parkId: ParkId) => Promise<ParkEntertainmentShowtimes>,
  clock: () => Date,
): Promise<ShowtimeParkEntry | null> {
  let st: ParkEntertainmentShowtimes | null = null;
  try { st = await getShowtimes(park); } catch { st = null; }
  // Never trust a date derived from a frozen request-start instant.
  if (getResortLocalDate(resort, clock()) !== expectedDate) return null;
  if (st && st.localDate !== expectedDate) return null;
  return {
    park, parkName: PARK_LABELS[park], localDate: expectedDate,
    stale: st?.stale ?? false,
    error: st ? (st.error ? st.error.kind : null) : "unavailable",
    entries: st ? st.entries
      .filter((e) => wanted.has(resolveCanonicalIdentity(e.dwpName, "entertainment", resort, "")))
      .map((e) => ({
        name: e.dwpName, status: e.status,
        times: e.performances.map((p) => ({ time: p.localTime, passed: p.passed })),
        incomplete: e.incomplete,
      })) : [],
  };
}

const PUBLISHED_NOTE =
  " published_performances is Disney's OFFICIAL date-specific schedule (not provider showtimes): 'unknown' means no official schedule is published for that date, never that the show does not perform.";

/**
 * Official date-specific `published_performances` for the planner's dated (today-or-future) days, built ONLY from
 * the 14.6B resolver via the shared planner facts: the day's planned covered shows (any state) plus the park's
 * other covered shows with a CONFIRMED state (performance / no_performance). Unknown is sent only for planned
 * shows. Deduped per (day, park), soonest-first, bounded to Tom's limits. Pure; undefined when nothing to report.
 */
function buildPublishedPerformances(targets: Target[], planner: Record<string, unknown>, instant: Date): TomPublishedPerformances | undefined {
  const plans = Array.isArray(planner.plans) ? planner.plans : [];
  const days: TomPublishedDay[] = [];
  const seenDay = new Set<string>();
  for (const t of targets) {
    if (days.length >= MAX_PUBLISHED_DAYS) break;
    if (seenDay.has(t.dayId)) continue;
    seenDay.add(t.dayId);
    const items: PlannerScheduleItemInput[] = [];
    for (const p of plans) {
      const it = obj(p);
      if (it && it.dayId === t.dayId && typeof it.name === "string") items.push({ name: it.name, type: typeof it.type === "string" ? it.type : undefined });
    }
    const facts = getPlannerPublishedScheduleFacts(t.date, t.park, t.resort, items, instant, undefined, ["performance", "no_performance"]);
    const byPark = new Map<ParkId, TomPublishedShow[]>();
    for (const f of facts) {
      const show: TomPublishedShow = { name: f.name, state: f.state };
      if (f.state === "performance") {
        show.times = [...f.times];
        if (f.performers.length > 0) { show.performer_label = f.performerLabel; show.performers = [...f.performers]; }
        if (f.note) show.note = f.note;
      }
      byPark.set(f.parkId, [...(byPark.get(f.parkId) ?? []), show]);
    }
    for (const [park, shows] of byPark) {
      if (days.length >= MAX_PUBLISHED_DAYS) break;
      days.push({ dayId: t.dayId, dayLabel: t.dayLabel, date: t.date, park, shows: shows.slice(0, MAX_PUBLISHED_SHOWS) });
    }
  }
  return days.length > 0 ? { scope: "date_specific", source: PUBLISHED_PERFORMANCES_SOURCE, days } : undefined;
}

/**
 * Build the `context.schedule` object for a Tom request from the (already
 * sanitized) planner context, or null when nothing schedule-relevant exists.
 * Never throws.
 */
export async function buildTomScheduleContext(
  plannerContext: Record<string, unknown> | undefined,
  deps: TomScheduleDeps = {},
): Promise<TomScheduleContext | null> {
  try {
    if (!plannerContext) return null;
    const fixed = deps.instant;
    const clock = deps.now ?? (fixed ? () => fixed : () => new Date());
    const instant = clock();
    // Production services get NO frozen instant: each reads its own clock after
    // its provider fetch, so a request crossing resort-local midnight never
    // normalizes a late response against the request-start day.
    const getHours = deps.getHours ?? ((p: ParkId, d: string) => getParkHoursForDate(p, d));
    const getShowtimes = deps.getShowtimes ?? ((p: ParkId) => getParkEntertainmentShowtimes(p, { skipHistory: true }));

    const targets = targetsFromPlanner(plannerContext, instant);
    if (targets.length === 0) return null;

    // Hours: one fetch per distinct (park, date); days sharing it reuse the result.
    const seen = new Set<string>();
    const fetchTargets: Target[] = [];
    const notFetched: TomScheduleContext["not_fetched"] = [];
    for (const t of targets) {
      const k = `${t.park}:${t.date}`;
      if (seen.has(k)) { fetchTargets.push(t); continue; }
      if (seen.size >= MAX_HOURS_TARGETS) { notFetched.push({ dayId: t.dayId, date: t.date, park: t.park }); continue; }
      seen.add(k);
      fetchTargets.push(t);
    }
    const cache = new Map<string, Promise<ParkDateHours | null>>();
    const hours = await Promise.all(fetchTargets.map(async (t) => {
      const k = `${t.park}:${t.date}`;
      if (!cache.has(k)) cache.set(k, getHours(t.park, t.date).catch(() => null));
      const h = await cache.get(k);
      return h ? hoursEntry(t, h) : unavailableHours(t);
    }));

    // Showtimes: today-only, for parks with a resort-local TODAY planner day,
    // covering the park's mapped curated Entertainment (planned or not).
    const todayByPark = new Map<ParkId, Target[]>();
    for (const t of targets) if (t.today) todayByPark.set(t.park, [...(todayByPark.get(t.park) ?? []), t]);
    const showParks: NonNullable<TomScheduleContext["entertainment_showtimes"]>["parks"] = [];
    // The cap bounds provider fetch ATTEMPTS, so a response discarded below
    // (rollover/date validation) still consumes it.
    let showtimeAttempts = 0;
    for (const [park, ts] of todayByPark) {
      if (showtimeAttempts >= MAX_SHOWTIME_PARKS) break;
      // Skip (without consuming the attempt cap) parks with no mapped curated
      // Entertainment: there is nothing the provider could answer for them.
      const wanted = mappedEntertainmentIdentities(park, ts[0].resort);
      if (wanted.size === 0) continue;
      showtimeAttempts++;
      const entry = await fetchParkShowtimesEntry(park, ts[0].resort, ts[0].date, wanted, getShowtimes, clock);
      if (entry) showParks.push(entry);
    }

    // Official date-specific schedules: synchronous (no provider call) and isolated — a failure here never
    // affects hours/showtimes.
    let published: TomPublishedPerformances | undefined;
    try { published = buildPublishedPerformances(targets, plannerContext, instant); } catch { published = undefined; }

    return {
      source: "ThemeParks.wiki via Disney Wait Planner",
      attribution: { name: THEMEPARKS_ATTRIBUTION_NAME, url: THEMEPARKS_ATTRIBUTION_URL },
      hours,
      not_fetched: notFetched,
      ...(showParks.length > 0 ? { entertainment_showtimes: { scope: "today_only" as const, parks: showParks } } : {}),
      ...(published ? { published_performances: published } : {}),
      note: published ? NOTE + PUBLISHED_NOTE : NOTE,
    };
  } catch {
    return null;
  }
}

/**
 * Overall deadline for OPTIONAL schedule enrichment at the Tom proxy boundary.
 * 3 s: long enough for warm-cache and typical single-call provider responses
 * (hours cache 15 min, live 60 s), short enough that a slow/stalled provider
 * (per-call timeout is 8 s, and calls can chain) never dominates Tom latency.
 */
export const SCHEDULE_ENRICHMENT_DEADLINE_MS = 3_000;

/**
 * Race buildTomScheduleContext against a deadline. Resolves null (Tom proceeds
 * with no schedule context and no ThemeParks attribution) on timeout or
 * rejection. A late completion is discarded: the build promise has its own
 * catch handler (no unhandled rejection) and its result is never read again.
 */
export async function buildTomScheduleContextWithDeadline(
  plannerContext: Record<string, unknown> | undefined,
  opts: { deadlineMs?: number; build?: typeof buildTomScheduleContext; deps?: TomScheduleDeps } = {},
): Promise<TomScheduleContext | null> {
  const build = opts.build ?? buildTomScheduleContext;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async () => build(plannerContext, opts.deps))().catch(() => null);
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), opts.deadlineMs ?? SCHEDULE_ENRICHMENT_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Tom reports which supplied context its answer actually consumed via an
 * optional `context_used` string array (top-level or under `meta`) on its
 * response; "schedule" means the answer used the supplied `context.schedule`.
 * DWP never parses the question or answer text to guess this.
 */
export const TOM_SCHEDULE_USED_SIGNAL = "schedule";
/**
 * Tom reports `"published_schedule"` when an answer used `published_performances` (official Disney data). It is a
 * DIFFERENT signal from "schedule" and is deliberately not an attribution trigger: `scheduleUsedByAnswer` only
 * honors "schedule", so official schedule answers never carry ThemeParks attribution.
 */
export const TOM_PUBLISHED_USED_SIGNAL = "published_schedule";

/**
 * ThemeParks attribution applies only when schedule data carrying provider
 * facts was supplied AND Tom reports the answer used it. Merely attaching
 * schedule context (e.g. a planner-only answer) never attributes.
 */
export function scheduleUsedByAnswer(schedule: TomScheduleContext | null, upstream: unknown): boolean {
  if (!scheduleHasProviderData(schedule)) return false;
  const body = obj(upstream);
  if (!body) return false;
  const lists = [body.context_used, obj(body.meta)?.context_used];
  return lists.some((l) => Array.isArray(l) && l.includes(TOM_SCHEDULE_USED_SIGNAL));
}

/**
 * True when the schedule carries at least one provider-confirmed fact (so
 * ThemeParks attribution applies): confirmed/closed/not-yet-available hours
 * (the normalizer emits not_yet_available only from successful provider
 * coverage), known showtimes, or
 * a complete valid-empty (`none_posted`) showtime answer. Unavailable,
 * incomplete and error states are not confirmed provider data.
 */
export function scheduleHasProviderData(s: TomScheduleContext | null): boolean {
  if (!s) return false;
  return (
    s.hours.some((h) => h.status === "hours" || h.status === "closed" || h.status === "not_yet_available") ||
    (s.entertainment_showtimes?.parks.some((p) => !p.error && p.entries.some((e) => e.times.length > 0 || (e.status === "none_posted" && !e.incomplete))) ?? false)
  );
}

// ---------------------------------------------------------------------------
// Phase 12.8.1 — planner-independent, targeted showtimes lookup for Tom.
// ---------------------------------------------------------------------------

/** Tom's own deadline for a targeted lookup (a primary request, unlike optional enrichment; provider calls time out at 8 s). */
export const TOM_SHOWTIMES_LOOKUP_DEADLINE_MS = 6_000;

/**
 * Signal Tom puts in its response `context_used` when its answer used a
 * targeted showtimes lookup result with `meta.provider_backed === true`.
 * `/api/tom/ask` then returns ThemeParks attribution (see route).
 */
export const TOM_SHOWTIMES_LOOKUP_USED_SIGNAL = "dwp_showtimes_lookup";

export interface TomShowtimesLookupShow {
  /** Echo of the structured `show` input. */
  input: string;
  /** True when it resolved to exactly one mapped curated entry of the park. */
  matched: boolean;
  /** Canonical DWP name when matched. */
  name: string | null;
  /** Phase 15.5A: set when `input` is a seasonal act name; `before_run` / `outside_confirmed_run` means the act is not performing today (no entries are returned). */
  seasonal?: { act: string; canonicalName: string; status: "in_run" | "before_run" | "outside_confirmed_run"; runStart: string | null; runEnd: string | null; message: string };
}

export interface TomShowtimesLookup {
  source: "ThemeParks.wiki via Disney Wait Planner";
  attribution: { name: string; url: string };
  scope: "today_only";
  park: ParkId;
  parkName: string;
  /** Resort-local date these showtimes are for (always today). */
  localDate: string;
  /** Provider failure kind when no showtimes are known; null otherwise. */
  error: string | null;
  stale: boolean;
  entries: TomScheduleShowtimeEntry[];
  requested_show?: TomShowtimesLookupShow;
  meta: {
    ok: true;
    /** True iff confirmed provider facts are present (attribution applies when the answer uses them). */
    provider_backed: boolean;
    count: number;
  };
  note: string;
}

export type TomShowtimesLookupResult =
  | { ok: true; data: TomShowtimesLookup }
  | { ok: false; status: 400; error: string };

const LOOKUP_NOTE =
  "Today-only (resort-local) showtimes for DWP's curated, provider-mapped Entertainment in this park. Entries with status 'unavailable' or incomplete=true are NOT confirmed — do not state complete schedules for them; never infer times. 'passed' times are already over. Shows absent from entries have no provider-backed schedule here (unmapped or not curated): say the schedule is unavailable, do not guess. Cite ThemeParks.wiki when using provider-backed times.";

/**
 * Planner-independent targeted lookup: today's mapped curated Entertainment
 * showtimes for ONE structured, canonical ParkId. Tom resolves natural-language
 * park/show identification; DWP validates structured input only and never
 * inspects a question. Optional `show` narrows to one mapped curated entry,
 * matched through the same canonical resolver as planner items (names/aliases;
 * ambiguity or no match → `matched:false`, empty entries; never a guess).
 * Reuses getParkEntertainmentShowtimes() (cached park-wide provider call).
 * Never throws; a provider failure/timeout is a 200 with `error` set.
 */
export async function lookupTomParkShowtimes(
  parkInput: unknown,
  showInput: unknown,
  deps: { instant?: Date; now?: () => Date; getShowtimes?: TomScheduleDeps["getShowtimes"]; deadlineMs?: number } = {},
): Promise<TomShowtimesLookupResult> {
  if (typeof parkInput !== "string" || !isValidParkId(parkInput)) {
    return { ok: false, status: 400, error: "Missing or invalid park (expected one of: mk, epcot, hs, ak, disneyland, dca)" };
  }
  if (showInput !== undefined && showInput !== null && (typeof showInput !== "string" || showInput.trim().length === 0 || showInput.length > 120)) {
    return { ok: false, status: 400, error: "Invalid show" };
  }
  const park = parkInput;
  const resort = PARK_TO_RESORT[park] as ResortId;
  const fixed = deps.instant;
  const clock = deps.now ?? (fixed ? () => fixed : () => new Date());
  const getShowtimes = deps.getShowtimes ?? ((p: ParkId) => getParkEntertainmentShowtimes(p, { skipHistory: true }));
  const localDate = getResortLocalDate(resort, clock());

  let wanted = mappedEntertainmentIdentities(park, resort);
  let requested: TomShowtimesLookupShow | undefined;
  let seasonal: SeasonalNameLookup | null = null;
  if (typeof showInput === "string") {
    const key = resolveCanonicalIdentity(showInput.trim(), "entertainment", resort, "");
    const hit = wanted.has(key);
    wanted = hit ? new Set([key]) : new Set();
    seasonal = resolveSeasonalNameLookup(park, showInput.trim(), localDate);
    if (seasonal && seasonal.status !== "in_run") wanted = new Set(); // the act is not on its stage today: no provider fetch, no other act's times
    const name = hit
      ? ENTERTAINMENT_PLACES.find((pl) => pl.parkId === park && resolveCanonicalIdentity(pl.name, "entertainment", resort, "") === key)?.name ?? null
      : null;
    requested = { input: showInput.trim(), matched: hit && name !== null, name };
    if (seasonal) {
      requested.seasonal = { act: seasonal.displayName, canonicalName: seasonal.canonicalName, status: seasonal.status, runStart: seasonal.runStart, runEnd: seasonal.runEnd, message: seasonalLookupMessage(seasonal) };
    }
  }

  let entry: ShowtimeParkEntry | null = null;
  // No mapped identity to ask the provider about → nothing to fetch or fabricate.
  if (wanted.size > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = fetchParkShowtimesEntry(park, resort, localDate, wanted, getShowtimes, clock).catch(() => null);
    const deadline = new Promise<null>((r) => { timer = setTimeout(() => r(null), deps.deadlineMs ?? TOM_SHOWTIMES_LOOKUP_DEADLINE_MS); });
    try { entry = await Promise.race([work, deadline]); } finally { if (timer) clearTimeout(timer); }
  }
  const fetched = wanted.size > 0;
  const error = fetched ? (entry ? entry.error : "unavailable") : null;
  const entries = entry?.entries ?? [];
  const providerBacked = fetched && !!entry && !entry.error && entries.some((e) => e.times.length > 0 || (e.status === "none_posted" && !e.incomplete));
  return {
    ok: true,
    data: {
      source: "ThemeParks.wiki via Disney Wait Planner",
      attribution: { name: THEMEPARKS_ATTRIBUTION_NAME, url: THEMEPARKS_ATTRIBUTION_URL },
      scope: "today_only", park, parkName: PARK_LABELS[park],
      localDate: entry?.localDate ?? localDate,
      error, stale: entry?.stale ?? false, entries,
      ...(requested ? { requested_show: requested } : {}),
      meta: { ok: true, provider_backed: providerBacked, count: entries.length },
      note: LOOKUP_NOTE,
    },
  };
}

/** True iff Tom reports (`context_used`, top-level or under `meta`) that its answer used a targeted showtimes lookup. */
export function showtimesLookupUsedByAnswer(upstream: unknown): boolean {
  const body = obj(upstream);
  if (!body) return false;
  return [body.context_used, obj(body.meta)?.context_used].some((l) => Array.isArray(l) && l.includes(TOM_SHOWTIMES_LOOKUP_USED_SIGNAL));
}

/** DEV check (run manually; returns failing labels). Highest shared boundary: planner context → schedule context. */
export async function runDevTomScheduleContextCases(): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const NOW = new Date("2026-10-15T15:00:00Z"); // WDW Oct 15 11am; DLR Oct 15 8am
  const win = (date: string): ParkHoursWindow => ({ date, type: "OPERATING", description: null, openingTime: "", closingTime: "", opens: "9:00 AM", closes: "10:00 PM", lastUpdated: null });
  const mkHours = (parkId: ParkId, date: string, status: ParkDateHours["status"], extra: Partial<ParkDateHours> = {}): ParkDateHours => ({
    parkId, resort: PARK_TO_RESORT[parkId] as ResortId, date, localDate: "2026-10-15", asOf: NOW.toISOString(), status,
    unavailableReason: status === "unavailable" ? "request_failed" : null,
    operating: status === "hours" ? [win(date)] : [],
    additional: [], stale: false, meta: null, error: null, droppedEntries: 0, ...extra,
  });
  const asked: string[] = [];
  const hoursFor = (map: Record<string, ParkDateHours | "throw">) => async (p: ParkId, d: string) => {
    asked.push(`${p}:${d}`);
    const r = map[`${p}:${d}`];
    if (r === "throw") throw new Error("boom");
    return r ?? mkHours(p, d, "unavailable");
  };
  const showAsked: string[] = [];
  const mkShow = (parkId: ParkId, localDate: string, name: string, over: Partial<ParkEntertainmentShowtimes> = {}): ParkEntertainmentShowtimes => ({
    parkId, resort: PARK_TO_RESORT[parkId] as ResortId, localDate, asOf: NOW.toISOString(), fetchedLocalDate: localDate, stale: false, meta: null, error: null,
    entries: [
      { dwpName: name, parkId, status: "upcoming", performances: [{ startTime: "", endTime: null, localTime: "9:00 PM", type: "Performance Time", passed: false }], message: null, incomplete: false, unrecognizedTypes: [], provider: [] },
      { dwpName: "Other Show", parkId, status: "upcoming", performances: [{ startTime: "", endTime: null, localTime: "1:00 PM", type: "Performance Time", passed: false }], message: null, incomplete: false, unrecognizedTypes: [], provider: [] },
    ],
    ...over,
  });
  const getShowtimes = (name: string, over: Partial<ParkEntertainmentShowtimes> = {}) => async (p: ParkId) => { showAsked.push(p); return mkShow(p, "2026-10-15", name, over); };
  const day = (id: string, date: string, park?: string) => ({ id, label: id, date, ...(park ? { park } : {}) });

  // Dated day, manual park, published hours
  let ctx = await buildTomScheduleContext({ days: [day("day-1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": mkHours("mk", "2026-10-20", "hours") }) });
  check("hours: manual-park dated day gets published hours", ctx?.hours[0]?.status === "hours" && ctx.hours[0].operating[0]?.opens === "9:00 AM" && asked.join() === "mk:2026-10-20");

  // Auto/fallback park
  asked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("day-1", "2026-10-20")], plans: [], dayAutoFallbacks: { "day-1": "epcot" } }, { instant: NOW, getHours: hoursFor({ "epcot:2026-10-20": mkHours("epcot", "2026-10-20", "hours") }) });
  check("hours: Auto/fallback day park resolves via dayAutoFallbacks", ctx?.hours[0]?.park === "epcot" && asked.join() === "epcot:2026-10-20");
  asked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("day-1", "2026-10-20", "ak")], plans: [], dayAutoFallbacks: { "day-1": "epcot" } }, { instant: NOW, getHours: hoursFor({}) });
  check("hours: manual park wins over fallback", asked.join() === "ak:2026-10-20");
  asked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("day-1", "2026-10-20")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({}) });
  check("hours: no effective park → no context, no fetch", ctx === null && asked.length === 0);
  ctx = await buildTomScheduleContext({ days: [day("day-1", "2026-10-20", "toString")], plans: [], dayAutoFallbacks: { "day-1": "constructor" } }, { instant: NOW, getHours: hoursFor({}) });
  check("hours: invalid/prototype park ids are ignored", ctx === null);

  // Status distinctions preserved; supplemental windows verbatim
  asked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk"), day("d2", "2026-10-21", "mk"), day("d3", "2026-10-22", "mk"), day("d4", "2026-10-23", "mk")], plans: [], dayAutoFallbacks: {} }, {
    instant: NOW,
    getHours: hoursFor({
      "mk:2026-10-20": mkHours("mk", "2026-10-20", "closed"),
      "mk:2026-10-21": mkHours("mk", "2026-10-21", "not_yet_available"),
      "mk:2026-10-22": mkHours("mk", "2026-10-22", "unavailable"),
      "mk:2026-10-23": mkHours("mk", "2026-10-23", "hours", { additional: [{ ...win("2026-10-23"), type: "TICKETED_EVENT", description: "Boo Bash", opens: "7:00 PM", closes: "midnight" }] }),
    }),
  });
  const st = ctx?.hours.map((h) => h.status).join();
  check("hours: Closed / Not yet available / Unavailable / hours kept distinct", st === "closed,not_yet_available,unavailable,hours");
  check("hours: non-confirmed statuses carry no windows", ctx!.hours.slice(0, 3).every((h) => h.operating.length === 0));
  check("hours: provider-described supplemental window passed verbatim", ctx!.hours[3].additional[0]?.description === "Boo Bash" && ctx!.hours[3].additional[0]?.type === "TICKETED_EVENT");

  // Fetch bounding + dedupe + past/invalid skipped
  asked.length = 0;
  const many = [day("d1", "2026-10-14", "mk"), day("d2", "2026-02-30", "mk"), day("d3", "2026-10-25", "mk"), day("d4", "2026-10-25", "mk"), day("d5", "2026-10-26", "mk"), day("d6", "2026-10-27", "mk"), day("d7", "2026-10-28", "mk"), day("d8", "2026-10-29", "mk")];
  ctx = await buildTomScheduleContext({ days: many, plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({}) });
  check("bounding: past/invalid skipped, dup (park,date) fetched once, capped at MAX", asked.length === MAX_HOURS_TARGETS && new Set(asked).size === asked.length && asked[0] === "mk:2026-10-25" && ctx!.not_fetched.length === 1 && ctx!.hours.length === 5);

  // Provider failure: rejected service → unavailable, never fabricated
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": "throw" }) });
  check("failure: thrown hours service → unavailable, no windows", ctx?.hours[0]?.status === "unavailable" && ctx.hours[0].operating.length === 0);

  // Resort-local date handling: 2026-10-16T03:00Z = WDW Oct 15 (11pm), DLR Oct 15 (8pm); 05:00Z = WDW Oct 16, DLR Oct 15
  const LATE = new Date("2026-10-16T05:00:00Z");
  asked.length = 0;
  showAsked.length = 0;
  const plan = (dayId: string, name: string) => ({ dayId, name, type: "entertainment", time: "" });
  ctx = await buildTomScheduleContext({ days: [day("w", "2026-10-15", "mk"), day("l", "2026-10-15", "disneyland")], plans: [plan("w", "Happily Ever After"), plan("l", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: LATE, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  check("resort-local: Oct 15 is past for WDW (skipped) but today for DLR", asked.join() === "disneyland:2026-10-15" && showAsked.join() === "disneyland");

  // Showtimes: today only, planned entries only
  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  const sp = ctx?.entertainment_showtimes?.parks[0];
  check("showtimes: today's planned entertainment gets today's times only (provider-only 'Other Show' excluded)", ctx?.entertainment_showtimes?.scope === "today_only" && sp?.entries.length === 1 && sp.entries[0].name === "Fantasmic!" && sp.entries[0].times[0]?.time === "9:00 PM");

  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-16", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  check("showtimes: future planner date never receives today's showtimes (no fetch, no field)", showAsked.length === 0 && ctx?.entertainment_showtimes === undefined);

  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland"), day("d2", "2026-10-16", "disneyland")], plans: [plan("d2", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  check("showtimes: entertainment planned only on a future day adds nothing beyond today's park curated schedule", ctx?.entertainment_showtimes?.parks.length === 1 && ctx.entertainment_showtimes.parks[0].localDate === "2026-10-15");
  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-14", "mk"), day("d2", "2026-10-16", "mk")], plans: [plan("d1", "Happily Ever After"), plan("d2", "Happily Ever After")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After"),
  });
  check("showtimes: only past/future planner dates → no showtime fetch or field", showAsked.length === 0 && ctx?.entertainment_showtimes === undefined);

  // Phase 12.7.1: today MK with NO planned Entertainment → mapped curated schedule (HEA unplanned)
  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "mk")], plans: [{ dayId: "d1", name: "Space Mountain", type: "attraction", time: "" }], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After"),
  });
  const mkp = ctx?.entertainment_showtimes?.parks[0];
  check("12.7.1: today MK, no planned Entertainment → mapped curated MK showtimes; Happily Ever After appears unplanned", showAsked.join() === "mk" && ctx?.entertainment_showtimes?.scope === "today_only" && mkp?.park === "mk" && mkp.entries.length === 1 && mkp.entries[0].name === "Happily Ever After" && mkp.entries[0].times[0]?.time === "9:00 PM");
  check("12.7.1: provider-only 'Other Show' stays excluded", !mkp?.entries.some((e) => e.name === "Other Show"));
  // Auto/fallback park works the same; planned Entertainment is not required
  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15")], plans: [], dayAutoFallbacks: { d1: "mk" } }, { instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After") });
  check("12.7.1: dayAutoFallbacks park drives curated showtimes", showAsked.join() === "mk" && ctx?.entertainment_showtimes?.parks[0]?.entries[0]?.name === "Happily Ever After");
  // Unmapped curated entry in the provider payload is never surfaced
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: async (p) => mkShow(p, "2026-10-15", "Wondrous Journeys"),
  });
  check("12.7.1: unmapped curated Entertainment (Wondrous Journeys) is not surfaced even if present in a payload", !(ctx?.entertainment_showtimes?.parks[0]?.entries ?? []).some((e) => e.name === "Wondrous Journeys"));

  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [{ dayId: "d1", name: "Fantasmic!", type: "attraction", time: "" }], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  check("showtimes: no planned Entertainment still fetches the park's mapped curated Entertainment (today only)", showAsked.join() === "disneyland" && ctx?.entertainment_showtimes?.parks[0]?.entries.map((e) => e.name).join() === "Fantasmic!");

  // Showtime failure / partial degrade safely
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: async () => { throw new Error("x"); },
  });
  check("failure: thrown showtimes service → unavailable, no times", ctx?.entertainment_showtimes?.parks[0]?.error === "unavailable" && ctx.entertainment_showtimes.parks[0].entries.length === 0);
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { error: { kind: "timeout", message: "t" }, entries: [{ dwpName: "Fantasmic!", parkId: p, status: "unavailable", performances: [], message: "Showtimes unavailable", incomplete: true, unrecognizedTypes: [], provider: [] }] }),
  });
  check("failure: provider showtime error passes through as unavailable/incomplete", ctx?.entertainment_showtimes?.parks[0]?.error === "timeout" && ctx.entertainment_showtimes.parks[0].entries[0].status === "unavailable" && ctx.entertainment_showtimes.parks[0].entries[0].incomplete === true && !scheduleHasProviderData(ctx));
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: async (p) => mkShow(p, "2026-10-14", "Fantasmic!"),
  });
  check("showtimes: provider payload for a different local date is dropped", ctx?.entertainment_showtimes === undefined);

  // Legacy time-suffixed Entertainment name resolves through the canonical path
  showAsked.length = 0;
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic 9pm")], dayAutoFallbacks: {} }, {
    instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
  });
  check("legacy: 'Fantasmic 9pm' matches canonical Fantasmic! and triggers today's showtimes", showAsked.join() === "disneyland" && ctx?.entertainment_showtimes?.parks[0]?.entries.map((e) => e.name).join() === "Fantasmic!");

  // none_posted attribution
  const noneEntry = (status: string, incomplete: boolean) => ({ dwpName: "Fantasmic!", parkId: "disneyland" as ParkId, status: status as never, performances: [], message: null, incomplete, unrecognizedTypes: [], provider: [] });
  const noneCtx = async (entry: ReturnType<typeof noneEntry>, over: Partial<ParkEntertainmentShowtimes> = {}) =>
    buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
      instant: NOW, getHours: hoursFor({}), getShowtimes: async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { entries: [entry], ...over }),
    });
  check("attribution: complete none_posted counts as provider data", scheduleHasProviderData(await noneCtx(noneEntry("none_posted", false))));
  check("attribution: incomplete none_posted does not", !scheduleHasProviderData(await noneCtx(noneEntry("none_posted", true))));
  check("attribution: unavailable entry does not", !scheduleHasProviderData(await noneCtx(noneEntry("unavailable", true))));
  check("attribution: provider error does not", !scheduleHasProviderData(await noneCtx(noneEntry("none_posted", false), { error: { kind: "timeout", message: "t" } })));

  // Midnight rollover: request starts 11:59pm WDW Oct 15; clock is past midnight after provider work
  {
    const times = [new Date("2026-10-16T03:59:00Z"), new Date("2026-10-16T04:01:00Z")];
    let i = 0;
    const now = () => times[Math.min(i++, times.length - 1)];
    // clock() reads: [0] start, [1] post-fetch recheck
    showAsked.length = 0;
    ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "mk")], plans: [plan("d1", "Happily Ever After")], dayAutoFallbacks: {} }, {
      now, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After"),
    });
    check("rollover: fetch started before midnight, finished after → yesterday's showtimes NOT attached", showAsked.join() === "mk" && ctx?.entertainment_showtimes === undefined);
    // Same request fully before midnight still attaches
    ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "mk")], plans: [plan("d1", "Happily Ever After")], dayAutoFallbacks: {} }, {
      now: () => new Date("2026-10-16T03:59:00Z"), getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After"),
    });
    check("rollover: no crossing → showtimes attached", ctx?.entertainment_showtimes?.parks.length === 1);
    // DLR is still Oct 15 at the same instant (8:01pm), so no rollover there
    i = 0;
    ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-15", "disneyland")], plans: [plan("d1", "Fantasmic!")], dayAutoFallbacks: {} }, {
      now, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!"),
    });
    check("rollover: resort-local — DLR unaffected by WDW midnight", ctx?.entertainment_showtimes?.parks.length === 1);
  }

  // Fetch cap counts attempts: discarded (rollover) responses still consume it
  {
    const times = [new Date("2026-10-16T03:59:00Z")];
    let reads = 0;
    const now = () => (reads++ === 0 ? times[0] : new Date("2026-10-16T04:01:00Z"));
    showAsked.length = 0;
    ctx = await buildTomScheduleContext({
      days: [day("a", "2026-10-15", "mk"), day("b", "2026-10-15", "epcot"), day("c", "2026-10-15", "hs"), day("d", "2026-10-15", "ak")],
      plans: [plan("a", "Happily Ever After"), plan("b", "Luminous The Symphony of Us"), plan("c", "Fantasmic!"), plan("d", "Festival of the Lion King")], dayAutoFallbacks: {},
    }, { now, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After") });
    check("showtime cap: discarded rollover responses still consume MAX_SHOWTIME_PARKS attempts", showAsked.length === MAX_SHOWTIME_PARKS && ctx?.entertainment_showtimes === undefined);
  }

  // Deadline boundary
  {
    const sample = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": mkHours("mk", "2026-10-20", "hours") }) });
    const fast = await buildTomScheduleContextWithDeadline({}, { deadlineMs: 50, build: async () => sample });
    check("deadline: enrichment finishing in time is returned", fast === sample && sample !== null);
    let lateResolve: (v: TomScheduleContext | null) => void = () => {};
    const slow = new Promise<TomScheduleContext | null>((r) => { lateResolve = r; });
    const t0 = Date.now();
    const timedOut = await buildTomScheduleContextWithDeadline({}, { deadlineMs: 30, build: () => slow });
    check("deadline: exceeding it → null (no schedule/attribution) promptly", timedOut === null && Date.now() - t0 < 1000 && !scheduleHasProviderData(timedOut));
    lateResolve(sample); // late completion must be inert
    await new Promise((r) => setTimeout(r, 10));
    check("deadline: late completion is discarded", timedOut === null);
    const rejected = await buildTomScheduleContextWithDeadline({}, { deadlineMs: 50, build: async () => { throw new Error("boom"); } });
    check("deadline: rejection → null, no throw", rejected === null);
    const syncThrow = await buildTomScheduleContextWithDeadline({}, { deadlineMs: 50, build: () => { throw new Error("sync"); } });
    check("deadline: synchronous throw → null", syncThrow === null);
    let lateReject: (e: Error) => void = () => {};
    const slowReject = new Promise<TomScheduleContext | null>((_, rej) => { lateReject = rej; });
    const t1 = await buildTomScheduleContextWithDeadline({}, { deadlineMs: 20, build: () => slowReject });
    lateReject(new Error("late")); // would be an unhandled rejection if not caught
    await new Promise((r) => setTimeout(r, 10));
    check("deadline: late rejection after timeout is handled", t1 === null);
  }

  // Answer-use attribution gating
  {
    const withData = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": mkHours("mk", "2026-10-20", "hours") }) });
    const noData = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({}) });
    check("answer-use: schedule attached but answer did not use it (planner-only) → no attribution", scheduleHasProviderData(withData) && !scheduleUsedByAnswer(withData, { answer: "You have 3 plans." }) && !scheduleUsedByAnswer(withData, { answer: "x", context_used: ["planner"] }));
    check("answer-use: Tom reports schedule used → attribution (top-level or meta)", scheduleUsedByAnswer(withData, { context_used: ["planner", "schedule"] }) && scheduleUsedByAnswer(withData, { meta: { context_used: ["schedule"] } }));
    check("answer-use: used signal without provider-backed schedule data → no attribution", !scheduleUsedByAnswer(noData, { context_used: ["schedule"] }) && !scheduleUsedByAnswer(null, { context_used: ["schedule"] }));
    check("answer-use: malformed signals ignored", !scheduleUsedByAnswer(withData, null) && !scheduleUsedByAnswer(withData, { context_used: "schedule" }) && !scheduleUsedByAnswer(withData, { meta: "schedule" }));
  }

  // Unmapped curated Entertainment never fabricates schedule entries
  {
    showAsked.length = 0;
    ctx = await buildTomScheduleContext({ days: [day("a", "2026-10-15", "disneyland")], plans: [plan("a", "Wondrous Journeys")], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Wondrous Journeys") });
    check("unmapped: planning an unmapped item surfaces no entry for it (only mapped curated park entries)", showAsked.join() === "disneyland" && !(ctx?.entertainment_showtimes?.parks[0]?.entries ?? []).some((e) => e.name === "Wondrous Journeys" || e.name === "Other Show"));
    showAsked.length = 0;
    ctx = await buildTomScheduleContext({ days: [day("a", "2026-10-15", "mk")], plans: [plan("a", "Mickey's Most Merriest Celebration"), plan("a", "Happily Ever After 9pm")], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({}), getShowtimes: getShowtimes("Happily Ever After") });
    check("unmapped: legacy time-suffixed planned item still resolves to its mapped identity", showAsked.join() === "mk" && ctx?.entertainment_showtimes?.parks[0]?.entries.map((e) => e.name).join() === "Happily Ever After");
  }

  // Attribution: not_yet_available is provider-backed; unavailable is not
  const hoursOnly = async (st: ParkDateHours["status"]) => buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": mkHours("mk", "2026-10-20", st) }) });
  check("attribution: not_yet_available counts as provider data", scheduleHasProviderData(await hoursOnly("not_yet_available")));
  check("attribution: unavailable does not", !scheduleHasProviderData(await hoursOnly("unavailable")));
  check("attribution: closed still counts", scheduleHasProviderData(await hoursOnly("closed")));

  // Attribution gating + malformed input
  ctx = await buildTomScheduleContext({ days: [day("d1", "2026-10-20", "mk")], plans: [], dayAutoFallbacks: {} }, { instant: NOW, getHours: hoursFor({ "mk:2026-10-20": mkHours("mk", "2026-10-20", "hours") }) });
  check("attribution: present, and provider data detected", ctx?.attribution.name === THEMEPARKS_ATTRIBUTION_NAME && scheduleHasProviderData(ctx));
  check("input: undefined / malformed planner context → null", (await buildTomScheduleContext(undefined)) === null && (await buildTomScheduleContext({ days: "x", plans: 5 })) === null);
  // Phase 12.8.1 — planner-independent targeted lookup
  {
    const lk = async (park: unknown, show?: unknown, gs?: TomScheduleDeps["getShowtimes"], extra: { now?: () => Date; deadlineMs?: number } = {}) =>
      lookupTomParkShowtimes(park, show, { instant: NOW, getShowtimes: gs ?? getShowtimes("Fantasmic!"), ...extra });
    showAsked.length = 0;
    let r = await lk("hs", undefined, getShowtimes("Fantasmic!"));
    check("12.8.1: explicit HS needs no planner; today-only mapped entries, Fantasmic! present", r.ok && showAsked.join() === "hs" && r.data.scope === "today_only" && r.data.localDate === "2026-10-15" && r.data.entries.some((e) => e.name === "Fantasmic!") && !r.data.entries.some((e) => e.name === "Other Show") && r.data.meta.provider_backed);
    for (const p of ["mk", "epcot", "hs", "ak", "disneyland", "dca"]) {
      showAsked.length = 0;
      const pr = await lk(p, undefined, async (pid) => { showAsked.push(pid); return mkShow(pid, "2026-10-15", "Nothing"); });
      check(`12.8.1: park ${p} accepted, single park-wide fetch`, pr.ok && pr.data.park === p && showAsked.length <= 1);
    }
    for (const bad of [undefined, null, "", "MK", "toString", "constructor", "__proto__", "magic kingdom", 5, ["mk"]]) {
      showAsked.length = 0;
      const br = await lk(bad as unknown);
      check(`12.8.1: invalid park ${JSON.stringify(bad)} → 400, no fetch`, !br.ok && br.status === 400 && showAsked.length === 0);
    }
    check("12.8.1: invalid show types → 400", !(await lk("mk", 5)).ok && !(await lk("mk", "  ")).ok);
    showAsked.length = 0;
    r = await lk("mk", "Happily Ever After 9pm", getShowtimes("Happily Ever After"));
    check("12.8.1: show narrows via canonical resolver (legacy time suffix)", r.ok && r.data.requested_show?.matched === true && r.data.requested_show.name === "Happily Ever After" && r.data.entries.length === 1);
    showAsked.length = 0;
    r = await lk("mk", "Totally Unknown Show");
    check("12.8.1: unknown show → matched:false, empty entries, no provider fetch, no arbitrary selection", r.ok && r.data.requested_show?.matched === false && r.data.entries.length === 0 && showAsked.length === 0 && !r.data.meta.provider_backed);
    showAsked.length = 0;
    r = await lk("mk", "Fantasmic!");
    check("12.8.1: show from a different park does not match", r.ok && r.data.requested_show?.matched === false && showAsked.length === 0);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-15", "Wondrous Journeys"));
    check("12.8.1: unmapped/provider-only never surfaced", r.ok && !r.data.entries.some((e) => e.name === "Wondrous Journeys" || e.name === "Other Show"));
    r = await lk("disneyland", undefined, async () => { throw new Error("x"); });
    check("12.8.1: thrown service → error unavailable, no times, not provider-backed", r.ok && r.data.error === "unavailable" && r.data.entries.length === 0 && !r.data.meta.provider_backed);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { error: { kind: "timeout", message: "t" }, entries: [{ dwpName: "Fantasmic!", parkId: p, status: "unavailable", performances: [], message: null, incomplete: true, unrecognizedTypes: [], provider: [] }] }));
    check("12.8.1: provider error passes through; not provider-backed", r.ok && r.data.error === "timeout" && r.data.entries[0]?.status === "unavailable" && !r.data.meta.provider_backed);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { stale: true }));
    check("12.8.1: stale flag preserved", r.ok && r.data.stale === true);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { entries: [{ dwpName: "Fantasmic!", parkId: p, status: "none_posted", performances: [], message: null, incomplete: false, unrecognizedTypes: [], provider: [] }] }));
    check("12.8.1: complete none_posted is provider-backed; incomplete is not", r.ok && r.data.meta.provider_backed && r.data.entries[0].times.length === 0);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-15", "Fantasmic!", { entries: [{ dwpName: "Fantasmic!", parkId: p, status: "none_posted", performances: [], message: null, incomplete: true, unrecognizedTypes: [], provider: [] }] }));
    check("12.8.1: incomplete none_posted not provider-backed", r.ok && !r.data.meta.provider_backed);
    r = await lk("disneyland", undefined, async (p) => mkShow(p, "2026-10-14", "Fantasmic!"));
    check("12.8.1: provider payload for another local date discarded → unavailable", r.ok && r.data.error === "unavailable" && r.data.entries.length === 0);
    {
      let i = 0;
      const now = () => (i++ === 0 ? new Date("2026-10-16T03:59:00Z") : new Date("2026-10-16T04:01:00Z"));
      r = await lk("mk", undefined, getShowtimes("Happily Ever After"), { now });
      check("12.8.1: resort-local midnight rollover during fetch → yesterday's times discarded", r.ok && r.data.error === "unavailable" && r.data.entries.length === 0 && r.data.localDate === "2026-10-15");
      r = await lookupTomParkShowtimes("disneyland", undefined, { now: () => new Date("2026-10-16T04:01:00Z"), getShowtimes: async (p) => mkShow(p, "2026-10-15", "Fantasmic!") });
      check("12.8.1: DLR date is its own resort-local day (Oct 15 at 04:01Z)", r.ok && r.data.localDate === "2026-10-15" && r.data.entries.length === 1);
    }
    r = await lk("mk", undefined, () => new Promise<ParkEntertainmentShowtimes>(() => {}), { deadlineMs: 30 });
    check("12.8.1: stalled provider → bounded by deadline, unavailable", r.ok && r.data.error === "unavailable" && r.data.entries.length === 0);
    check("12.8.1: attribution always present on responses", r.ok && r.data.attribution.name === THEMEPARKS_ATTRIBUTION_NAME);
    check("12.8.1: lookup answer-use signal", showtimesLookupUsedByAnswer({ context_used: ["dwp_showtimes_lookup"] }) && showtimesLookupUsedByAnswer({ meta: { context_used: ["dwp_showtimes_lookup"] } }) && !showtimesLookupUsedByAnswer({ context_used: ["schedule"] }) && !showtimesLookupUsedByAnswer(null));
  }

  // Phase 14.6C published_performances: official, date-specific schedules (14.6B resolver) in Tom's merged contract
  // (tom-morrow-bot #198). `tomAccepts` mirrors Tom's `_schedule_parse_published` validation so a DWP payload Tom would
  // drop (or partly drop) fails here.
  {
    const CPR = "Candlelight Processional", DOB = "Disney on Broadway Concert Series", GR = "Garden Rocks Concert Series";
    const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    const tomAccepts = (pp: TomPublishedPerformances | undefined): boolean => {
      if (!pp || pp.scope !== "date_specific" || !pp.source?.trim() || !Array.isArray(pp.days) || pp.days.length === 0 || pp.days.length > 8) return false;
      return pp.days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && typeof d.park === "string" && d.park.trim() !== "" && typeof d.dayId === "string" &&
        d.shows.length > 0 && d.shows.length <= 8 && d.shows.every((sh) => typeof sh.name === "string" && sh.name.trim() !== "" &&
          (sh.state === "performance" ? Array.isArray(sh.times) && sh.times.every((t) => HHMM.test(t)) : sh.times === undefined && sh.performers === undefined) &&
          Object.keys(sh).every((k) => ["name", "state", "times", "performer_label", "performers", "note"].includes(k))) &&
        Object.keys(d).sort().join() === "date,dayId,dayLabel,park,shows");
    };
    const build = (days: ReturnType<typeof day>[], plans: Array<Record<string, unknown>> = [], instant = NOW) => {
      showAsked.length = 0;
      return buildTomScheduleContext({ days, plans, dayAutoFallbacks: {} }, { instant, getHours: hoursFor({}), getShowtimes: getShowtimes("Fantasmic!") });
    };
    const shows = (c: TomScheduleContext | null, i = 0) => c?.published_performances?.days[i]?.shows ?? [];

    // Positive: exact date/park/show/times/performers; contract-only fields; source; provider paths untouched.
    let c = await build([day("d1", "2027-01-20", "epcot")]);
    const pd = c?.published_performances?.days[0];
    check("14.6C: positive day carries exact dayId/date/park, canonical show, official times and performers", !!pd && pd.dayId === "d1" && pd.date === "2027-01-20" && pd.park === "epcot" &&
      pd.shows.length === 1 && pd.shows[0].name === DOB && pd.shows[0].state === "performance" && pd.shows[0].times?.join() === "17:15,18:30,19:45" &&
      pd.shows[0].performer_label === "Featuring" && pd.shows[0].performers?.join() === "Ashley Brown,Josh Strickland");
    check("14.6C: scope/source set and the payload passes Tom's validation", c?.published_performances?.scope === "date_specific" && c.published_performances.source === PUBLISHED_PERFORMANCES_SOURCE && tomAccepts(c?.published_performances));
    check("14.6C: top-level keys add only published_performances; no showtimes fetched/sent for a future date (today-only unchanged)", Object.keys(c ?? {}).sort().join() === "attribution,hours,not_fetched,note,published_performances,source" &&
      showAsked.length === 0 && !c?.entertainment_showtimes && /today only/.test(c?.note ?? "") && /never that the show does not perform/.test(c?.note ?? ""));
    check("14.6C: hours still fetched for the same day (park hours unchanged)", c?.hours.length === 1 && c.hours[0].date === "2027-01-20");

    // Negative: confirmed non-performance (complete record, no times/performers keys); unplanned unknown shows are not sent.
    c = await build([day("d1", "2026-03-10", "epcot")], [], new Date("2026-03-01T17:00:00Z"));
    check("14.6C: negative day is sent as no_performance with no times/performers", shows(c).length === 1 && shows(c)[0].name === GR && shows(c)[0].state === "no_performance" &&
      shows(c)[0].times === undefined && shows(c)[0].performers === undefined && tomAccepts(c?.published_performances));

    // Unknown: planned only; never confirmed non-performance; no ghost times; unplanned unknown omitted entirely.
    c = await build([day("d1", "2027-04-17", "epcot")], [{ dayId: "d1", name: "Candlelight 5:00 PM", type: "entertainment" }]);
    check("14.6C: planned show with no published schedule is unknown (annotated name resolves), with no times", shows(c).length === 1 && shows(c)[0].name === CPR && shows(c)[0].state === "unknown" &&
      shows(c)[0].times === undefined && tomAccepts(c?.published_performances));
    c = await build([day("d1", "2027-04-17", "epcot")]);
    check("14.6C: unplanned unknown shows are omitted (no published block at all)", c?.published_performances === undefined && !JSON.stringify(c).includes("published_performances"));

    // Finale (15.3): inherits the run's official times; keeps the source note; no performer fields.
    c = await build([day("d1", "2027-02-27", "epcot")]);
    check("15.3: Broadway finale sends the official run times (17:15/18:30/19:45), the source note and no performer fields", shows(c)[0]?.state === "performance" && shows(c)[0].times?.join() === "17:15,18:30,19:45" &&
      shows(c)[0].performers === undefined && /Newsies/.test(shows(c)[0].note ?? "") && tomAccepts(c?.published_performances));

    // Year boundary + several days: exact dates only, no carry-forward across seasons.
    c = await build([day("a", "2026-12-30", "epcot"), day("b", "2026-12-31", "epcot"), day("c", "2027-01-20", "epcot")],
      [{ dayId: "b", name: "Candlelight Processional", type: "entertainment" }], new Date("2026-12-01T17:00:00Z"));
    const dd = c?.published_performances?.days ?? [];
    check("14.6C: year boundary — Dec 30 performs, Dec 31 (planned) unknown, Jan 20 2027 Broadway", dd.length === 3 && dd[0].date === "2026-12-30" && dd[0].shows[0].state === "performance" && dd[0].shows[0].performers?.length === 1 &&
      dd[1].date === "2026-12-31" && dd[1].shows[0].state === "unknown" && dd[2].date === "2027-01-20" && dd[2].shows[0].name === DOB && tomAccepts(c?.published_performances));

    // Park/identity matching: other-park days get nothing; a planned covered show keeps its own canonical park.
    c = await build([day("m", "2027-01-20", "mk")]);
    check("14.6C: a Magic Kingdom day gets no published schedule (covered shows are EPCOT)", c?.published_performances === undefined);
    c = await build([day("m", "2026-12-01", "mk")], [{ dayId: "m", name: "Candlelight Processional", type: "entertainment" }], new Date("2026-11-19T17:00:00Z"));
    check("14.6C: a planned EPCOT show on another park's day is sent with its own canonical park", c?.published_performances?.days.length === 1 && c.published_performances.days[0].park === "epcot" && c.published_performances.days[0].dayId === "m");
    c = await build([day("p", "2026-10-01", "epcot"), day("bad", "2027-02-30", "epcot")], [], NOW);
    check("14.6C: past and invalid planner dates are never sent", c?.published_performances === undefined);

    // Dedupe and Tom's limits (8 days, 8 shows/day).
    const many = Array.from({ length: 10 }, (_v, i) => day(`d${i}`, `2027-01-${String(15 + i).padStart(2, "0")}`, "epcot"));
    c = await build([...many, day("d0", "2027-01-15", "epcot")]);
    const ids = (c?.published_performances?.days ?? []).map((d) => d.dayId);
    check("14.6C: bounded to 8 days, soonest first, one entry per day id", ids.length === MAX_PUBLISHED_DAYS && new Set(ids).size === ids.length && ids[0] === "d0" && ids[7] === "d7" && tomAccepts(c?.published_performances));
    check("14.6C: day cap is Tom's cap (8) and shows/day cap is 8", MAX_PUBLISHED_DAYS === 8 && MAX_PUBLISHED_SHOWS === 8 && (c?.published_performances?.days ?? []).every((d) => d.shows.length <= MAX_PUBLISHED_SHOWS));
    c = await build([day("x", "2027-01-20", "epcot"), day("y", "2027-01-20", "epcot")]);
    check("14.6C: distinct planner days on the same date each get their own entry", c?.published_performances?.days.map((d) => d.dayId).join() === "x,y");

    // Malformed planner data never throws or disturbs hours; official data never reads provider showtimes.
    c = await build([day("d1", "2027-01-20", "epcot")], [{ dayId: "d1", name: 7, type: {} }, { dayId: "d1" }, { dayId: 5, name: "Candlelight Processional" }, null as unknown as Record<string, unknown>, { dayId: "d1", name: "Garden Rocks", type: 3 }]);
    check("14.6C: malformed plan items are ignored (the one valid planned show still resolves); context and hours still built", c !== null && c.hours.length === 1 &&
      shows(c).map((x) => `${x.name}:${x.state}`).join() === `${GR}:unknown,${DOB}:performance` && tomAccepts(c?.published_performances));

    // Attribution: official context_used never triggers provider attribution; "schedule" behavior is unchanged.
    const withHours = await buildTomScheduleContext({ days: [day("d1", "2027-01-20", "epcot")], plans: [], dayAutoFallbacks: {} },
      { instant: NOW, getHours: hoursFor({ "epcot:2027-01-20": mkHours("epcot", "2027-01-20", "hours") }), getShowtimes: getShowtimes("Fantasmic!") });
    check("14.6C: provider data present + Tom reports only published_schedule → no ThemeParks attribution", scheduleHasProviderData(withHours) &&
      !scheduleUsedByAnswer(withHours, { context_used: [TOM_PUBLISHED_USED_SIGNAL] }) && !scheduleUsedByAnswer(withHours, { meta: { context_used: ["published_schedule"] } }) && TOM_PUBLISHED_USED_SIGNAL === "published_schedule");
    check("14.6C: reporting both signals still attributes via 'schedule' only; published alone never does", scheduleUsedByAnswer(withHours, { context_used: ["schedule", "published_schedule"] }) &&
      !scheduleHasProviderData({ ...(await build([day("d1", "2027-01-20", "epcot")]))!, hours: [] }));
  }

  return failures;
}
