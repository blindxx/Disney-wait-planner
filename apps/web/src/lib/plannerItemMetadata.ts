/**
 * plannerItemMetadata.ts — shared planner location/lifecycle contract.
 *
 * A single read-only lookup that, given a planner item's name + type +
 * resort, returns normalized canonical identity/location/lifecycle metadata
 * for later My Plans presentation. This module owns no attraction/dining/
 * entertainment data of its own — it only dispatches to each domain's
 * existing authoritative accessor (getAttractionContext/getDiningContext/
 * getEntertainmentContext), honoring AGENTS.md's "Single maintained source
 * of truth" invariant. Extend the relevant domain source (legacyAttractions.ts/
 * diningSuggestions.ts/entertainmentSuggestions.ts) when metadata is missing —
 * never add a parallel catalog, alias map, or location table here.
 *
 * Each domain accessor already resolves active-first, legacy-fallback (see
 * their own doc comments), so this contract inherits that behavior for free:
 * a still-current identity resolves `lifecycle: "active"`, a permanently
 * closed/replaced one resolves `lifecycle: "legacy"`, and an unrecognized
 * name resolves with every optional field omitted — never invented metadata.
 *
 * Location shape: `parkId` + `land` together give "park + finer location
 * when maintained"; when a domain has no land for that identity, `land` is
 * simply omitted, leaving `parkId` alone as the park-only fallback. EPCOT
 * World Showcase attractions/dining/entertainment already share the single
 * maintained "World Showcase" land label (no pavilion granularity) via their
 * own catalogs, so no special-casing is needed here. `nonParkLocation` is
 * populated only when the identity has no single-park identity at all (e.g.
 * a Disney Springs restaurant or a resort-hotel dining location) — sourced
 * from the domain's own maintained `location` field, never invented.
 *
 * Deliberately does NOT read plannedClosures.ts: lifecycle here is the
 * canonical identity's own active/legacy status, not refurbishment/closure
 * timing (see AGENTS.md's Wait/closure correctness section on why those stay
 * separate). Refurbishment/closure window integration is a later, independent
 * slice — out of scope here.
 *
 * Structurally ready for a future Experience/seasonal item type: the
 * dispatch below is a switch over PlannerItemType, and an unrecognized/future
 * type simply falls through to the same "no invented metadata" bare result
 * as an unknown name, requiring no changes here to stay correct until that
 * type is actually implemented.
 *
 * EXP.2 also added resolvePlannerItemEffectiveType() to this module — a
 * distinct, prior concern from getPlannerItemMetadata() above: given a plan
 * item's raw/stored type, name, and (optional) resort, it resolves which
 * PlannerItemType the item should actually be treated as (trusting an
 * explicit stored type, applying the narrow historical Entertainment→
 * Experience reclassification override for three approved identities, and
 * otherwise falling back to name-based inference). Callers resolve the
 * effective type first, then pass it into getPlannerItemMetadata() as
 * usual. See that function's own doc comment for the full precedence.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import type { PlannerItemType } from "./plansTransfer";
import { findAlternateVariantByPlannerName, expandVariantWaitRows } from "./attractionVariants";
import { ALIASES_DLR, lookupWait, normalizeKey, stripAnnotations, type WaitEntry } from "./plansMatching";
import { devNormalizeQueueTimesResponse } from "./liveWaitApi";
import { getAttractionContext, isReclassifiedFromEntertainmentAttraction } from "./legacyAttractions";
import { getDiningContext, inferPlannerItemType } from "./diningSuggestions";
import { getEntertainmentContext } from "./entertainmentSuggestions";
import { getExperienceContext, resolveExperienceKey, isReclassifiedFromEntertainmentKey } from "./experienceSuggestions";

/** Lifecycle status of a resolved canonical identity. */
export type PlannerItemLifecycle = "active" | "legacy";

export type PlannerItemMetadata = {
  /** The planner item type this metadata was resolved for. */
  type: PlannerItemType;
  /** Resort this lookup was scoped to. */
  resortId: ResortId;
  /** Recognized canonical display name — omitted for an unknown/custom name. */
  canonicalName?: string;
  /** Theme park, when the identity has one. */
  parkId?: ParkId;
  /** Themed land/area within the park, when maintained. */
  land?: string;
  /**
   * Canonical non-park location (resort hotel, Downtown Disney, Disney
   * Springs, etc.), only when the identity has no single-park identity.
   * Never set alongside `parkId`.
   */
  nonParkLocation?: string;
  /**
   * "active" for a current identity, "legacy" for a permanently closed/
   * replaced one recognized only so historical plan items keep resolving.
   * Omitted entirely for an unrecognized name — never guessed.
   */
  lifecycle?: PlannerItemLifecycle;
};

// ---------------------------------------------------------------------------
// EXP.2 — shared effective-type resolver
// ---------------------------------------------------------------------------

// Duplicated locally rather than imported/exported (mirrors the same
// deliberate duplication already present in plans/page.tsx,
// plannerContextSnapshot.ts, and crossDayChecks.ts — see their own copies'
// doc comments): strips a trailing time-like suffix (e.g. "9pm", "9:00 PM",
// "21:00") from a name before type lookup only, so an old imported/restored
// item like "Fantasmic 9pm" still resolves by its activity name. Never
// touches the stored/display name, only this module's own lookup key.
export function stripTrailingTimeForInference(name: string): string {
  return name
    .replace(/\s*\b\d{1,2}(:\d{2})?\s*(am|pm)\b\s*$/i, "")
    .replace(/\s*\b\d{1,2}:\d{2}\s*$/, "")
    .trim();
}

