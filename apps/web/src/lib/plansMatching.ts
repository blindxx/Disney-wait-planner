/**
 * plansMatching.ts — Shared name-matching + alias logic for the My Plans overlay.
 *
 * Single source of truth for:
 *   normalizeKey()               — stable lookup key from a raw name
 *   tokenize() / containsWholeWordSequence() — stage-2 containment check
 *   stripAnnotations()           — strip "(flex window)", "[rope drop]", etc.
 *   ALIASES_DLR / ALIASES_WDW   — resort-specific shorthand maps (incl. DCA)
 *   lookupWait()                 — 3-stage deterministic wait resolution
 *   devResolvePlanAlias()        — dev-only alias inspector
 *   DEV_PLAN_ALIAS_CASES         — dev-only validation test cases
 *
 * Normalization rules (conservative, must not break existing matches):
 *   - Lowercase + trim + collapse whitespace
 *   - Remove apostrophes (typographic and ASCII) — "Tiana's" → "tianas"
 *   - Replace all remaining non-alphanumeric chars with a space
 *   - "&" and "and" are both preserved as-is after the above (they become
 *     " " via non-alphanumeric rule for "&" specifically), then collapsed.
 *
 * Thresholds / badge logic are NOT here — see waitBadge.ts.
 */

import type { ResortId } from "@disney-wait-planner/shared";
import { findAlternateVariantByPlannerName } from "./attractionVariants";

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/**
 * Normalize an attraction or plan item name to a stable lookup key.
 *   - Lowercase + trim
 *   - Remove apostrophes (typographic and ASCII) so "Tiana's" → "tianas"
 *   - Replace all remaining non-alphanumeric characters with a space
 *   - Collapse duplicate spaces
 */