/**
 * Resolves a planner item's effective PlannerItemType from its stored/
 * imported raw type value, current name, and (when known) resort. The
 * single authoritative resolver for "what type should this item actually be
 * treated as" — supersedes the near-identical resolveHydratedPlannerItemType/
 * resolveImportedPlannerItemType (formerly in plans/page.tsx) and
 * resolveItemType (formerly in plannerContextSnapshot.ts), which
 * independently reimplemented this same precedence. Every hydration/import/
 * restore/Tom-planner-context call site uses this function rather than
 * re-deriving the type locally.
 *
 * Precedence:
 *   1. Approved reclassified identity → "experience", regardless of
 *      rawType and regardless of the (optional) resort hint. Eligibility is
 *      resolved via resolveExperienceKey() (the authoritative Experience
 *      canonical/alias/containment resolver — never broad string matching)
 *      and then checked against isReclassifiedFromEntertainmentKey()
 *      (experienceSuggestions.ts), which reads the reclassifiedFromEntertainment
 *      flag carried on the catalog entries themselves (CODEX P1 fix — no
 *      duplicated canonical-name list is maintained here or anywhere else).
 *      This is the narrow historical-compatibility override: only the
 *      identities the catalog itself marks (Savi's Workshop, Droid Depot,
 *      Olaf Draws!) are affected — a maintained alias for one of them (e.g.
 *      "build a droid") resolves the same way its canonical name does,
 *      since both flow through the same resolveExperienceKey() call, while
 *      a similarly-named but unrelated custom entry is never accidentally
 *      converted.
 *
 *      CODEX P2 fix — this lookup deliberately resolves WITHOUT the resort
 *      hint (resolveExperienceKey(cleanedName), no resort argument). The
 *      migration is a permanent, identity-wide reclassification of these
 *      three names, not a resort-scoped fact — an item can be imported into
 *      a day currently scoped to a different resort than the one the
 *      activity is offered at (e.g. a historical "Olaf Draws!" entertainment
 *      item imported into a DLR-scoped day, even though Olaf Draws! is a
 *      WDW-only offering), and the override must still apply. Resolving with
 *      a resort would incorrectly gate a permanent identity fact behind
 *      transient destination context, letting a stale explicit
 *      "entertainment" type survive. Savi's Workshop and Droid Depot exist
 *      identically-named at both resorts, so this introduces no ambiguity:
 *      EXPERIENCE_PLACES normalizes both resorts' entries to the same
 *      canonical key, and resolveExperienceKey() without a resort simply
 *      skips the (irrelevant, for this check) per-resort validation step —
 *      it still requires an exact/alias/containment match against the real
 *      catalog, so unrelated names are never swept in.
 *      Phase 12 analogue: an explicit "entertainment" raw type on an
 *      attraction the catalog flags reclassifiedFromEntertainment (Tiki
 *      Room, Country Bear, PhilharMagic, Turtle Talk) resolves to
 *      "attraction" (isReclassifiedFromEntertainmentAttraction()).
 *   2. An explicit, already-trusted stored type — "dining", "entertainment",
 *      or "experience" — is preserved as-is. ("attraction" is deliberately
 *      NOT trusted here: it has always been the universal pre-Phase-9
 *      default/omitted value, so it is treated the same as a missing type
 *      and re-inferred below — this mirrors the exact behavior every
 *      superseded implementation already had.)
 *   3. Otherwise, name-based inference via inferPlannerItemType()
 *      (diningSuggestions.ts) — the same existing authoritative resolver
 *      Add/Edit and manual entry already use. This tier legitimately uses
 *      the resort hint (e.g. to disambiguate a resort-scoped entertainment
 *      alias like "Halloween Parade") — only the permanent-identity check in
 *      step 1 above is resort-independent.
 */
export function resolvePlannerItemEffectiveType(
  rawType: unknown,
  name: string,
  resort?: ResortId,
): PlannerItemType {
  const cleanedName = stripTrailingTimeForInference(name);

  // Identity-wide: never scoped to `resort` — see step 1's doc comment above.
  const reclassificationKey = resolveExperienceKey(cleanedName);
  if (reclassificationKey && isReclassifiedFromEntertainmentKey(reclassificationKey)) {
    return "experience";
  }

  // Phase 12: identity-wide Entertainment→Attraction override. A stored/
  // imported "entertainment" type for one of the reclassified attractions
  // resolves as "attraction". Only an explicit "entertainment" raw type is
  // overridden (a dining/experience raw type is left to its own precedence).
  if (rawType === "entertainment" && isReclassifiedFromEntertainmentAttraction(cleanedName)) {
    return "attraction";
  }

  if (rawType === "dining" || rawType === "entertainment" || rawType === "experience") {
    return rawType;
  }

  return inferPlannerItemType(cleanedName, resort);
}

/**
 * Resolve normalized planner metadata for a plan item's current name + type
 * + resort. See the module doc comment above for the full contract.
 */
export function getPlannerItemMetadata(
  name: string,
  type: PlannerItemType,
  resort: ResortId,
): PlannerItemMetadata {
  // Defense in depth for callers holding a raw stored type: a historical
  // "entertainment" item for a Phase 12 reclassified attraction resolves as
  // an attraction (same rule as resolvePlannerItemEffectiveType).
  if (type === "entertainment" && isReclassifiedFromEntertainmentAttraction(name)) {
    type = "attraction";
  }
  switch (type) {
    case "attraction": {
      const ctx = getAttractionContext(name, resort);
      if (!ctx) return { type, resortId: resort };
      return {
        type,
        resortId: ctx.resortId,
        canonicalName: ctx.name,
        parkId: ctx.parkId ?? undefined,
        land: ctx.land,
        lifecycle: ctx.lifecycle,
      };
    }
    case "dining": {
      const ctx = getDiningContext(name, resort);
      if (!ctx) return { type, resortId: resort };
      return {
        type,
        resortId: ctx.resortId,
        canonicalName: ctx.name,
        parkId: ctx.parkId ?? undefined,
        land: ctx.land,
        nonParkLocation: ctx.parkId ? undefined : ctx.location,
        lifecycle: ctx.lifecycle,
      };
    }
    case "entertainment": {
      const ctx = getEntertainmentContext(name, resort);
      if (!ctx) return { type, resortId: resort };
      return {
        type,
        resortId: ctx.resortId,
        canonicalName: ctx.name,
        parkId: ctx.parkId ?? undefined,
        land: ctx.land,
        nonParkLocation: ctx.parkId ? undefined : ctx.location,
        lifecycle: ctx.lifecycle,
      };
    }
    case "experience": {
      const ctx = getExperienceContext(name, resort);
      if (!ctx) return { type, resortId: resort };
      return {
        type,
        resortId: ctx.resortId,
        canonicalName: ctx.name,
        parkId: ctx.parkId ?? undefined,
        land: ctx.land,
        nonParkLocation: ctx.parkId ? undefined : ctx.location,
        lifecycle: ctx.lifecycle,
      };
    }
    default:
      // No domain resolver for this type — resolve as unknown rather than
      // guess. Structurally unreachable today (PlannerItemType is exhaustively
      // handled above), kept as a safety net for a future added type.
      return { type, resortId: resort };
  }
}

/**
 * Park used by Lightning's add/edit park-mismatch warning. The live wait map's
 * park wins when the name resolved there (unchanged behavior). An alternate
 * attraction variant (e.g. Monsters After Dark) whose OWN wait entry is
 * unavailable — closed, stale or missing provider row — still has a park
 * identity, so it falls back to the canonical planner metadata instead of
 * silently losing the warning. Wait lookup itself is unaffected (no wait →
 * no badge). Non-variant names keep their existing behavior.
 */
export function resolveMismatchAttractionPark(
  name: string,
  resort: ResortId,
  waitEntry: WaitEntry | null,
  parkIdByKey: ReadonlyMap<string, string>,
): string | undefined {
  const live = waitEntry ? parkIdByKey.get(normalizeKey(waitEntry.canonicalName)) : undefined;
  if (live) return live;
  if (!findAlternateVariantByPlannerName(normalizeKey, stripAnnotations(name))) return undefined;
  return getPlannerItemMetadata(name, "attraction", resort).parkId;
}

// ---------------------------------------------------------------------------
// Dev-only validation
// ---------------------------------------------------------------------------

/**
 * Reference test cases for getPlannerItemMetadata(). Mirrors the
 * DEV_PLAN_ALIAS_CASES convention in plansMatching.ts — not wired into CI
 * (no test runner in this repo), run manually from Node:
 *
 *   import { DEV_PLANNER_ITEM_METADATA_CASES, getPlannerItemMetadata } from "@/lib/plannerItemMetadata";
 *   for (const c of DEV_PLANNER_ITEM_METADATA_CASES) {
 *     const got = getPlannerItemMetadata(c.name, c.type, c.resort);
 *     const ok = JSON.stringify(got) === JSON.stringify(c.expected);
 *     console.log(ok ? "✓" : "✗ FAIL", c.description, got);
 *   }
 */