export function normalizeKey(str: string): string {
  return str
    .trim()
    .toLowerCase()
    .replace(/['\u2019\u2018]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_WORDS = new Set(["the", "of", "and", "a", "an", "to", "at"]);

/** Tokens from a normalized key with stop words removed. */
export function tokenize(key: string): string[] {
  return key.split(" ").filter((t) => t && !STOP_WORDS.has(t));
}

/**
 * Stage-2 containment check.
 * True when planTokens appear as a whole-word sequence inside the
 * stop-word-filtered version of attrKey (prefix or interior match).
 * Caller must ensure planTokens.length >= 2.
 */
export function containsWholeWordSequence(
  attrKey: string,
  planTokens: string[],
): boolean {
  const planStr = planTokens.join(" ");
  const attrFiltered = attrKey
    .split(" ")
    .filter((t) => t && !STOP_WORDS.has(t))
    .join(" ");
  return (" " + attrFiltered + " ").includes(" " + planStr + " ");
}

/**
 * Strip parenthetical and bracket annotations before matching.
 * Applied only to the plan item key — never to displayed content.
 * "Haunted Mansion (flex window)"  → "Haunted Mansion"
 * "[rope drop] Space Mountain"     → "Space Mountain"
 */
export function stripAnnotations(str: string): string {
  return str
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Alias maps
// ---------------------------------------------------------------------------

/**
 * Manual alias map for DLR — acronyms and common shorthands.
 * Covers both Disneyland Park (DL) and Disney California Adventure (DCA).
 *
 * Keys:   normalizeKey() output of the user-entered alias.
 * Values: normalizeKey() output of the canonical mock attraction name.
 */
export const ALIASES_DLR: Record<string, string> = {
  // ---- Acronyms ----
  rotr:  "star wars rise of the resistance",
  mmrr:  "mickey minnies runaway railway",
  btmrr: "big thunder mountain railroad",
  // Enchanted Tiki Room (Disneyland Park) — provider/possessive name → canonical
  "walt disneys enchanted tiki room": "enchanted tiki room",
  // Historical Entertainment-era shorthand, preserved after the Phase 12 move
  // so stale type:"entertainment" plans still resolve (see
  // resolvePlannerItemEffectiveType).
  "tiki room":                    "enchanted tiki room",
  btmr:  "big thunder mountain railroad",
  potc:  "pirates of the caribbean",
  iasw:  "its a small world",
  mfsr:  "millennium falcon smugglers run",
  hm:    "haunted mansion",
  jc:    "jungle cruise",
  sm:    "space mountain",
  gotg:  "guardians of the galaxy mission breakout",
  tsmm:  "toy story midway mania",
  rac:   "radiator springs racers",
  rsr:   "radiator springs racers",           // RSR acronym (DCA)
  web:   "web slingers a spider man adventure",
  grr:   "grizzly river run",

  // ---- Hyperspace Mountain (Disneyland Park) — limited-run overlay of the same
  // ride (Phase 14.10), parity with liveWaitApi.ts's ALIASES_DLR. ----
  "hyperspace mountain":         "space mountain",

  // ---- Haunted Mansion Holiday (Disneyland Park) — seasonal overlay name
  // parity with liveWaitApi.ts's ALIASES_DLR: same ride, same canonical
  // "Haunted Mansion" identity, not a separate attraction. ----
  "haunted mansion holiday":     "haunted mansion",

  // ---- "it's a small world" Holiday (Disneyland Park) — seasonal overlay
  // name parity with liveWaitApi.ts's ALIASES_DLR (DLR-only; MK's small
  // world has no overlay). normalizeKey strips quotes/apostrophes, so a
  // single key covers the provider name regardless of quote placement. ----
  "its a small world holiday":   "its a small world",

  // ---- Luigi's Rollickin' Roadsters (DCA, Cars Land) — Halloween/Christmas
  // seasonal overlay names, parity with liveWaitApi.ts's ALIASES_DLR. ----
  "luigis honkin haul o ween":   "luigis rollickin roadsters",
  "luigis joy to the whirl":     "luigis rollickin roadsters",

  // ---- Mater's Junkyard Jamboree (DCA, Cars Land) — Halloween/Christmas
  // seasonal overlay names, parity with liveWaitApi.ts's ALIASES_DLR. ----
  "maters graveyard jambooree":  "maters junkyard jamboree",
  "maters jingle jamboree":      "maters junkyard jamboree",

  // ---- Guardians of the Galaxy – Monsters After Dark (DCA Halloween Time
  // overlay of Mission: BREAKOUT!) — Queue-Times row 5146 confirmed
  // 2026-10-30. Plan-text matching only: deliberately NOT mirrored in
  // liveWaitApi.ts's ALIASES_DLR (separate simultaneous provider row; see
  // Phase 14.3 report). ----
  "guardians of the galaxy monsters after dark": "guardians of the galaxy mission breakout",
  "guardians monsters after dark":               "guardians of the galaxy mission breakout",

  // ---- Common shorthands (Disneyland Park) ----
  "pirates":                     "pirates of the caribbean",
  "guardians":                   "guardians of the galaxy mission breakout",
  "big thunder":                 "big thunder mountain railroad",
  "thunder mountain":            "big thunder mountain railroad",
  "runaway railway":             "mickey minnies runaway railway",
  "guardians mission breakout":  "guardians of the galaxy mission breakout",
  "guardians breakout":          "guardians of the galaxy mission breakout",
  "rise":                        "star wars rise of the resistance",
  "rise of the resistance":      "star wars rise of the resistance",
  "smuggler":                    "millennium falcon smugglers run",
  "smugglers":                   "millennium falcon smugglers run",
  "smugglers run":               "millennium falcon smugglers run",

  // ---- Monsters, Inc. Mike & Sulley to the Rescue! (DCA) ----
  // normalizeKey strips "," "." "&" → "monsters inc mike sulley to the rescue"
  "monsters":                    "monsters inc mike sulley to the rescue",
  "monsters inc":                "monsters inc mike sulley to the rescue",
  "mike sulley":                 "monsters inc mike sulley to the rescue",

  // ---- Radiator Springs Racers (DCA) ----
  // "rac" + "rsr" already covered above via acronyms

  // ---- WEB SLINGERS: A Spider-Man Adventure (DCA) ----
  // normalizeKey: "web slingers: a spider-man adventure" → "web slingers a spider man adventure"
  "web slinger":                 "web slingers a spider man adventure",
  "webslingers":                 "web slingers a spider man adventure",
  "spider man":                  "web slingers a spider man adventure",

  // ---- Soarin' Across America (DCA) — canonical as of July 2026 ----
  // normalizeKey strips apostrophe: "soarin'" → "soarin"
  "soarin":                      "soarin across america",
  // Back-compat: planner entries saved under previous canonical names still resolve.
  "soarin over california":      "soarin across america",
  "soarin around the world":     "soarin across america",

  // ---- Tiana's Bayou Adventure (DL Bayou Country) — cross-resort parity ----
  // Single token "tiana" cannot reach stage-2 (≥2 tokens required); alias needed.
  "tiana":                       "tianas bayou adventure",
  "tianas bayou":                "tianas bayou adventure",

  // ---- Single-token shorthands that can't hit stage-2 ----
  "indy":                        "indiana jones adventure",   // Indiana Jones™ Adventure
  "matterhorn":                  "matterhorn bobsleds",
  "pinocchio":                   "pinocchios daring journey", // Pinocchio's Daring Journey
  "toad":                        "mr toads wild ride",        // Mr. Toad's Wild Ride
  "pooh":                        "the many adventures of winnie the pooh",
  "mermaid":                     "the little mermaid ariels undersea adventure", // DCA

  // ---- Possessive-s shorthands (stage-2 won't match "rabbit" → "rabbits …") ----
  "peter pan":                   "peter pans flight",         // Peter Pan's Flight
  "snow white":                  "snow whites enchanted wish", // Snow White's Enchanted Wish
  "mr toad":                     "mr toads wild ride",
  "roger rabbit":                "roger rabbits car toon spin",

  // ---- The Little Mermaid (DCA) — explicit for discoverability ----
  "little mermaid":              "the little mermaid ariels undersea adventure",

  // ---- WEB SLINGERS two-word form ----
  "web slingers":                "web slingers a spider man adventure",

  // ---- Mickey & Minnie's Runaway Railway variants ----
  // "mickey & minnie" normalizes to "mickey minnie" (& → space, collapse)
  "mickey and minnie":           "mickey minnies runaway railway",
  "mickey minnie":               "mickey minnies runaway railway",
  "mickey minnies":              "mickey minnies runaway railway",

  // ---- Single-token ride names that can't hit stage-2 ----
  "dumbo":                       "dumbo the flying elephant",
  "space":                       "space mountain",
  "buzz":                        "buzz lightyear astro blasters",  // Buzz Lightyear Astro Blasters (DL)
};

/**
 * Manual alias map for WDW — acronyms and common shorthands.
 * Separate from ALIASES_DLR — never merged. Values must match normalizeKey()
 * output of WDW mock ride names.
 */
export const ALIASES_WDW: Record<string, string> = {
  // ---- Acronyms ----
  fop:   "avatar flight of passage",
  rotr:  "star wars rise of the resistance",
  mmrr:  "mickey minnies runaway railway",
  btmrr: "big thunder mountain railroad",
  btmr:  "big thunder mountain railroad",
  hm:    "haunted mansion",
  tott:  "the twilight zone tower of terror",
  tot:   "the twilight zone tower of terror",
  nrj:   "navi river journey",
  mfsr:  "millennium falcon smugglers run",
  rnr:   "rock n roller coaster starring the muppets",  // Rock 'n' Roller Coaster

  // ---- Common shorthands ----
  "flight of passage":           "avatar flight of passage",
  "everest":                     "expedition everest",
  "expedition":                  "expedition everest",           // single-word shorthand
  "safaris":                     "kilimanjaro safaris",
  "cosmic rewind":               "guardians of the galaxy cosmic rewind",
  "guardians":                   "guardians of the galaxy cosmic rewind",
  "slinky":                      "slinky dog dash",
  "slinky dog":                  "slinky dog dash",
  "frozen":                      "frozen ever after",
  "ratatouille":                 "remys ratatouille adventure",
  "ratatouillie":                "remys ratatouille adventure",  // common misspelling
  "ratatoullie":                 "remys ratatouille adventure",  // common misspelling
  "remy":                        "remys ratatouille adventure",
  "remys":                       "remys ratatouille adventure",
  "remy ratatouille":            "remys ratatouille adventure",
  "remys ratatouille":           "remys ratatouille adventure",
  "tower of terror":             "the twilight zone tower of terror",

  // ---- Rock 'n' Roller Coaster Starring The Muppets (HS) ----
  // normalizeKey strips apostrophes → "rock n roller coaster starring the muppets"
  // Old Aerosmith name aliased for backward-compat with existing saved Plans/Lightning data.
  "rock n roller":                             "rock n roller coaster starring the muppets",
  "rock n roller coaster":                     "rock n roller coaster starring the muppets",
  "rock and roller":                           "rock n roller coaster starring the muppets",
  "rock and roller coaster":                   "rock n roller coaster starring the muppets",
  "aerosmith":                                 "rock n roller coaster starring the muppets",
  "muppets":                                   "rock n roller coaster starring the muppets",
  "rockin roller coaster":                     "rock n roller coaster starring the muppets",
  "rock n roller coaster starring aerosmith":  "rock n roller coaster starring the muppets",

  "rise":                        "star wars rise of the resistance",
  "rise of the resistance":      "star wars rise of the resistance",
  "smugglers run":               "millennium falcon smugglers run",
  "runaway railway":             "mickey minnies runaway railway",

  // ---- Journey Into Imagination With Figment (EPCOT World Celebration) ----
  // "figment" is a single token — stage-2 can't reach it without an alias.
  "figment":                     "journey into imagination with figment",
  "journey into imagination":    "journey into imagination with figment",

  // ---- TRON Lightcycle / Run (MK Tomorrowland) ----
  // normalizeKey: "/" → space → "tron lightcycle run"
  "tron":                        "tron lightcycle run",
  "tron lightcycle":             "tron lightcycle run",
  "lightcycle":                  "tron lightcycle run",

  // ---- Seven Dwarfs Mine Train (MK Fantasyland) ----
  "seven dwarfs":                "seven dwarfs mine train",
  "mine train":                  "seven dwarfs mine train",

  // ---- Cross-resort shorthand parity (same key as ALIASES_DLR, WDW canonical) ----
  "pirates":                     "pirates of the caribbean",          // MK Adventureland
  "smuggler":                    "millennium falcon smugglers run",    // HS Galaxy's Edge
  "smugglers":                   "millennium falcon smugglers run",    // HS Galaxy's Edge
  "big thunder":                 "big thunder mountain railroad",      // MK Frontierland
  "thunder mountain":            "big thunder mountain railroad",      // MK Frontierland
  // Phase 8.5.1 — EPCOT canonical is now "Soarin' Across America".
  // "soarin" → new canonical key; "soarin around the world" kept for saved-plan back-compat.
  "soarin":                      "soarin across america",             // EPCOT World Nature
  "soarin around the world":     "soarin across america",             // old name back-compat

  // ---- Tiana's Bayou Adventure (MK Frontierland) — cross-resort parity ----
  "tiana":                       "tianas bayou adventure",
  "tianas bayou":                "tianas bayou adventure",

  // ---- Possessive-s shorthands ----
  // stage-2 won't match "peter pan" into "peter pans flight" ("pans" ≠ "pan")
  "peter pan":                   "peter pans flight",                 // MK Fantasyland
  "pooh":                        "the many adventures of winnie the pooh", // MK Fantasyland

  // ---- Animal Kingdom ----
  "kali":                        "kali river rapids",                 // AK Asia
  "kali river":                  "kali river rapids",
  "navi river":                  "navi river journey",                // AK Pandora

  // ---- MK Tomorrowland ----
  // "peoplemover" is a single token → stage-2 fails (only 1 meaningful token).
  "peoplemover":                        "tomorrowland transit authority peoplemover",
  "people mover":                       "tomorrowland transit authority peoplemover",
  "tomorrowland transit authority":     "tomorrowland transit authority peoplemover",
  tta:                                  "tomorrowland transit authority peoplemover",
  "tta peoplemover":                    "tomorrowland transit authority peoplemover",

  // ---- EPCOT World Showcase ----
  "gran fiesta":                 "gran fiesta tour starring the three caballeros",
  "three caballeros":            "gran fiesta tour starring the three caballeros",

  // ---- Living with the Land (EPCOT World Nature) — seasonal overlay name
  // parity with liveWaitApi.ts's ALIASES_WDW: Queue-Times renames this to
  // "Living with the Land – Glimmering Greenhouses" during the EPCOT
  // International Festival of the Holidays; same ride, same canonical
  // identity. ----
  "living with the land glimmering greenhouses": "living with the land",

  // ---- Jungle Cruise (MK Adventureland) — "Jingle Cruise" holiday overlay
  // name; same ride, same canonical identity (parity with liveWaitApi.ts). ----
  "jingle cruise": "jungle cruise",

  // ---- Walt Disney World Railroad (MK Main Street, U.S.A.) — station-
  // qualified provider name parity with liveWaitApi.ts's ALIASES_WDW.
  // Queue-Times exposes each physical boarding station as its own ride
  // record; a My Plans item manually entered, imported, or cloud-restored
  // under one of those station-qualified names must still resolve the
  // single canonical "Walt Disney World Railroad" identity (never a
  // station-specific one) so it keeps its canonical park/land metadata and
  // live-wait match. Frontierland kept as a defensive alias for the same
  // reason as liveWaitApi.ts's ALIASES_WDW — real physical station, exact
  // current Queue-Times string unconfirmed. ----
  "walt disney world railroad main street u s a": "walt disney world railroad",
  "walt disney world railroad main street usa":   "walt disney world railroad",
  "walt disney world railroad frontierland":      "walt disney world railroad",
  "walt disney world railroad fantasyland":       "walt disney world railroad",

  // ---- MK Fantasyland ----
  // "mermaid" alone is a single token → needs alias
  "mermaid":                     "under the sea journey of the little mermaid",

  // ---- Mickey & Minnie's Runaway Railway variants ----
  // "mickey & minnie" normalizes to "mickey minnie" (& → space, collapse)
  "mickey and minnie":           "mickey minnies runaway railway",
  "mickey minnie":               "mickey minnies runaway railway",
  "mickey minnies":              "mickey minnies runaway railway",

  // ---- Single-token ride names that can't hit stage-2 ----
  "dumbo":                       "dumbo the flying elephant",         // MK Fantasyland
  "spaceship":                   "spaceship earth",                   // EPCOT World Celebration
  "space":                       "space mountain",                    // MK Tomorrowland
  "buzz":                        "buzz lightyears space ranger spin", // Buzz Lightyear's Space Ranger Spin (MK)

  // ---- The Barnstormer (MK Fantasyland) ----
  // "the barnstormer" is an exact stage-1 match; "barnstormer" needs this alias.
  "barnstormer":                 "the barnstormer",

  // ---- Seven Dwarfs Mine Train — additional acronym/shorthand ----
  // "seven dwarfs" already present above; add acronym + numeric form.
  sdmt:                          "seven dwarfs mine train",
  "7 dwarfs":                    "seven dwarfs mine train",

  // ---- Magic Carpets of Aladdin (MK Adventureland) ----
  "aladdin":                     "magic carpets of aladdin",
  "magic carpet":                "magic carpets of aladdin",
  "magic carpets":               "magic carpets of aladdin",

  // ---- Phase 12: Country Bear / Tiki Room (moved from Entertainment aliases) ----
  "country bear jamboree":            "country bear musical jamboree",
  "walt disneys enchanted tiki room": "enchanted tiki room",
  "tiki room":                        "enchanted tiki room", // historical Entertainment-era shorthand

  // ---- Dec 2026: Zootopia: Better Zoogether! (AK Discovery Island; moved from Entertainment aliases) ----
  "better zoogether":                 "zootopia better zoogether",

  // ---- Walt Disney's Carousel of Progress (MK Tomorrowland) ----
  // "cop" is a single token — stage-2 can't reach it without an alias.
  "cop":                              "walt disneys carousel of progress",
  "carousel of progress":             "walt disneys carousel of progress",
  "walt disneys carousel of progress": "walt disneys carousel of progress",

  // ---- Planner-wide common alias maintenance — acronyms ----
  "sdd":                         "slinky dog dash",              // Slinky Dog Dash (HS)
  "ksr":                         "kilimanjaro safaris",           // Kilimanjaro Safaris (AK)
  "7dmt":                        "seven dwarfs mine train",       // Seven Dwarfs Mine Train (MK)
};

// ---------------------------------------------------------------------------
// Wait lookup
// ---------------------------------------------------------------------------

export type WaitEntry = {
  status: string;
  waitMins: number | null;
  canonicalName: string;
  /** Provenance from AttractionWait.waitSource; optional so other builders need not supply it. */
  waitSource?: "live" | "fallback";
  /** Phase 14.8B: from AttractionWait.refurbishment (display label only). */
  refurbishment?: boolean;
};

/**
 * 3-stage deterministic wait lookup for a plan item name.
 * Order: Stage 1 (exact) → Stage 3 (alias) → Stage 2 (containment).
 * Parenthetical/bracket annotations are stripped before matching.
 * Returns null on no match or ambiguous containment.
 */
export function lookupWait(
  planName: string,
  waitMap: Map<string, WaitEntry>,
  aliases: Record<string, string>,
): WaitEntry | null {
  // Strip annotations (flex windows, labels, etc.) before normalizing
  const planKey = normalizeKey(stripAnnotations(planName));

  // Stage 1: exact normalized match
  const exact = waitMap.get(planKey);
  if (exact) return exact;

  // Phase 14.3.1: an alternate attraction variant (e.g. Monsters After Dark)
  // keeps resolving to the shared canonical identity for planner metadata via
  // the alias maps, but its WAIT is its own: it matches only an entry the
  // caller built from that variant's own provider record, and is never
  // redirected to the regular variant's entry.
  const variant = findAlternateVariantByPlannerName(normalizeKey, planKey);
  if (variant) return waitMap.get(normalizeKey(variant.primaryName)) ?? null;

  // Stage 3: manual alias lookup.
  // Conservative fallback: if planKey starts with "the ", also check aliases
  // for the key with "the " stripped (e.g. "the barnstormer" → "barnstormer").
  // Stage 1 always runs first, so canonical keys that begin with "the" (like
  // "the barnstormer") are already found via exact match without stripping.
  const aliasTarget =
    aliases[planKey] ??
    (planKey.startsWith("the ") ? aliases[planKey.slice(4)] : undefined);
  if (aliasTarget) {
    const aliasResult = waitMap.get(aliasTarget);
    if (aliasResult) return aliasResult;
  }

  // Stage 2: whole-word containment (≥2 meaningful tokens required)
  const planTokens = tokenize(planKey);
  if (planTokens.length < 2) return null;

  const matches: WaitEntry[] = [];
  for (const [attrKey, info] of waitMap) {
    if (containsWholeWordSequence(attrKey, planTokens)) {
      matches.push(info);
    }
  }

  // Ambiguous → fail silently
  if (matches.length !== 1) return null;
  return matches[0];
}

// ---------------------------------------------------------------------------
// Dev-only validation
// ---------------------------------------------------------------------------

/**
 * Resolve a raw plan item name to its canonical normalized key (dev utility).
 * Applies normalizeKey + alias lookup exactly as lookupWait does in Stage 1/3.
 * Does NOT verify the key exists in the waitMap — use for alias inspection only.
 *
 * Usage in browser DevTools (Plans page must be mounted):
 *   import("/plans").then(m => /* not possible from client pages *\/)
 *   // Instead, inspect via DEV_PLAN_ALIAS_CASES at module load time.
 */
export function devResolvePlanAlias(input: string, resort: ResortId): string {
  const aliases = resort === "DLR" ? ALIASES_DLR : ALIASES_WDW;
  const key = normalizeKey(stripAnnotations(input));
  return aliases[key] ?? key;
}

/**
 * Reference test cases for alias resolution.
 * DLR (incl. DCA): 9 cases — monsters, RSR, Web Slingers, Soarin'.
 * WDW:             8 cases — Everest, Rock 'n' Roller, Tower of Terror, "the"-prefix.
 *
 * Run from Node:
 *   import { DEV_PLAN_ALIAS_CASES, devResolvePlanAlias } from "@/lib/plansMatching";
 *   DEV_PLAN_ALIAS_CASES.forEach(c => {
 *     const got = devResolvePlanAlias(c.input, c.resort);
 *     console.log(got === c.expectedKey ? "✓" : "✗ FAIL", c.input, "→", got);
 *   });
 */
export const DEV_PLAN_ALIAS_CASES: Array<{
  input: string;
  resort: ResortId;
  expectedKey: string;
}> = [
  // DLR / DCA
  { input: "monsters",               resort: "DLR", expectedKey: "monsters inc mike sulley to the rescue" },
  { input: "monsters inc",           resort: "DLR", expectedKey: "monsters inc mike sulley to the rescue" },
  { input: "rsr",                    resort: "DLR", expectedKey: "radiator springs racers" },
  { input: "web slinger",            resort: "DLR", expectedKey: "web slingers a spider man adventure" },
  { input: "webslingers",            resort: "DLR", expectedKey: "web slingers a spider man adventure" },
  { input: "Hyperspace Mountain",       resort: "DLR", expectedKey: "space mountain" }, // Phase 14.10 limited-run overlay
  { input: "Hyperspace Mountain",       resort: "WDW", expectedKey: "hyperspace mountain" }, // Disneyland-only: never folded at WDW
  { input: "soarin",                    resort: "DLR", expectedKey: "soarin across america" },
  { input: "soarin'",                   resort: "DLR", expectedKey: "soarin across america" }, // apostrophe stripped
  { input: "Soarin' Across America",    resort: "DLR", expectedKey: "soarin across america" }, // stage-1 exact match (new canonical)
  { input: "Soarin' Over California",   resort: "DLR", expectedKey: "soarin across america" }, // back-compat
  { input: "Soarin' Around the World",  resort: "DLR", expectedKey: "soarin across america" }, // back-compat
  // Phase 12 reclassified attractions (Entertainment → Attraction)
  { input: "Zootopia: Better Zoogether!", resort: "WDW", expectedKey: "zootopia better zoogether" }, // Dec 2026 reclassification (exact canonical)
  { input: "Better Zoogether",             resort: "WDW", expectedKey: "zootopia better zoogether" }, // historical Entertainment-era shorthand
  { input: "Walt Disney's Enchanted Tiki Room", resort: "DLR", expectedKey: "enchanted tiki room" },
  { input: "Walt Disney's Enchanted Tiki Room", resort: "WDW", expectedKey: "enchanted tiki room" },
  { input: "country bear jamboree",  resort: "WDW", expectedKey: "country bear musical jamboree" },
  { input: "Tiki Room",              resort: "WDW", expectedKey: "enchanted tiki room" },
  { input: "Tiki Room",              resort: "DLR", expectedKey: "enchanted tiki room" },
  // WDW
  { input: "everest",                resort: "WDW", expectedKey: "expedition everest" },
  { input: "expedition",             resort: "WDW", expectedKey: "expedition everest" },
  { input: "rock n roller",                              resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  { input: "rock and roller",                           resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  { input: "aerosmith",                                 resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  // Legacy Aerosmith full name (with and without apostrophe) → new canonical
  { input: "rock n roller coaster starring aerosmith",  resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  { input: "rock 'n' roller coaster starring aerosmith", resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  // New Muppets name — falls through alias stage to stage-1 key pass-through
  { input: "rock n roller coaster starring the muppets", resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  // New shorthands
  { input: "muppets",                                   resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  { input: "rockin roller coaster",                     resort: "WDW", expectedKey: "rock n roller coaster starring the muppets" },
  { input: "tower of terror",        resort: "WDW", expectedKey: "the twilight zone tower of terror" },
  { input: "The Twilight Zone Tower of Terror", resort: "WDW", expectedKey: "the twilight zone tower of terror" },
  { input: "the haunted mansion",    resort: "WDW", expectedKey: "the haunted mansion" }, // exact match in waitMap
  // --- WDW: figment + new additions ---
  { input: "figment",               resort: "WDW", expectedKey: "journey into imagination with figment" },
  { input: "journey into imagination", resort: "WDW", expectedKey: "journey into imagination with figment" },
  { input: "tron",                  resort: "WDW", expectedKey: "tron lightcycle run" },
  { input: "tron lightcycle",       resort: "WDW", expectedKey: "tron lightcycle run" },
  { input: "seven dwarfs",          resort: "WDW", expectedKey: "seven dwarfs mine train" },
  { input: "pirates",               resort: "WDW", expectedKey: "pirates of the caribbean" },
  { input: "tiana",                 resort: "WDW", expectedKey: "tianas bayou adventure" },
  { input: "kali",                  resort: "WDW", expectedKey: "kali river rapids" },
  { input: "peoplemover",           resort: "WDW", expectedKey: "tomorrowland transit authority peoplemover" },
  { input: "People Mover",          resort: "WDW", expectedKey: "tomorrowland transit authority peoplemover" },
  { input: "TTA",                   resort: "WDW", expectedKey: "tomorrowland transit authority peoplemover" },
  { input: "TTA PeopleMover",       resort: "WDW", expectedKey: "tomorrowland transit authority peoplemover" },
  { input: "Tomorrowland Transit Authority", resort: "WDW", expectedKey: "tomorrowland transit authority peoplemover" },
  { input: "gran fiesta",           resort: "WDW", expectedKey: "gran fiesta tour starring the three caballeros" },
  { input: "soarin",                   resort: "WDW", expectedKey: "soarin across america" }, // EPCOT
  { input: "Soarin' Across America",   resort: "WDW", expectedKey: "soarin across america" }, // Phase 8.5.1: stage-1 exact
  { input: "Soarin' Around the World", resort: "WDW", expectedKey: "soarin across america" }, // back-compat
  // --- DLR: new additions ---
  { input: "indy",                  resort: "DLR", expectedKey: "indiana jones adventure" },
  { input: "matterhorn",            resort: "DLR", expectedKey: "matterhorn bobsleds" },
  { input: "tiana",                 resort: "DLR", expectedKey: "tianas bayou adventure" },
  { input: "peter pan",             resort: "DLR", expectedKey: "peter pans flight" },
  { input: "snow white",            resort: "DLR", expectedKey: "snow whites enchanted wish" },
  { input: "mr toad",               resort: "DLR", expectedKey: "mr toads wild ride" },
  { input: "pinocchio",             resort: "DLR", expectedKey: "pinocchios daring journey" },
  { input: "roger rabbit",          resort: "DLR", expectedKey: "roger rabbits car toon spin" },
  { input: "pooh",                  resort: "DLR", expectedKey: "the many adventures of winnie the pooh" },
  { input: "mermaid",               resort: "DLR", expectedKey: "the little mermaid ariels undersea adventure" },
  // --- Phase 7.3.4: rise of the resistance full alias ---
  { input: "Rise of the Resistance", resort: "DLR", expectedKey: "star wars rise of the resistance" },
  { input: "Rise of the Resistance", resort: "WDW", expectedKey: "star wars rise of the resistance" },
  // --- Targeted patch: DLR ---
  { input: "mickey and minnie",     resort: "DLR", expectedKey: "mickey minnies runaway railway" },
  { input: "mickey & minnie",       resort: "DLR", expectedKey: "mickey minnies runaway railway" }, // normalizes to "mickey minnie"
  { input: "dumbo",                 resort: "DLR", expectedKey: "dumbo the flying elephant" },
  { input: "space",                 resort: "DLR", expectedKey: "space mountain" },
  { input: "buzz",                  resort: "DLR", expectedKey: "buzz lightyear astro blasters" },
  // --- Haunted Mansion Holiday (DLR seasonal overlay name — parity with liveWaitApi.ts) ---
  { input: "Haunted Mansion Holiday", resort: "DLR", expectedKey: "haunted mansion" },
  // --- Queue-Times seasonal/overlay names (DLR/DCA) — parity with liveWaitApi.ts ---
  { input: "\"it's a small world\" Holiday", resort: "DLR", expectedKey: "its a small world" },
  { input: "Luigi's Honkin' Haul-O-Ween",    resort: "DLR", expectedKey: "luigis rollickin roadsters" },
  { input: "Luigi's Joy to the Whirl",       resort: "DLR", expectedKey: "luigis rollickin roadsters" },
  { input: "Mater's Graveyard JamBOOree",    resort: "DLR", expectedKey: "maters junkyard jamboree" },
  { input: "Mater's Jingle Jamboree",        resort: "DLR", expectedKey: "maters junkyard jamboree" },
  { input: "Guardians of the Galaxy – Monsters After Dark", resort: "DLR", expectedKey: "guardians of the galaxy mission breakout" },
  { input: "Guardians Monsters After Dark",  resort: "DLR", expectedKey: "guardians of the galaxy mission breakout" },
  // --- Targeted patch: WDW ---
  { input: "mickey and minnie",     resort: "WDW", expectedKey: "mickey minnies runaway railway" },
  { input: "dumbo",                 resort: "WDW", expectedKey: "dumbo the flying elephant" },
  { input: "spaceship",             resort: "WDW", expectedKey: "spaceship earth" },
  { input: "space",                 resort: "WDW", expectedKey: "space mountain" },
  { input: "buzz",                  resort: "WDW", expectedKey: "buzz lightyears space ranger spin" },
  { input: "barnstormer",           resort: "WDW", expectedKey: "the barnstormer" },
  { input: "sdmt",                  resort: "WDW", expectedKey: "seven dwarfs mine train" },
  { input: "7 dwarfs",              resort: "WDW", expectedKey: "seven dwarfs mine train" },
  { input: "aladdin",               resort: "WDW", expectedKey: "magic carpets of aladdin" },
  { input: "magic carpet",          resort: "WDW", expectedKey: "magic carpets of aladdin" },
  // --- Walt Disney's Carousel of Progress (MK Tomorrowland) ---
  { input: "cop",                          resort: "WDW", expectedKey: "walt disneys carousel of progress" },
  { input: "Carousel of Progress",         resort: "WDW", expectedKey: "walt disneys carousel of progress" },
  { input: "Walt Disney's Carousel of Progress", resort: "WDW", expectedKey: "walt disneys carousel of progress" },
  // --- Living with the Land – Glimmering Greenhouses (EPCOT seasonal overlay name — parity with liveWaitApi.ts) ---
  { input: "Living with the Land – Glimmering Greenhouses", resort: "WDW", expectedKey: "living with the land" },
  // --- Jingle Cruise (MK seasonal overlay name — parity with liveWaitApi.ts) ---
  { input: "Jingle Cruise", resort: "WDW", expectedKey: "jungle cruise" },
  // --- Walt Disney World Railroad station-qualified names (MK — parity with liveWaitApi.ts's ALIASES_WDW) ---
  { input: "Walt Disney World Railroad - Main Street, U.S.A.", resort: "WDW", expectedKey: "walt disney world railroad" },
  { input: "Walt Disney World Railroad - Fantasyland",         resort: "WDW", expectedKey: "walt disney world railroad" },
  { input: "Walt Disney World Railroad - Frontierland",        resort: "WDW", expectedKey: "walt disney world railroad" }, // defensive, unconfirmed provider string
  // --- Planner-wide common alias maintenance — acronyms ---
  { input: "sdd",                   resort: "WDW", expectedKey: "slinky dog dash" },
  { input: "SDD",                   resort: "WDW", expectedKey: "slinky dog dash" }, // case-insensitive
  { input: "ksr",                   resort: "WDW", expectedKey: "kilimanjaro safaris" },
  { input: "7dmt",                  resort: "WDW", expectedKey: "seven dwarfs mine train" },
];

// ---------------------------------------------------------------------------
// Phase 14.3.1 — attraction variant planner cases (run manually; returns failing labels)
// ---------------------------------------------------------------------------

const DEV_BREAKOUT_NAME = "Guardians of the Galaxy \u2013 Mission: BREAKOUT!";
const DEV_MONSTERS_NAME = "Guardians of the Galaxy \u2013 Monsters After Dark";

function devVariantWaitMap(withMonsters: boolean): Map<string, WaitEntry> {
  const m = new Map<string, WaitEntry>();
  m.set(normalizeKey(DEV_BREAKOUT_NAME), { status: "OPERATING", waitMins: 40, canonicalName: DEV_BREAKOUT_NAME });
  if (withMonsters) m.set(normalizeKey(DEV_MONSTERS_NAME), { status: "OPERATING", waitMins: 25, canonicalName: DEV_MONSTERS_NAME });
  return m;
}

export const DEV_VARIANT_PLANNER_CASES: Array<{ label: string; ok: () => boolean }> = [
  { label: "regular BREAKOUT! (full name, shorthands) keeps its own wait", ok: () => ["Guardians of the Galaxy \u2013 Mission: BREAKOUT!", "guardians", "gotg", "Guardians Breakout"].every((n) => lookupWait(n, devVariantWaitMap(true), ALIASES_DLR)?.waitMins === 40) },
  { label: "Monsters (both spellings) uses ITS OWN wait when available", ok: () => ["Guardians of the Galaxy \u2013 Monsters After Dark", "Guardians Monsters After Dark", "guardians of the galaxy - monsters after dark (7pm)"].every((n) => lookupWait(n, devVariantWaitMap(true), ALIASES_DLR)?.waitMins === 25) },
  { label: "Monsters never substitutes regular's wait when its own data is unavailable (no badge)", ok: () => ["Guardians of the Galaxy \u2013 Monsters After Dark", "Guardians Monsters After Dark"].every((n) => lookupWait(n, devVariantWaitMap(false), ALIASES_DLR) === null) },
  { label: "identity aliases unchanged: Monsters still resolves to the canonical Guardians key", ok: () => devResolvePlanAlias("Guardians Monsters After Dark", "DLR") === "guardians of the galaxy mission breakout" },
  { label: "leading \"the\" on Monsters names: own wait when available, never regular's", ok: () => ["the Guardians of the Galaxy \u2013 Monsters After Dark", "The Guardians Monsters After Dark", "the guardians monsters after dark (7pm)"].every((n) => lookupWait(n, devVariantWaitMap(true), ALIASES_DLR)?.waitMins === 25) },
  { label: "leading \"the\" on Monsters names: unavailable (closed/stale/missing → no entry) → no badge", ok: () => ["the Guardians of the Galaxy \u2013 Monsters After Dark", "The Guardians Monsters After Dark"].every((n) => lookupWait(n, devVariantWaitMap(false), ALIASES_DLR) === null) },
  { label: "leading \"the\" on regular names still resolves regular", ok: () => lookupWait("the guardians", devVariantWaitMap(true), ALIASES_DLR)?.waitMins === 40 },
  { label: "Phase 14.10: Hyperspace Mountain (and 'the'/time-suffixed spellings) resolves to Space Mountain's own record, never to another attraction's wait", ok: () => { const m = devVariantWaitMap(true); m.set(normalizeKey("Space Mountain"), { status: "OPERATING", waitMins: 55, canonicalName: "Space Mountain" }); return ["Hyperspace Mountain", "the Hyperspace Mountain", "hyperspace mountain (rope drop)"].every((n) => lookupWait(n, m, ALIASES_DLR)?.waitMins === 55) && lookupWait("Space Mountain", m, ALIASES_DLR)?.waitMins === 55 && lookupWait("Guardians", m, ALIASES_DLR)?.waitMins === 40; } },
  { label: "Phase 14.10: Soarin' Over California still folds into the one Soarin' Across America identity (no variant entry, saved plans keep resolving)", ok: () => devResolvePlanAlias("Soarin' Over California", "DLR") === "soarin across america" && findAlternateVariantByPlannerName(normalizeKey, "Soarin' Over California") === undefined && findAlternateVariantByPlannerName(normalizeKey, "Hyperspace Mountain") === undefined },
  { label: "both variants resolve independently in the same map", ok: () => { const m = devVariantWaitMap(true); return lookupWait("Guardians", m, ALIASES_DLR)?.waitMins === 40 && lookupWait("Guardians Monsters After Dark", m, ALIASES_DLR)?.waitMins === 25; } },
];

export function runDevVariantPlannerCases(): string[] {
  return DEV_VARIANT_PLANNER_CASES.filter((c) => {
    try { return !c.ok(); } catch { return true; }
  }).map((c) => c.label);
}