export const DEV_PLANNER_ITEM_METADATA_CASES: Array<{
  description: string;
  name: string;
  type: PlannerItemType;
  resort: ResortId;
  expected: PlannerItemMetadata;
}> = [
  // ---- Active attractions, WDW + DLR ----
  {
    description: "active attraction, WDW (Space Mountain, MK/Tomorrowland)",
    name: "Space Mountain",
    type: "attraction",
    resort: "WDW",
    expected: {
      type: "attraction", resortId: "WDW", canonicalName: "Space Mountain",
      parkId: "mk", land: "Tomorrowland", lifecycle: "active",
    },
  },
  {
    description: "active attraction, DLR (Space Mountain, Disneyland/Tomorrowland)",
    name: "Space Mountain",
    type: "attraction",
    resort: "DLR",
    expected: {
      type: "attraction", resortId: "DLR", canonicalName: "Space Mountain",
      parkId: "disneyland", land: "Tomorrowland", lifecycle: "active",
    },
  },
  {
    description: "active attraction alias (Aladdin -> Magic Carpets of Aladdin, WDW)",
    name: "Aladdin",
    type: "attraction",
    resort: "WDW",
    expected: {
      type: "attraction", resortId: "WDW", canonicalName: "Magic Carpets of Aladdin",
      parkId: "mk", land: "Adventureland", lifecycle: "active",
    },
  },
  // ---- EPCOT World Showcase — no pavilion granularity ----
  {
    description: "active attraction, EPCOT World Showcase (Frozen Ever After)",
    name: "Frozen Ever After",
    type: "attraction",
    resort: "WDW",
    expected: {
      type: "attraction", resortId: "WDW", canonicalName: "Frozen Ever After",
      parkId: "epcot", land: "World Showcase", lifecycle: "active",
    },
  },
  // ---- Legacy attractions, WDW + DLR (same name, different historical park/land) ----
  {
    description: "legacy attraction, WDW (Splash Mountain, MK/Frontierland)",
    name: "Splash Mountain",
    type: "attraction",
    resort: "WDW",
    expected: {
      type: "attraction", resortId: "WDW", canonicalName: "Splash Mountain",
      parkId: "mk", land: "Frontierland", lifecycle: "legacy",
    },
  },
  {
    description: "legacy attraction, DLR (Splash Mountain, Disneyland/Critter Country)",
    name: "Splash Mountain",
    type: "attraction",
    resort: "DLR",
    expected: {
      type: "attraction", resortId: "DLR", canonicalName: "Splash Mountain",
      parkId: "disneyland", land: "Critter Country", lifecycle: "legacy",
    },
  },
  {
    description: "legacy attraction alias (Ellen's Energy Adventure -> Universe of Energy, WDW)",
    name: "Ellen's Energy Adventure",
    type: "attraction",
    resort: "WDW",
    expected: {
      type: "attraction", resortId: "WDW", canonicalName: "Universe of Energy",
      parkId: "epcot", land: "World Discovery", lifecycle: "legacy",
    },
  },
  // ---- Active dining, WDW + DLR ----
  {
    description: "active dining alias (CRT -> Cinderella's Royal Table, WDW)",
    name: "CRT",
    type: "dining",
    resort: "WDW",
    expected: {
      type: "dining", resortId: "WDW", canonicalName: "Cinderella's Royal Table",
      parkId: "mk", land: "Fantasyland", lifecycle: "active",
    },
  },
  {
    description: "active dining, DLR (Blue Bayou Restaurant, Disneyland/New Orleans Square)",
    name: "Blue Bayou Restaurant",
    type: "dining",
    resort: "DLR",
    expected: {
      type: "dining", resortId: "DLR", canonicalName: "Blue Bayou Restaurant",
      parkId: "disneyland", land: "New Orleans Square", lifecycle: "active",
    },
  },
  // ---- Non-park dining location ----
  {
    description: "active dining, non-park location (Napa Rose, Grand Californian Hotel)",
    name: "Napa Rose",
    type: "dining",
    resort: "DLR",
    expected: {
      type: "dining", resortId: "DLR", canonicalName: "Napa Rose",
      nonParkLocation: "Disney's Grand Californian Hotel", lifecycle: "active",
    },
  },
  // ---- Legacy dining, WDW + DLR ----
  {
    description: "legacy dining, non-park location (Steakhouse 55, Disneyland Hotel)",
    name: "Steakhouse 55",
    type: "dining",
    resort: "DLR",
    expected: {
      type: "dining", resortId: "DLR", canonicalName: "Steakhouse 55",
      nonParkLocation: "Disneyland Hotel", lifecycle: "legacy",
    },
  },
  {
    description: "legacy dining, EPCOT World Showcase (Tokyo Dining)",
    name: "Tokyo Dining",
    type: "dining",
    resort: "WDW",
    expected: {
      type: "dining", resortId: "WDW", canonicalName: "Tokyo Dining",
      parkId: "epcot", land: "World Showcase", lifecycle: "legacy",
    },
  },
  // ---- Active entertainment, WDW + DLR ----
  {
    description: "active entertainment alias (HEA -> Happily Ever After, WDW)",
    name: "HEA",
    type: "entertainment",
    resort: "WDW",
    expected: {
      type: "entertainment", resortId: "WDW", canonicalName: "Happily Ever After",
      parkId: "mk", land: "Main Street, U.S.A.", lifecycle: "active",
    },
  },
  {
    description: "active entertainment, DLR (Fantasmic!, Disneyland/Frontierland)",
    name: "Fantasmic!",
    type: "entertainment",
    resort: "DLR",
    expected: {
      type: "entertainment", resortId: "DLR", canonicalName: "Fantasmic!",
      parkId: "disneyland", land: "Frontierland", lifecycle: "active",
    },
  },
  // ---- Legacy entertainment alias ----
  {
    description: "legacy entertainment alias (Together Forever -> full title, DLR)",
    name: "Together Forever",
    type: "entertainment",
    resort: "DLR",
    expected: {
      type: "entertainment", resortId: "DLR",
      canonicalName: "Together Forever — A Pixar Nighttime Spectacular",
      parkId: "disneyland", land: "Main Street, U.S.A.", lifecycle: "legacy",
    },
  },
  // ---- Active Experience, WDW + DLR (EXP.0) ----
  {
    description: "active experience, DLR (Bibbidi Bobbidi Boutique, Disneyland/Fantasyland)",
    name: "Bibbidi Bobbidi Boutique",
    type: "experience",
    resort: "DLR",
    expected: {
      type: "experience", resortId: "DLR", canonicalName: "Bibbidi Bobbidi Boutique",
      parkId: "disneyland", land: "Fantasyland", lifecycle: "active",
    },
  },
  {
    description: "active experience, WDW (Bibbidi Bobbidi Boutique, Magic Kingdom/Fantasyland)",
    name: "Bibbidi Bobbidi Boutique",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Bibbidi Bobbidi Boutique",
      parkId: "mk", land: "Fantasyland", lifecycle: "active",
    },
  },
  // ---- EXP.2 catalog cutover — moved Entertainment→Experience identities ----
  {
    description: "active experience, DLR (Savi's Workshop, Disneyland/Galaxy's Edge) — EXP.2 cutover",
    name: "Savi's Workshop – Handbuilt Lightsabers",
    type: "experience",
    resort: "DLR",
    expected: {
      type: "experience", resortId: "DLR", canonicalName: "Savi's Workshop – Handbuilt Lightsabers",
      parkId: "disneyland", land: "Star Wars: Galaxy’s Edge", lifecycle: "active",
    },
  },
  {
    description: "active experience, WDW (Droid Depot, Hollywood Studios/Galaxy's Edge) — EXP.2 cutover",
    name: "Droid Depot",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Droid Depot",
      parkId: "hs", land: "Star Wars: Galaxy’s Edge", lifecycle: "active",
    },
  },
  {
    description: "active experience, WDW (Olaf Draws!, Hollywood Studios/Animation Courtyard) — EXP.2 cutover",
    name: "Olaf Draws!",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Olaf Draws!",
      parkId: "hs", land: "Animation Courtyard", lifecycle: "active",
    },
  },
  {
    description: "Dec 2026 active experience, WDW (Once Upon a Studio Theater, Hollywood Studios/Animation Courtyard) — reclassified from Entertainment",
    name: "Once Upon a Studio Theater",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Once Upon a Studio Theater",
      parkId: "hs", land: "Animation Courtyard", lifecycle: "active",
    },
  },
  {
    description: "historical 'Once Upon a Studio' shorthand resolves to the canonical experience (WDW)",
    name: "Once Upon a Studio",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Once Upon a Studio Theater",
      parkId: "hs", land: "Animation Courtyard", lifecycle: "active",
    },
  },
  {
    description: "Dec 2026 active experience, WDW (Walt Disney Presents, Hollywood Studios/Animation Courtyard)",
    name: "Walt Disney Presents",
    type: "experience",
    resort: "WDW",
    expected: {
      type: "experience", resortId: "WDW", canonicalName: "Walt Disney Presents",
      parkId: "hs", land: "Animation Courtyard", lifecycle: "active",
    },
  },
  // ---- Unknown/custom — no invented metadata ----
  {
    description: "unknown/custom attraction name",
    name: "Made Up Ride Nobody Has Heard Of",
    type: "attraction",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW" },
  },
  {
    description: "unknown/custom dining name",
    name: "Some Random Snack Cart",
    type: "dining",
    resort: "DLR",
    expected: { type: "dining", resortId: "DLR" },
  },
  {
    description: "unknown/custom experience name",
    name: "Made Up Experience Nobody Has Heard Of",
    type: "experience",
    resort: "WDW",
    expected: { type: "experience", resortId: "WDW" },
  },
  {
    description: "Phase 12 reclassified Enchanted Tiki Room (WDW) with stale entertainment type -> attraction + park/land",
    name: "Enchanted Tiki Room",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Enchanted Tiki Room", parkId: "mk", land: "Adventureland", lifecycle: "active" },
  },
  {
    description: "Phase 12 reclassified Enchanted Tiki Room (DLR) with stale entertainment type -> attraction + park/land",
    name: "Enchanted Tiki Room",
    type: "entertainment",
    resort: "DLR",
    expected: { type: "attraction", resortId: "DLR", canonicalName: "Enchanted Tiki Room", parkId: "disneyland", land: "Adventureland", lifecycle: "active" },
  },
  {
    description: "Phase 12 reclassified Country Bear Musical Jamboree (WDW) with stale entertainment type -> attraction + park/land",
    name: "Country Bear Musical Jamboree",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Country Bear Musical Jamboree", parkId: "mk", land: "Frontierland", lifecycle: "active" },
  },
  {
    description: "Phase 12 reclassified Mickey's PhilharMagic (WDW) with stale entertainment type -> attraction + park/land",
    name: "Mickey's PhilharMagic",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Mickey's PhilharMagic", parkId: "mk", land: "Fantasyland", lifecycle: "active" },
  },
  {
    description: "Phase 12 reclassified Turtle Talk with Crush (WDW) with stale entertainment type -> attraction + park/land",
    name: "Turtle Talk with Crush",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Turtle Talk with Crush", parkId: "epcot", land: "World Nature", lifecycle: "active" },
  },
  {
    description: "Phase 12 reclassified Turtle Talk with Crush (DLR) with stale entertainment type -> attraction + park/land",
    name: "Turtle Talk with Crush",
    type: "entertainment",
    resort: "DLR",
    expected: { type: "attraction", resortId: "DLR", canonicalName: "Turtle Talk with Crush", parkId: "dca", land: "Hollywood Land", lifecycle: "active" },
  },
  {
    description: "historical 'Tiki Room' shorthand + stale entertainment (WDW) -> attraction + park/land",
    name: "Tiki Room",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Enchanted Tiki Room", parkId: "mk", land: "Adventureland", lifecycle: "active" },
  },
  {
    description: "historical 'Tiki Room' shorthand + stale entertainment (DLR) -> attraction + park/land",
    name: "Tiki Room",
    type: "entertainment",
    resort: "DLR",
    expected: { type: "attraction", resortId: "DLR", canonicalName: "Enchanted Tiki Room", parkId: "disneyland", land: "Adventureland", lifecycle: "active" },
  },
  {
    description: "Dec 2026 reclassified Zootopia: Better Zoogether! (WDW) with stale entertainment type -> attraction + park/land",
    name: "Zootopia: Better Zoogether!",
    type: "entertainment",
    resort: "WDW",
    expected: { type: "attraction", resortId: "WDW", canonicalName: "Zootopia: Better Zoogether!", parkId: "ak", land: "Discovery Island", lifecycle: "active" },
  },
];

/**
 * Reference test cases for resolvePlannerItemEffectiveType() — EXP.2.
 * Mirrors the DEV_PLAN_ALIAS_CASES convention in plansMatching.ts — not
 * wired into CI (no test runner in this repo), run manually from Node:
 *
 *   import { DEV_RESOLVE_PLANNER_ITEM_EFFECTIVE_TYPE_CASES, resolvePlannerItemEffectiveType } from "@/lib/plannerItemMetadata";
 *   for (const c of DEV_RESOLVE_PLANNER_ITEM_EFFECTIVE_TYPE_CASES) {
 *     const got = resolvePlannerItemEffectiveType(c.rawType, c.name, c.resort);
 *     const ok = got === c.expected;
 *     console.log(ok ? "✓" : "✗ FAIL", c.description, got);
 *   }
 *
 * Covers the full precedence order (reclassification override > explicit
 * trusted type > name inference) and guards against the override
 * broadening beyond the three approved identities.
 */
export const DEV_RESOLVE_PLANNER_ITEM_EFFECTIVE_TYPE_CASES: Array<{
  description: string;
  rawType: unknown;
  name: string;
  resort?: ResortId;
  expected: PlannerItemType;
}> = [
  // ---- Precedence 1: reclassification override wins over explicit stale type ----
  {
    description: "historical Savi's Workshop + explicit entertainment (DLR) -> experience",
    rawType: "entertainment",
    name: "Savi's Workshop – Handbuilt Lightsabers",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "historical Savi's Workshop + explicit entertainment (WDW) -> experience",
    rawType: "entertainment",
    name: "Savi's Workshop – Handbuilt Lightsabers",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "historical Droid Depot + explicit entertainment -> experience",
    rawType: "entertainment",
    name: "Droid Depot",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "historical Olaf Draws! + explicit entertainment -> experience",
    rawType: "entertainment",
    name: "Olaf Draws!",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "historical Savi's Workshop alias (\"Savi's\") + explicit entertainment, no resort -> experience",
    rawType: "entertainment",
    name: "Savi's",
    expected: "experience",
  },
  {
    description: "historical Droid Depot alias (\"build a droid\") + explicit entertainment -> experience",
    rawType: "entertainment",
    name: "build a droid",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "reclassification override applies even with no stored type at all",
    rawType: undefined,
    name: "Droid Depot",
    resort: "DLR",
    expected: "experience",
  },
  // ---- Precedence 2: explicit trusted type preserved for unrelated names ----
  {
    description: "unrelated custom item + explicit entertainment -> remains entertainment",
    rawType: "entertainment",
    name: "Some Made Up Nighttime Show",
    resort: "WDW",
    expected: "entertainment",
  },
  {
    description: "current explicit experience (Bibbidi Bobbidi Boutique) -> remains experience",
    rawType: "experience",
    name: "Bibbidi Bobbidi Boutique",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "unrelated explicit dining -> remains dining",
    rawType: "dining",
    name: "Some Random Snack Cart",
    resort: "DLR",
    expected: "dining",
  },
  {
    description: "unrelated real entertainment name + explicit entertainment -> remains entertainment",
    rawType: "entertainment",
    name: "Happily Ever After",
    resort: "WDW",
    expected: "entertainment",
  },
  // ---- Precedence 3: missing/invalid/"attraction" type falls back to name inference ----
  {
    description: "missing type on a known dining name -> inferred dining",
    rawType: undefined,
    name: "Blue Bayou Restaurant",
    resort: "DLR",
    expected: "dining",
  },
  {
    description: "stale explicit \"attraction\" on a now-Experience name -> re-inferred experience (pre-Phase-9 default is never trusted)",
    rawType: "attraction",
    name: "Droid Depot",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "unknown/custom name with no type -> defaults to attraction",
    rawType: undefined,
    name: "Made Up Ride Nobody Has Heard Of",
    resort: "WDW",
    expected: "attraction",
  },
  // ---- Similarly-named custom entries are never swept in by the override ----
  {
    description: "unrelated name merely containing \"droid\" is not reclassified",
    rawType: "entertainment",
    name: "Droid Racing Simulator Meetup",
    resort: "WDW",
    expected: "entertainment",
  },
  // ---- CODEX P1 fix — the override is scoped to the catalog's own marker,
  // not "any Experience identity"; Bibbidi Bobbidi Boutique must never
  // receive it even under a contrived stale/explicit "entertainment" type ----
  {
    description: "Bibbidi Bobbidi Boutique + contrived explicit entertainment is NOT overridden to experience (never catalog-marked)",
    rawType: "entertainment",
    name: "Bibbidi Bobbidi Boutique",
    resort: "WDW",
    expected: "entertainment",
  },
  // ---- CODEX P2 fix — the reclassification override is identity-wide and
  // must NOT depend on the (possibly mismatched) destination resort hint.
  // Olaf Draws! is WDW-only, so a DLR resort hint is exactly the scenario
  // that previously made resolveExperienceKey's per-resort validation return
  // null and let the stale "entertainment" type survive. ----
  {
    description: "historical Olaf Draws! + explicit entertainment + DLR resort hint (Olaf is WDW-only) -> experience regardless",
    rawType: "entertainment",
    name: "Olaf Draws!",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "historical Olaf Draws! + explicit entertainment + WDW resort hint -> experience",
    rawType: "entertainment",
    name: "Olaf Draws!",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "historical Olaf Draws! + explicit entertainment + no resort hint at all -> experience",
    rawType: "entertainment",
    name: "Olaf Draws!",
    expected: "experience",
  },
  {
    description: "Dec 2026 historical Once Upon a Studio Theater + explicit entertainment (WDW hint) -> experience",
    rawType: "entertainment",
    name: "Once Upon a Studio Theater",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "Dec 2026 historical Once Upon a Studio Theater + explicit entertainment + DLR hint (WDW-only) -> experience regardless",
    rawType: "entertainment",
    name: "Once Upon a Studio Theater",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "Dec 2026 historical 'Once Upon a Studio' alias + explicit entertainment, no resort -> experience",
    rawType: "entertainment",
    name: "Once Upon a Studio",
    expected: "experience",
  },
  {
    description: "Dec 2026 Walt Disney Presents with no stored type infers experience",
    rawType: undefined,
    name: "Walt Disney Presents",
    resort: "WDW",
    expected: "experience",
  },
  // Savi's Workshop and Droid Depot exist identically-named at BOTH resorts,
  // so every resort hint (including a "wrong" one, since there is none) must
  // still resolve the override for canonical name and maintained alias alike.
  {
    description: "Savi's Workshop canonical name + entertainment + DLR resort hint -> experience",
    rawType: "entertainment",
    name: "Savi's Workshop – Handbuilt Lightsabers",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "Savi's Workshop canonical name + entertainment + WDW resort hint -> experience",
    rawType: "entertainment",
    name: "Savi's Workshop – Handbuilt Lightsabers",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "Savi's Workshop maintained alias (\"handbuilt lightsabers\") + entertainment + DLR resort hint -> experience",
    rawType: "entertainment",
    name: "handbuilt lightsabers",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "Savi's Workshop maintained alias (\"handbuilt lightsabers\") + entertainment + WDW resort hint -> experience",
    rawType: "entertainment",
    name: "handbuilt lightsabers",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "Droid Depot canonical name + entertainment + DLR resort hint -> experience",
    rawType: "entertainment",
    name: "Droid Depot",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "Droid Depot canonical name + entertainment + WDW resort hint -> experience",
    rawType: "entertainment",
    name: "Droid Depot",
    resort: "WDW",
    expected: "experience",
  },
  {
    description: "Droid Depot maintained alias (\"build a droid\") + entertainment + DLR resort hint -> experience",
    rawType: "entertainment",
    name: "build a droid",
    resort: "DLR",
    expected: "experience",
  },
  {
    description: "Droid Depot maintained alias (\"build a droid\") + entertainment + WDW resort hint -> experience",
    rawType: "entertainment",
    name: "build a droid",
    resort: "WDW",
    expected: "experience",
  },
  // ---- Ordinary (non-reclassified) inference must still legitimately use
  // the resort hint — only the identity-wide override in precedence tier 1
  // became resort-independent; tier 3 name inference did not change. ----
  {
    description: "ordinary inference: resort-scoped entertainment alias (\"Halloween Parade\") resolves per DLR resort context, unaffected by the P2 fix",
    rawType: undefined,
    name: "Halloween Parade",
    resort: "DLR",
    expected: "entertainment",
  },
  {
    description: "ordinary inference: resort-scoped entertainment alias (\"Halloween Parade\") resolves per WDW resort context, unaffected by the P2 fix",
    rawType: undefined,
    name: "Halloween Parade",
    resort: "WDW",
    expected: "entertainment",
  },
  {
    description: "ordinary inference: dining name still resort-scoped as before (Blue Bayou Restaurant is DLR-only)",
    rawType: undefined,
    name: "Blue Bayou Restaurant",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Enchanted Tiki Room + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Enchanted Tiki Room",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Enchanted Tiki Room + stored entertainment (DLR) -> attraction",
    rawType: "entertainment",
    name: "Enchanted Tiki Room",
    resort: "DLR",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Country Bear Musical Jamboree + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Country Bear Musical Jamboree",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Mickey's PhilharMagic + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Mickey's PhilharMagic",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Turtle Talk with Crush + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Turtle Talk with Crush",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified Turtle Talk with Crush + stored entertainment (DLR) -> attraction",
    rawType: "entertainment",
    name: "Turtle Talk with Crush",
    resort: "DLR",
    expected: "attraction",
  },
  {
    description: "Dec 2026 reclassified Zootopia: Better Zoogether! + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Zootopia: Better Zoogether!",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "Dec 2026 reclassified Zootopia: Better Zoogether! + stored entertainment, no resort hint -> attraction",
    rawType: "entertainment",
    name: "Zootopia: Better Zoogether!",
    expected: "attraction",
  },
  {
    description: "Phase 12 Country Bear alias + stored entertainment, no resort hint -> attraction",
    rawType: "entertainment",
    name: "Country Bear Jamboree",
    expected: "attraction",
  },
  {
    description: "Phase 12 reclassified name with trailing time + stored entertainment -> attraction",
    rawType: "entertainment",
    name: "Mickey's PhilharMagic 10:30 AM",
    expected: "attraction",
  },
  {
    description: "genuine entertainment (Happily Ever After) + stored entertainment is unchanged",
    rawType: "entertainment",
    name: "Happily Ever After",
    resort: "WDW",
    expected: "entertainment",
  },
  {
    description: "historical 'Tiki Room' shorthand + stored entertainment (WDW) -> attraction",
    rawType: "entertainment",
    name: "Tiki Room",
    resort: "WDW",
    expected: "attraction",
  },
  {
    description: "historical 'Tiki Room' shorthand + stored entertainment (DLR) -> attraction",
    rawType: "entertainment",
    name: "Tiki Room",
    resort: "DLR",
    expected: "attraction",
  },
  {
    description: "historical 'Tiki Room' shorthand + stored entertainment (none) -> attraction",
    rawType: "entertainment",
    name: "Tiki Room",
    resort: undefined,
    expected: "attraction",
  },
];

// ---------------------------------------------------------------------------
// Phase 14.3.1 — Lightning mismatch park cases (run manually; returns failing labels)
// ---------------------------------------------------------------------------

const DEV_MM_NOW = new Date("2026-10-30T04:00:00Z");
const devMmTs = (minsAgo: number) => new Date(DEV_MM_NOW.getTime() - minsAgo * 60_000).toISOString();
const devMmRide = (id: number, name: string, open: boolean, wait: number, minsAgo: number) =>
  ({ id, name, is_open: open, wait_time: wait, last_updated: devMmTs(minsAgo) });
const BREAKOUT_QT = "Guardians of the Galaxy - Mission: BREAKOUT!";
const MONSTERS_QT = "Guardians of the Galaxy - Monsters After Dark";

/** Wait/park maps exactly as Lightning builds them (expanded variant rows). */
function devMmMaps(rides: ReturnType<typeof devMmRide>[]) {
  const data = expandVariantWaitRows(
    devNormalizeQueueTimesResponse({ lands: [{ id: 1, name: "Avengers Campus", rides }] }, "DLR", "dca", DEV_MM_NOW),
  );
  const wait = new Map<string, WaitEntry>();
  const park = new Map<string, string>();
  for (const a of data) {
    wait.set(normalizeKey(a.name), { status: a.status, waitMins: a.waitMins, canonicalName: a.name });
    park.set(normalizeKey(a.name), a.parkId);
  }
  return { wait, park };
}

function devMmPark(name: string, rides: ReturnType<typeof devMmRide>[]): string | undefined {
  const { wait, park } = devMmMaps(rides);
  return resolveMismatchAttractionPark(name, "DLR", lookupWait(name, wait, ALIASES_DLR), park);
}

const DEV_MM_NAMES = ["Guardians of the Galaxy \u2013 Monsters After Dark", "Guardians Monsters After Dark"];

export const DEV_MISMATCH_PARK_CASES: Array<{ label: string; ok: () => boolean }> = [
  { label: "Monsters open (own wait) → dca", ok: () => DEV_MM_NAMES.every((n) => devMmPark(n, [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, true, 25, 1)]) === "dca") },
  { label: "Monsters closed → still dca; wait lookup still null (no badge)", ok: () => {
    const rides = [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, false, 0, 1)];
    return DEV_MM_NAMES.every((n) => devMmPark(n, rides) === "dca" && lookupWait(n, devMmMaps(rides).wait, ALIASES_DLR) === null);
  } },
  { label: "Monsters stale → still dca; no badge", ok: () => {
    const rides = [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, true, 25, 240)];
    return DEV_MM_NAMES.every((n) => devMmPark(n, rides) === "dca" && lookupWait(n, devMmMaps(rides).wait, ALIASES_DLR) === null);
  } },
  { label: "Monsters row missing → still dca; no badge", ok: () => {
    const rides = [devMmRide(329, BREAKOUT_QT, true, 40, 2)];
    return DEV_MM_NAMES.every((n) => devMmPark(n, rides) === "dca" && lookupWait(n, devMmMaps(rides).wait, ALIASES_DLR) === null);
  } },
  { label: "all provider rows missing → still dca", ok: () => DEV_MM_NAMES.every((n) => devMmPark(n, []) === "dca") },
  { label: "leading \"the\" Monsters name: open/closed/stale/missing → no regression, no badge when unavailable", ok: () => {
    const n = "the Guardians Monsters After Dark";
    const closed = [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, false, 0, 1)];
    const stale = [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, true, 25, 240)];
    const open = [devMmRide(329, BREAKOUT_QT, true, 40, 2), devMmRide(5146, MONSTERS_QT, true, 25, 1)];
    const missing = [devMmRide(329, BREAKOUT_QT, true, 40, 2)];
    const w = (r: ReturnType<typeof devMmRide>[]) => lookupWait(n, devMmMaps(r).wait, ALIASES_DLR);
    return w(open)?.waitMins === 25 && w(closed) === null && w(stale) === null && w(missing) === null && [open, closed, stale, missing].every((r) => devMmPark(n, r) === "dca");
  } },
  { label: "annotated plan text (time suffix) still resolves", ok: () => devMmPark("Guardians Monsters After Dark (7pm)", []) === "dca" },
  { label: "regular BREAKOUT! unchanged (live park map)", ok: () => devMmPark("Guardians", [devMmRide(329, BREAKOUT_QT, true, 40, 2)]) === "dca" },
  { label: "non-variant unmatched/custom name → no park (unchanged)", ok: () => devMmPark("My custom thing", []) === undefined && devMmPark("Space Mountain", []) === undefined },
];

export function runDevMismatchParkCases(): string[] {
  return DEV_MISMATCH_PARK_CASES.filter((c) => {
    try { return !c.ok(); } catch { return true; }
  }).map((c) => c.label);
}
