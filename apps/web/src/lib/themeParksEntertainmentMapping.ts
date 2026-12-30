/**
 * themeParksEntertainmentMapping.ts — explicit DWP Entertainment → ThemeParks.wiki
 * entity UUID mapping (Phase 12.2).
 *
 * Integration metadata ONLY. DWP's curated `ENTERTAINMENT_PLACES`
 * (entertainmentSuggestions.ts) stays the canonical identity/name/type/
 * location/lifecycle authority; a provider UUID just says "this DWP entry is
 * that provider entity" so later phases can attach provider showtimes. This
 * module never renames, re-parks, or adds/removes DWP catalog entries.
 *
 * Model
 * - One explicit disposition per ACTIVE DWP entertainment entry, keyed by
 *   (park, name) — never by name alone: "Fantasmic!" and
 *   "Disney Jr. Mickey Mouse Clubhouse Live!" each exist in two
 *   parks/resorts and stay distinct.
 *   - "mapped":   one or more provider refs (a DWP offering can be presented
 *                 as more than one provider entity, e.g. Halloween Screams
 *                 "with Fireworks"/"with Projections", or Bluey as both a
 *                 SHOW and an ATTRACTION record).
 *   - "unmapped": intentionally no provider entity, with a reason (dormant /
 *                 seasonal / not present in the provider's park children).
 * - Legacy-only entertainment (LEGACY_ENTERTAINMENT_PLACES) is out of scope of
 *   THIS table (a legacy key here is an `orphan_mapping`). Phase 14.5D keeps
 *   its provider identity in the separate `LEGACY_ENTERTAINMENT_PROVIDER_MAPPING`
 *   below, in this same module, so the legacy-comeback monitor has a verified,
 *   park-qualified, unambiguous identity to watch; it never changes the legacy
 *   catalog or the active mapping.
 * - Attractions are out of scope: Enchanted Tiki Room, Country Bear Musical
 *   Jamboree, Mickey's PhilharMagic, Turtle Talk with Crush and (Dec 2026)
 *   Zootopia: Better Zoogether! were
 *   reclassified to the Attractions catalog (Phase 12 boundary) and carry no
 *   mapping here. Attraction-level ThemeParks identity lives in
 *   `themeParksCatalogMapping.ts` (explicit, park-qualified; Phase 14.8A), not here.
 * - No runtime fuzzy/name-based remapping: lookups are exact-key against this
 *   table. Provider drift (entity gone, moved park, changed type, renamed)
 *   surfaces as a finding from `verifyEntertainmentMapping`; it never
 *   silently remaps.
 *
 * Provider-only entertainment
 * - Provider SHOW entities with no DWP mapping (character meets, street bands,
 *   party-only shows, ...) are NOT errors and are NOT discarded: the verifier
 *   returns them, normalized, per park in `providerOnly`. They are not added
 *   to DWP Entertainment or Smart Entry — a later phase may consume them.
 *
 * Pure module (types-only import from themeParksApi.ts; no I/O) so the DEV
 * cases run offline. Provider snapshot verified 2026-09-30 against
 * `GET /v1/entity/{park}/children`; re-audited for all six parks 2026-11-10
 * (Phase 14.4B). Expected seasonal drift: provider drops an ended event's
 * SHOW entities (the Halloween party/season refs read `entity_missing` after
 * Oct 31). Those verified UUIDs are kept, not remapped or deleted — they are
 * re-verified when the entities return.
 */

import type { ParkId, ResortId } from "@disney-wait-planner/shared";
import { ENTERTAINMENT_PLACES, getLegacyEntertainmentPlaces, resolveEntertainmentKey } from "./entertainmentSuggestions";
import { PARK_TO_RESORT } from "./parkMetadata";
import { normalizeKey } from "./plansMatching";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ThemeParksChild, ThemeParksChildren } from "./themeParksApi";

// ============================================
// TYPES
// ============================================

export type ProviderEntertainmentType = "SHOW" | "ATTRACTION";

export interface ProviderEntityRef {
  /** Provider entity UUID (lowercase-canonical). */
  entityId: string;
  /** Provider entityType expected for this entity (drift is reported). */
  entityType: ProviderEntertainmentType;
  /** Provider's display name when verified — informational; drift is reported, never remapped. */
  providerName: string;
}

export type EntertainmentProviderMapping =
  | { dwpName: string; parkId: ParkId; disposition: "mapped"; provider: ProviderEntityRef[] }
  | { dwpName: string; parkId: ParkId; disposition: "unmapped"; reason: string };

export type MappingFindingKind =
  // structural (offline)
  | "missing_disposition"
  | "orphan_mapping"
  | "duplicate_mapping"
  | "invalid_uuid"
  | "duplicate_provider_id"
  | "empty_provider_refs"
  // legacy identity registry (Phase 14.5D)
  | "legacy_unknown_identity"
  | "legacy_missing_disposition"
  | "legacy_ambiguous_provider_id"
  // provider verification
  | "park_payload_missing"
  | "entity_missing"
  | "wrong_park"
  | "parent_mismatch"
  | "type_mismatch"
  | "name_drift";

export interface MappingFinding {
  kind: MappingFindingKind;
  /** error fails the audit; warning (name_drift) is surfaced but does not. */
  severity: "error" | "warning";
  /** `${parkId}:${normalizeKey(dwpName)}` or a provider id for provider-level findings. */
  key: string;
  detail: string;
}

export interface EntertainmentMappingReport {
  /** True iff there are no error-severity findings. */
  ok: boolean;
  findings: MappingFinding[];
  /** DWP entries whose every provider ref verified (key → refs). */
  verified: Array<{ key: string; dwpName: string; parkId: ParkId; provider: ProviderEntityRef[] }>;
  /** Intentionally unmapped DWP entries (with reasons). */
  unmapped: Array<{ key: string; dwpName: string; parkId: ParkId; reason: string }>;
  /**
   * Provider SHOW entities not mapped to any DWP entry, per park. Preserved,
   * normalized; not errors; never added to the DWP catalog.
   */
  providerOnly: Partial<Record<ParkId, ThemeParksChild[]>>;
  /** Malformed child records dropped by validation, per park. */
  droppedChildren: Partial<Record<ParkId, number>>;
}

// ============================================
// MAPPING DATA
// ============================================

export function entertainmentMappingKey(parkId: ParkId, dwpName: string): string {
  return `${parkId}:${normalizeKey(dwpName)}`;
}

const show = (entityId: string, providerName: string): ProviderEntityRef => ({ entityId, entityType: "SHOW", providerName });
const attraction = (entityId: string, providerName: string): ProviderEntityRef => ({ entityId, entityType: "ATTRACTION", providerName });
const mapped = (dwpName: string, parkId: ParkId, ...provider: ProviderEntityRef[]): EntertainmentProviderMapping =>
  ({ dwpName, parkId, disposition: "mapped", provider });
const unmapped = (dwpName: string, parkId: ParkId, reason: string): EntertainmentProviderMapping =>
  ({ dwpName, parkId, disposition: "unmapped", reason });

const NOT_IN_PROVIDER = "No matching entity in the provider's park children (dormant/not currently listed)";

export const THEMEPARKS_ENTERTAINMENT_MAPPING: EntertainmentProviderMapping[] = [
  // ---- Disneyland Park ----
  mapped("Fantasmic!", "disneyland", show("8c36ff0b-3a32-4d7b-9388-0516c19277db", "Fantasmic!")),
  unmapped("Wondrous Journeys", "disneyland", NOT_IN_PROVIDER),
  // Dec 2026: provider SHOW verified 2026-12-07 (ThemeParks entity lookup: SHOW parented to Disneyland Park). Official return beginning 2027-05-25;
  // the lifecycle registry keeps it hidden until a verified performance restores it.
  mapped("Magic Happens Parade", "disneyland", show("8c7b2829-3061-421b-98d1-a5bef01e78b0", "\"Magic Happens\" Parade")),
  // Dec 2026: announced Feb 19, 2027 nighttime spectacular (limited time). No provider SHOW record verified; never guessed.
  unmapped("Remember… Dreams Come True", "disneyland", `${NOT_IN_PROVIDER}; begins 2027-02-19 (official announcement)`),
  unmapped("Paint the Night", "disneyland", NOT_IN_PROVIDER),
  mapped(
    "Halloween Screams", "disneyland",
    show("0bd8e001-83f8-4c9e-9e14-df5a2d6400c3", "Halloween Screams with Fireworks"),
    show("7bedcc70-2443-4b54-9815-b41d3a3a59f2", "Halloween Screams with Projections"),
  ),
  // Holidays at the Disneyland Resort 2026 refresh: provider SHOW records verified 2026-11-18 (/children + /live).
  mapped("Believe... in Holiday Magic", "disneyland", show("9a9c4a2c-5ddb-47df-adda-e9f6ccf7864b", "\"Believe...In Holiday Magic\" Fireworks Spectacular")),
  mapped("A Christmas Fantasy Parade", "disneyland", show("ddcbbb3a-129b-41f9-9f69-50c99dfa5eb3", "A Christmas Fantasy Parade")),
  mapped("Wintertime Enchantment", "disneyland", show("66043687-d166-409d-a895-4f6a8e225939", "Wintertime Enchantment at Sleeping Beauty's Winter Castle")),
  mapped("\"it's a small world\" Holiday Clock Parade and Projection Show", "disneyland", show("50cb2431-01ee-437d-9821-be1a9136cf07", "\"it's a small world\" Holiday Clock Parade and Projection Show")),
  mapped("Disney Holiday Dance Party", "disneyland", show("f4fadd1e-cefd-417d-a558-72eca52d238f", "Disney Holiday Dance Party")),
  unmapped("Main Street Electrical Parade", "disneyland", NOT_IN_PROVIDER),
  // Phase 14.4B: provider publishes this show as two SHOW records by presentation (verified 2026-11-10).
  mapped(
    "Mickey's Mix Magic", "disneyland",
    show("d252d547-a3e4-4ae4-b6ea-e8e4b0849512", "Mickey's Mix Magic with Fireworks"),
    show("3178251f-4570-4ebf-ae2f-fb28edc7534f", "Mickey's Mix Magic with Projection"),
  ),
  mapped(
    "Bluey's Best Day Ever!", "disneyland",
    show("95a9cde3-ff1f-40a3-8276-2477ded688f8", "Bluey's Best Day Ever!"),
    attraction("888525b0-5a6f-4b8e-9f07-b6a32812b04d", "Bluey’s Best Day Ever! at Fantasyland Theatre"),
  ),
  mapped("Mickey & Friends Halloween Cavalcade", "disneyland", show("e1cb16d6-ac90-44e6-9711-6729650623a1", "Mickey and Friends Halloween Cavalcade")),
  mapped("Shadows of Memory: A Skywalker Saga", "disneyland", show("fa0ef252-8002-4c39-934b-46c3231d206e", "Shadows of Memory: A Skywalker Saga")),
  mapped("Tapestry of Happiness", "disneyland", show("34f7bd8a-ec8e-41ac-9d63-d94ffc54f1ef", "Tapestry of Happiness")),
  mapped("Fire of the Rising Moons", "disneyland", show("e9ef1443-c735-43b6-81c6-45e53527cf93", "Fire of the Rising Moons")),
  // Phase 14.6A: provider SHOW parented to Disneyland Park (verified 2026-11-19); previously provider-only (location row removed).
  mapped("Storytelling at Royal Theatre", "disneyland", show("72340a8a-b6d2-474f-aca5-5ea7d2d52335", "Storytelling at Royal Theatre")),

  // ---- Disney California Adventure ----
  // World of Color keeps ONE canonical identity; the provider publishes each edition as its own SHOW record
  // (ONE verified earlier; "Season of Light" is the 2026 holiday edition, verified 2026-11-18).
  mapped(
    "World of Color", "dca",
    show("e46d8982-4991-4b9e-8e4a-b519d3ca6060", "World of Color – ONE"),
    show("895a5be5-80ec-498e-a2a6-ec42b8ff96f2", "World of Color - Season of Light"),
    // Dec 2026: the classic edition's SHOW record (verified 2026-12-07; "World of Color", SHOW under DCA). Classic version returns 2027-02-19.
    show("73b3de7c-e39b-4064-9b13-e109e3b684cc", "World of Color"),
  ),
  // Dec 2026: announced Feb 19, 2027 nighttime projection on the Carthay Circle façade. No provider SHOW record verified; never guessed.
  unmapped("The Muppets Take Carthay Circle", "dca", `${NOT_IN_PROVIDER}; begins 2027-02-19 (official announcement)`),
  // Phase 14.4B: provider SHOW parented to DCA (verified 2026-11-10); Plaza de la Familia festival show.
  mapped("The Storytellers of Plaza de la Familia Celebrate The Musical World of Coco!", "dca", show("0ee981af-9e3b-4c36-80a2-a7f00fa4841f", "The Storytellers of Plaza de la Familia Celebrate The Musical World of Coco!")),
  // Phase 14.6A: no provider SHOW record out of season (DCA children verified 2026-11-19: 54 SHOWs, none match). Never guessed; map when published.
  unmapped("Mulan's Lunar New Year Procession", "dca", `${NOT_IN_PROVIDER}; Lunar New Year festival only (2026 run Jan 23–Feb 22; 2027 run Jan 22–Feb 21 officially announced 2026-12-01, provider SHOW still unpublished)`),
  unmapped("Frightfully Fun Parade", "dca", `${NOT_IN_PROVIDER}; replaced for 2026 by Madame Leota's Swinging Wake`),
  // Phase 14.4B: provider lists a DCA-parented SHOW (distinct UUID from the Hollywood Studios one; verified 2026-11-10).
  mapped("Disney Jr. Mickey Mouse Clubhouse Live!", "dca", show("8c0a4fdb-69e0-4e4e-ab80-d8247edabe3a", "Disney Jr. Mickey Mouse Clubhouse Live!")),
  // Holidays at the Disneyland Resort 2026 refresh: provider SHOW records verified 2026-11-18 (/children + /live).
  mapped("Mickey's Happy Holidays", "dca", show("20634d43-a2ae-4b4f-94ea-c97b87aa0e4f", "Mickey's Happy Holidays")),
  mapped("Disney ¡Viva Navidad! Street Party", "dca", show("7cf3a265-bf29-43a4-bb91-810b1be48d85", "Disney ¡Viva Navidad! Street Party")),
  mapped("Mirabel's Gifts of the Season", "dca", show("dac70470-4a37-444b-8c13-2654fc13488e", "Mirabel's Gifts of the Season")),
  mapped("A Musical Christmas with Mariachi Alegría de Disneyland & Miguel!", "dca", show("98007d9f-67c5-45c5-8b35-aeeed82c27d6", "A Musical Christmas with Mariachi Alegría de Disneyland & Miguel!")),
  mapped(
    "Madame Leota's Swinging Wake – A Haunted Mansion Street Party", "dca",
    show("26468072-7cdf-4d3b-a5fb-b110d51b177f", "Madame Leota's Swinging Wake – A Haunted Mansion Street Party at Oogie Boogie Bash"),
  ),

  // ---- Magic Kingdom ----
  mapped("Happily Ever After", "mk", show("22b78ed9-a692-47cb-b6a4-6d1224ff67e3", "Happily Ever After")),
  mapped("Disney Starlight: Dream the Night Away", "mk", show("d69261dc-62b8-434c-83bd-93649b43c408", "Disney Starlight: Dream the Night Away")),
  mapped("Festival of Fantasy Parade", "mk", show("ee56b2f3-fd49-4a29-ae1a-2d321549a633", "Disney Festival of Fantasy Parade")),
  mapped("Disney Adventure Friends Cavalcade", "mk", show("f819079e-644e-4fce-bda3-26b899ac7027", "Disney Adventure Friends Cavalcade")),
  // Phase 14.6A: provider SHOW parented to Magic Kingdom (verified 2026-11-19).
  mapped("Mickey's Magical Friendship Faire", "mk", show("4c31b3ad-5dc9-437f-ac1a-0fdff36a2818", "Mickey's Magical Friendship Faire")),
  mapped("Mickey's Boo-To-You Halloween Parade", "mk", show("5c00cd7c-b207-4d9d-9c8c-a8d418fc5425", "Mickey’s Boo-To-You Halloween Parade at Mickey's Not-So-Scary Halloween Party")),
  // Phase 14.4B: Christmas parade is published as a standalone SHOW (performs on non-party dates too) plus a
  // party-labelled SHOW. Both are the same DWP show; a verified performance today overrides seasonal hiding.
  mapped(
    "Mickey's Once Upon a Christmastime Parade", "mk",
    show("1a6e4b4a-fdf4-4379-83e4-741c9f5c343e", "Mickey's Once Upon a Christmastime Parade"),
    show("99baf196-9dfc-4b13-af77-025e87ac2a7d", "Mickey's Once Upon a Christmastime Parade at Mickey's Very Merry Christmas Party"),
  ),
  mapped("Disney's Not-So-Spooky Spectacular", "mk", show("05ca3e51-580b-44ca-8046-7d3e57a6d248", "Disney’s Not-So-Spooky Spectacular at Mickey's Not-So-Scary Halloween Party")),
  mapped("Hocus Pocus Villain Spelltacular", "mk", show("6d74b3d9-f977-4c9b-8114-93969b51b105", "Hocus Pocus Villain Spelltacular")),
  // Phase 14.4B: Mickey's Very Merry Christmas Party SHOW records (provider names carry an "at Mickey's Very Merry Christmas Party" suffix).
  // Phase 15.3: the provider also publishes a plain-named twin SHOW (same park parent and coordinates, verified 2026-12-21) —
  // the same show, so both records belong to the one DWP entry (like the Christmas parade) instead of surfacing as a provider-only duplicate.
  mapped(
    "Minnie's Wonderful Christmastime Fireworks", "mk",
    show("bb28947d-a747-44f0-ac71-1fa8188f4cee", "Minnie's Wonderful Christmastime Fireworks at Mickey's Very Merry Christmas Party"),
    show("42054821-053b-4994-aec5-da4de9c68aba", "Minnie's Wonderful Christmastime Fireworks"),
  ),
  mapped(
    "Mickey's Most Merriest Celebration", "mk",
    show("767b8357-ce52-4e09-810f-30ee81f8136c", "Mickey's Most Merriest Celebration at Mickey's Very Merry Christmas Party"),
    show("b036a7e0-07bf-4544-aee0-4fd2d44a670e", "Mickey's Most Merriest Celebration"),
  ),
  mapped("Frozen Holiday Surprise", "mk", show("46a67154-8d90-427a-ad5c-700b41d90966", "Frozen Holiday Surprise")),

  // ---- EPCOT ----
  mapped("Luminous The Symphony of Us", "epcot", show("3dbf1ff2-eee0-44a9-8cd9-22bf920e81e9", "Luminous The Symphony of Us")),
  // Phase 15.3: the provider publishes the Holidays run as "Candlelight Processional at EPCOT International Festival of the Holidays"
  // (verified 2026-12-21, /children + /live, OPERATING with performances). It is the same DWP show — mapping it here (instead of leaving it
  // provider-only) is what stops the duplicate card; seasonal association, lifecycle exemption and official-schedule precedence are unchanged.
  mapped("Candlelight Processional", "epcot", show("15041177-f4eb-4a2f-ba20-a143134e9694", "Candlelight Processional at EPCOT International Festival of the Holidays")),
  // Maintenance 2026-12-08: SHOW record verified in EPCOT (OPERATING, published performance times); seasonal association/visibility unchanged.
  mapped("JOYFUL! A Celebration of the Season", "epcot", show("60cd5f33-55a5-42f2-9f54-541db58149b8", "JOYFUL! A Celebration of the Season")),
  // Phase 15.5A: the Canada Mill Stage — year-round stage record plus the run-only holiday record (identical showtimes, verified 2026-12-21).
  // One identity; the Voyageurs record's absence outside the run is not incompleteness (seasonalEntertainmentDisplayNames.ts).
  mapped("Entertainment at Canada Mill Stage", "epcot",
    show("6e70f3fb-faab-41b1-8d26-b85d1c5cfa26", "Entertainment at Canada Mill Stage"),
    show("ec3e507a-86a4-4a87-9fff-457893613ed7", "Canada Pavilion – Canadian Holiday Voyageurs"),
  ),
  unmapped("Disney on Broadway Concert Series", "epcot", `${NOT_IN_PROVIDER} (Festival of the Arts concert run; EPCOT children verified 2026-11-16, no matching SHOW)`),
  // Phase 14.6B: promoted from provider-only; SHOW records verified in EPCOT /children 2026-11-19 (festival-named provider records, same UUIDs as before).
  mapped("Garden Rocks Concert Series", "epcot", show("0e35a7a2-c2cd-451b-88e2-afc9d370e69e", "Garden Rocks Concert Series at EPCOT International Flower & Garden Festival")),
  mapped("Eat to the Beat Concert Series", "epcot", show("d6bb186c-382f-4ae6-bc76-fde8f141ed69", "Eat to the Beat Concert Series Presented by Enterprise® at EPCOT International Food & Wine Festival")),

  // ---- Hollywood Studios ----
  mapped("Fantasmic!", "hs", show("42328c39-76ab-4f03-b862-4206c8d9f7bb", "Fantasmic!")),
  mapped("Beauty and the Beast Live on Stage", "hs", show("375197ac-27ac-41f7-bd93-f4e9b9fc4d5d", "Beauty and the Beast – Live on Stage")),
  mapped("For the First Time in Forever: A Frozen Sing-Along Celebration", "hs", show("d91a0e9a-8652-4036-822f-e7b12b381273", "For the First Time in Forever: A Frozen Sing-Along Celebration")),
  mapped("Indiana Jones Epic Stunt Spectacular", "hs", show("7357772c-6b11-4a8d-af97-05a1bb45f001", "Indiana Jones™ Epic Stunt Spectacular!")),
  mapped("Wonderful World of Animation", "hs", show("b1ed574f-40f2-4132-a1ee-893a276633c8", "Wonderful World of Animation")),
  mapped("Disney Movie Magic", "hs", show("90ab2c64-e05c-4783-bde5-fddf41f78402", "Disney Movie Magic")),
  mapped("Disney Villains: Unfairly Ever After", "hs", show("69cb35f2-c58e-4b44-88c9-ea0cc720e075", "Disney Villains: Unfairly Ever After")),
  mapped("The Little Mermaid – A Musical Adventure", "hs", show("a7763ca6-bca3-4e78-b75c-22886aa06bec", "The Little Mermaid – A Musical Adventure")),
  mapped("Disney Jr. Mickey Mouse Clubhouse Live!", "hs", show("1bbce25c-36eb-4d16-9216-4a1bbd46932b", "Disney Jr. Mickey Mouse Clubhouse Live!")),
  // Disney Jollywood Nights (party) shows: provider names carry an "at Disney Jollywood Nights" suffix (naming variant → name_drift warning only).
  // Phase 15.7B: a plain-named twin SHOW of the same stage show (same park and location; no separate daytime show on Disney's pages).
  mapped(
    "Disney Holidays in Hollywood",
    "hs",
    show("f13be6e2-40fd-46d2-895f-eef97bf65d3b", "Disney Holidays in Hollywood at Disney Jollywood Nights"),
    show("e7ace92d-8b4a-41e2-b865-cee1ed883b6b", "Disney Holidays in Hollywood"),
  ),
  mapped("What’s This? Tim Burton’s The Nightmare Before Christmas Sing-Along", "hs", show("50b2b97f-415d-447f-9198-cebf57755858", "What’s This? Tim Burton’s The Nightmare Before Christmas Sing-Along at Disney Jollywood Nights")),
  mapped("Glisten!", "hs", show("078e80f0-8569-45c9-a324-a767ef46ea98", "Glisten! at Disney Jollywood Nights")),
  mapped("Jingle Bell, Jingle BAM!", "hs", show("8890a911-f69e-462a-8731-8be2086c4b08", "Jingle Bell, Jingle BAM! at Disney Jollywood Nights")),

  // ---- Animal Kingdom ----
  mapped("Festival of the Lion King", "ak", show("3a4e0f49-f9ff-4481-a95b-d4952cdf6097", "Festival of the Lion King")),
  mapped("Finding Nemo: The Big Blue... and Beyond!", "ak", show("95712b31-ceed-4f7d-be3e-3d5e6badac5c", "Finding Nemo: The Big Blue... and Beyond!")),
  // Phase 14.6A: provider SHOW records parented to Animal Kingdom (verified 2026-11-19); previously provider-only (location rows removed).
  mapped("Feathered Friends in Flight!", "ak", show("d8214ba6-22a7-4a92-8977-bae3779d5c4c", "Feathered Friends in Flight!")),
  mapped("Tree of Life Awakenings", "ak", show("2a55aee6-c87a-4bda-a3d4-b022693a62a3", "Tree of Life Awakenings")),
];

const MAPPING_BY_KEY: Map<string, EntertainmentProviderMapping> = new Map();
const DWP_BY_PROVIDER_ID: Map<string, { dwpName: string; parkId: ParkId }> = new Map();
for (const m of THEMEPARKS_ENTERTAINMENT_MAPPING) {
  const key = entertainmentMappingKey(m.parkId, m.dwpName);
  if (!MAPPING_BY_KEY.has(key)) MAPPING_BY_KEY.set(key, m);
  if (m.disposition === "mapped") {
    for (const ref of m.provider) {
      if (!DWP_BY_PROVIDER_ID.has(ref.entityId)) DWP_BY_PROVIDER_ID.set(ref.entityId, { dwpName: m.dwpName, parkId: m.parkId });
    }
  }
}

// ============================================
// LEGACY PROVIDER IDENTITY (Phase 14.5D)
// ============================================

/**
 * Provider identity for LEGACY catalog entertainment (`getLegacyEntertainmentPlaces()`), the
 * ONLY source the legacy-comeback monitor trusts. One explicit, park-qualified disposition per
 * legacy identity, keyed exactly like the active table; no name-based or fuzzy matching.
 *
 * A legacy show can come back automatically only when it is `mapped` to provider SHOW entities
 * that are verified (live `/entity/{park}/children` record whose identity matches the legacy
 * show) and UNAMBIGUOUS (`isLegacyIdentityEstablished`: structurally valid, each id owned by this
 * one legacy entry, and not claimed by any active mapping). Add a `mapped(...)` entry here only
 * after verifying the live record's identity; never carry a historical UUID over unverified.
 * `unmapped` = no verifiable provider entity (the show can never auto-resurface). Registering a
 * ref also removes that entity from All Entertainment's provider-only inventory (no duplicates).
 *
 * Verified 2026-11-18 against `GET /v1/entity/{park}/children` (Disneyland Park, DCA): neither
 * legacy show has a provider SHOW record, so both are `unmapped` today and nothing can resurface
 * until the provider publishes a matching entity and it is registered here.
 */
export const LEGACY_ENTERTAINMENT_PROVIDER_MAPPING: EntertainmentProviderMapping[] = [
  unmapped("Together Forever — A Pixar Nighttime Spectacular", "disneyland", "No provider SHOW entity in park children (verified 2026-11-18); ended, no announced return"),
  unmapped("Better Together: A Pixar Pals Celebration!", "dca", "No provider SHOW entity in park children (verified 2026-11-18); ended Aug 3, 2025, not returning in 2026"),
];

/** Explicit legacy disposition for an exact legacy (park, name), or undefined. */
export function getLegacyProviderMapping(
  dwpName: string,
  parkId: ParkId,
  mapping: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
): EntertainmentProviderMapping | undefined {
  const key = entertainmentMappingKey(parkId, dwpName);
  return mapping.find((m) => entertainmentMappingKey(m.parkId, m.dwpName) === key);
}

/** Lowercase provider entity ids registered for legacy identities (claimed: never provider-only). */
export function legacyProviderEntityIds(mapping: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING): Set<string> {
  const ids = new Set<string>();
  for (const m of mapping) if (m.disposition === "mapped") for (const r of m.provider) ids.add(r.entityId.toLowerCase());
  return ids;
}

/**
 * Offline structural audit of the legacy registry: exactly one disposition per legacy identity, no
 * entry for a non-legacy identity (active identities live in the active table), canonical unique
 * UUIDs, mapped entries carry refs, and no provider id is shared with an active mapping.
 */
export function validateLegacyProviderMapping(
  legacy: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
  active: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  legacyPlaces: ReadonlyArray<{ name: string; parkId?: ParkId }> = getLegacyEntertainmentPlaces(),
): MappingFinding[] {
  const findings: MappingFinding[] = [];
  const add = (kind: MappingFindingKind, key: string, detail: string) => findings.push({ kind, severity: "error", key, detail });
  const legacyKeys = new Set<string>();
  for (const p of legacyPlaces) if (p.parkId) legacyKeys.add(entertainmentMappingKey(p.parkId, p.name));
  const activeIds = new Map<string, string>();
  for (const m of active) if (m.disposition === "mapped") for (const r of m.provider) activeIds.set(r.entityId.toLowerCase(), entertainmentMappingKey(m.parkId, m.dwpName));
  const seen = new Set<string>();
  const idOwner = new Map<string, string>();
  for (const m of legacy) {
    const key = entertainmentMappingKey(m.parkId, m.dwpName);
    if (seen.has(key)) add("duplicate_mapping", key, "More than one legacy mapping entry for the same (park, name)");
    seen.add(key);
    if (!legacyKeys.has(key)) add("legacy_unknown_identity", key, "Legacy mapping does not correspond to a legacy catalog identity (park-qualified exact name)");
    if (m.disposition !== "mapped") continue;
    if (m.provider.length === 0) add("empty_provider_refs", key, "Mapped legacy entry has no provider refs");
    for (const r of m.provider) {
      const id = r.entityId.toLowerCase();
      if (!CANONICAL_UUID_RE.test(r.entityId)) add("invalid_uuid", key, `Provider id ${r.entityId} is not a lowercase canonical UUID`);
      if (r.entityType !== "SHOW") add("legacy_ambiguous_provider_id", key, `Provider id ${r.entityId} is not a SHOW record`);
      const activeOwner = activeIds.get(id);
      if (activeOwner) add("legacy_ambiguous_provider_id", key, `Provider id ${r.entityId} is also mapped to active entry ${activeOwner}`);
      const owner = idOwner.get(id);
      if (owner !== undefined) {
        // Ambiguous for BOTH owners: neither legacy show can claim the entity.
        add("duplicate_provider_id", key, `Provider id ${r.entityId} already mapped by legacy entry ${owner}`);
        if (owner !== key) add("duplicate_provider_id", owner, `Provider id ${r.entityId} is also mapped by legacy entry ${key}`);
      } else idOwner.set(id, key);
    }
  }
  for (const k of legacyKeys) if (!seen.has(k)) add("legacy_missing_disposition", k, "Legacy catalog identity has no explicit provider disposition");
  return findings;
}

/**
 * Legacy identity is established only when the registry entry is `mapped` with ≥ 1 ref and its key
 * and ids carry no structural finding (unknown identity, duplicate, invalid id, shared with an active
 * mapping or another legacy entry). Unmapped, ambiguous or malformed → false: such a show is never
 * observed, so it can never resurface. Static data only.
 */
export function isLegacyIdentityEstablished(
  parkId: ParkId,
  name: string,
  legacy: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
  active: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  legacyPlaces: ReadonlyArray<{ name: string; parkId?: ParkId }> = getLegacyEntertainmentPlaces(),
): boolean {
  const key = entertainmentMappingKey(parkId, name);
  const m = getLegacyProviderMapping(name, parkId, legacy);
  if (!m || m.disposition !== "mapped" || m.provider.length === 0) return false;
  if (!legacyPlaces.some((p) => p.parkId === parkId && p.name === name)) return false;
  return !validateLegacyProviderMapping(legacy, active, legacyPlaces).some((f) => f.key === key);
}

// ============================================
// LEGACY IDENTITY DISCOVERY (Phase 14.5D follow-up)
// ============================================

/**
 * A provider SHOW entity automatically matched to a legacy catalog identity and persisted
 * (`entertainment_legacy_identity`). It plays the role of a manual `mapped(...)` entry for
 * observation purposes, but a MANUAL `mapped` entry always wins (`mergeDiscoveredLegacyIdentities`).
 */
export interface DiscoveredLegacyIdentity {
  parkId: ParkId;
  /** Exact canonical legacy catalog name. */
  name: string;
  /** Lowercase canonical provider UUID. */
  entityId: string;
  /** Provider's display name when validated (informational). */
  providerName: string;
}

/**
 * Effective legacy registry = manual registry with validated discovered identities filled in for legacy
 * shows whose manual entry is not `mapped`. A manual `mapped` entry is authoritative (a discovered id is
 * ignored). A discovered identity that would be ambiguous (shared with an active mapping, another legacy
 * entry or another discovered identity) or malformed is dropped, so a conflicting id never establishes
 * identity. Pure.
 */
export function mergeDiscoveredLegacyIdentities(
  discovered: ReadonlyArray<DiscoveredLegacyIdentity> | null | undefined,
  manual: EntertainmentProviderMapping[] = LEGACY_ENTERTAINMENT_PROVIDER_MAPPING,
  active: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  legacyPlaces: ReadonlyArray<{ name: string; parkId?: ParkId }> = getLegacyEntertainmentPlaces(),
): EntertainmentProviderMapping[] {
  if (!Array.isArray(discovered) || discovered.length === 0) return manual;
  let merged = manual.slice();
  // An id claimed by more than one discovered identity is ambiguous for all of them.
  const idCount = new Map<string, number>();
  for (const x of discovered) if (x && typeof x.entityId === "string") idCount.set(x.entityId.toLowerCase(), (idCount.get(x.entityId.toLowerCase()) ?? 0) + 1);
  for (const dId of discovered) {
    if (dId && typeof dId.entityId === "string" && (idCount.get(dId.entityId.toLowerCase()) ?? 0) > 1) continue;
    if (!dId || typeof dId.entityId !== "string" || !legacyPlaces.some((p) => p.parkId === dId.parkId && p.name === dId.name)) continue;
    const key = entertainmentMappingKey(dId.parkId, dId.name);
    const cur = merged.find((m) => entertainmentMappingKey(m.parkId, m.dwpName) === key);
    if (cur?.disposition === "mapped") continue; // manual mapping is authoritative
    const entry: EntertainmentProviderMapping = { dwpName: dId.name, parkId: dId.parkId, disposition: "mapped", provider: [{ entityId: dId.entityId.toLowerCase(), entityType: "SHOW", providerName: dId.providerName }] };
    const next = [...merged.filter((m) => m !== cur), entry];
    // Ambiguity/malformed → drop the discovered identity (and any other sharing its id), keep the rest.
    if (validateLegacyProviderMapping(next, active, legacyPlaces).some((f) => f.key === key)) continue;
    merged = next;
  }
  // A shared id invalidates BOTH owners: re-check every synthesized entry after all merges.
  const bad = new Set(validateLegacyProviderMapping(merged, active, legacyPlaces).map((f) => f.key));
  return merged.map((m) => (m.disposition === "mapped" && bad.has(entertainmentMappingKey(m.parkId, m.dwpName)) && !manual.includes(m)
    ? ({ dwpName: m.dwpName, parkId: m.parkId, disposition: "unmapped", reason: "discovered identity rejected as ambiguous" } as EntertainmentProviderMapping)
    : m));
}

export type LegacyDiscoveryFlagKind =
  | "identity_discovered" // new validated identity (persisted)
  | "identity_change" // provider UUID changed; old identity superseded (history kept under the same canonical show)
  | "identity_candidate"; // uncertain candidate (never persisted, never surfaces)

export interface LegacyDiscoveryFlag {
  kind: LegacyDiscoveryFlagKind;
  /** Park-qualified canonical key of the legacy show the candidate resembles. */
  showKey: string;
  showName: string;
  evidence: Record<string, unknown>;
}

export interface LegacyDiscoveryResult {
  /** New validated identities to persist (at most one per legacy show). */
  identities: DiscoveredLegacyIdentity[];
  /** Previously validated identities replaced by `identities` (same showKey, old entity absent from the feed). */
  superseded: Array<{ showKey: string; entityId: string }>;
  flags: LegacyDiscoveryFlag[];
}

export interface LegacyDiscoveryInput {
  parkId: ParkId;
  /** Provider park UUID (lowercase) for park qualification. */
  parkUuid: string;
  /** The park's live entities (ids/names/types as published). Caller guarantees a fresh, healthy, non-stale payload with nothing dropped. */
  live: ReadonlyArray<{ entityId: string; name: string; entityType: string; parkId: string | null }>;
  /** Persisted validated identities (all parks are fine; only this park's are used for supersession, all for ownership). */
  existing: ReadonlyArray<DiscoveredLegacyIdentity>;
  manual?: EntertainmentProviderMapping[];
  active?: EntertainmentProviderMapping[];
  legacyPlaces?: ReadonlyArray<{ name: string; parkId?: ParkId; resort?: ResortId }>;
}

/**
 * Pure legacy-identity discovery for one park. A provider entity is a candidate for a legacy show only when
 * its published name resolves — through the maintained resolver (`resolveEntertainmentKey`: exact normalized
 * canonical name or approved legacy alias, resort-scoped, no fuzzy matching) — to a legacy catalog identity of
 * THIS park that is not an active identity. It is accepted only when it is a SHOW with a canonical UUID owned
 * by the park, the single candidate for that show, and unclaimed by any active mapping, manual legacy mapping,
 * persisted identity of another show, or a second legacy show. Everything uncertain (wrong type/park,
 * malformed id, duplicates, conflicts, a UUID change while the old entity is still published) becomes an audit
 * flag and never an identity. Manual `mapped` entries are authoritative: discovery skips those shows.
 */
export function discoverLegacyProviderIdentities(input: LegacyDiscoveryInput): LegacyDiscoveryResult {
  const { parkId } = input;
  const manual = input.manual ?? LEGACY_ENTERTAINMENT_PROVIDER_MAPPING;
  const active = input.active ?? THEMEPARKS_ENTERTAINMENT_MAPPING;
  const legacyPlaces = input.legacyPlaces ?? getLegacyEntertainmentPlaces();
  const resort = PARK_TO_RESORT[parkId] as ResortId;
  const out: LegacyDiscoveryResult = { identities: [], superseded: [], flags: [] };
  const activeKeys = new Set(ENTERTAINMENT_PLACES.map((p) => entertainmentMappingKey(p.parkId as ParkId, p.name)));
  const activeIds = new Set<string>();
  for (const m of active) if (m.disposition === "mapped") for (const r of m.provider) activeIds.add(r.entityId.toLowerCase());
  const manualMappedKeys = new Set(manual.filter((m) => m.disposition === "mapped").map((m) => entertainmentMappingKey(m.parkId, m.dwpName)));
  const manualIds = legacyProviderEntityIds(manual);
  const liveIds = new Set(input.live.map((e) => e.entityId.toLowerCase()));

  // 1. name → legacy identity (via the maintained resolver); group per legacy show.
  type Cand = { entityId: string; name: string; entityType: string; parkId: string | null; clean: boolean; reason: string | null };
  const byShow = new Map<string, { place: { name: string; parkId?: ParkId }; cands: Cand[] }>();
  for (const e of input.live) {
    const k = resolveEntertainmentKey(e.name, resort);
    if (!k) continue;
    const place = legacyPlaces.find((p) => p.parkId && `${p.parkId}:${k}` === entertainmentMappingKey(p.parkId, p.name));
    if (!place || !place.parkId) continue;
    if (activeKeys.has(entertainmentMappingKey(place.parkId, place.name))) continue; // an identity lives in exactly one catalog
    const showKey = entertainmentMappingKey(place.parkId, place.name);
    const id = e.entityId.toLowerCase();
    let reason: string | null = null;
    if (place.parkId !== parkId) reason = "wrong_park: name matches a legacy show of another park";
    else if (e.entityType !== "SHOW") reason = `wrong_type: provider entityType is ${e.entityType}, expected SHOW`;
    else if (!CANONICAL_UUID_RE.test(e.entityId)) reason = "malformed_id: not a lowercase canonical UUID";
    else if (e.parkId !== null && e.parkId.toLowerCase() !== input.parkUuid.toLowerCase()) reason = "wrong_park: entity belongs to a different provider park";
    const slot = byShow.get(showKey) ?? { place, cands: [] };
    slot.cands.push({ entityId: id, name: e.name, entityType: e.entityType, parkId: e.parkId, clean: reason === null, reason });
    byShow.set(showKey, slot);
  }
  // An entity matching two legacy shows is a conflict for both.
  const showsOfEntity = new Map<string, Set<string>>();
  for (const [sk, v] of byShow) for (const c of v.cands) showsOfEntity.set(c.entityId, (showsOfEntity.get(c.entityId) ?? new Set()).add(sk));
  const existingByShow = new Map(input.existing.map((x) => [entertainmentMappingKey(x.parkId, x.name), x]));
  const ownerOfExisting = new Map(input.existing.map((x) => [x.entityId.toLowerCase(), entertainmentMappingKey(x.parkId, x.name)]));
  const claimedNow = new Set<string>();

  const flag = (kind: LegacyDiscoveryFlagKind, showKey: string, showName: string, evidence: Record<string, unknown>) => out.flags.push({ kind, showKey, showName, evidence });
  for (const [showKey, { place, cands }] of [...byShow].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (manualMappedKeys.has(showKey)) continue; // manual mapping is authoritative
    const listing = cands.map((c) => ({ entityId: c.entityId, providerName: c.name, entityType: c.entityType, rejected: c.reason }));
    const uncertain = (reason: string) => flag("identity_candidate", showKey, place.name, { reason, candidates: listing });
    const rejected = cands.filter((c) => !c.clean);
    const clean = cands.filter((c) => c.clean);
    if (clean.length === 0) { uncertain(rejected[0]?.reason ?? "no clean candidate"); continue; }
    if (rejected.length > 0 || clean.length > 1) { uncertain(clean.length > 1 ? "duplicate_candidates: more than one provider entity matches this legacy show" : "conflicting_candidates: a rejected candidate also matches this legacy show"); continue; }
    const c = clean[0];
    const sharedShows = showsOfEntity.get(c.entityId);
    if (sharedShows && sharedShows.size > 1) { uncertain("conflict: the entity matches more than one legacy show"); continue; }
    if (activeIds.has(c.entityId)) { uncertain("conflict: entity is mapped to an active catalog show"); continue; }
    if (manualIds.has(c.entityId)) { uncertain("conflict: entity is manually mapped to another legacy show"); continue; }
    const owner = ownerOfExisting.get(c.entityId);
    if (owner && owner !== showKey) { uncertain("conflict: entity is already the persisted identity of another show"); continue; }
    if (claimedNow.has(c.entityId)) { uncertain("conflict: entity already claimed in this run"); continue; }
    const prev = existingByShow.get(showKey);
    if (prev && prev.entityId.toLowerCase() === c.entityId) continue; // unchanged
    const identity: DiscoveredLegacyIdentity = { parkId, name: place.name, entityId: c.entityId, providerName: c.name };
    if (prev) {
      if (liveIds.has(prev.entityId.toLowerCase())) { uncertain("conflict: a different entity matches while the validated entity is still published"); continue; }
      claimedNow.add(c.entityId);
      out.identities.push(identity);
      out.superseded.push({ showKey, entityId: prev.entityId.toLowerCase() });
      flag("identity_change", showKey, place.name, { previousEntityId: prev.entityId, previousProviderName: prev.providerName, entityId: c.entityId, providerName: c.name, history: "evidence stays under the same canonical show; the UUID change is flagged for audit, never silently merged" });
      continue;
    }
    claimedNow.add(c.entityId);
    out.identities.push(identity);
    flag("identity_discovered", showKey, place.name, { entityId: c.entityId, providerName: c.name, entityType: c.entityType });
  }
  return out;
}

// ============================================
// LOOKUPS (exact key only — never name-based remapping)
// ============================================

/** Explicit disposition for an active DWP entertainment entry, or undefined. */
export function getEntertainmentProviderMapping(dwpName: string, parkId: ParkId): EntertainmentProviderMapping | undefined {
  return MAPPING_BY_KEY.get(entertainmentMappingKey(parkId, dwpName));
}

/** Provider refs for a DWP entry; empty when unmapped/unknown. Park is required (names repeat across parks). */
export function getThemeParksEntertainmentRefs(dwpName: string, parkId: ParkId): ProviderEntityRef[] {
  const m = getEntertainmentProviderMapping(dwpName, parkId);
  return m && m.disposition === "mapped" ? m.provider : [];
}

/** Provider UUID (any case) → the DWP entry it is explicitly mapped to, else null (e.g. provider-only). */
export function resolveDwpEntertainmentFromThemeParksId(entityId: string): { dwpName: string; parkId: ParkId } | null {
  return DWP_BY_PROVIDER_ID.get(entityId.toLowerCase()) ?? null;
}

// ============================================
// VERIFICATION (pure)
// ============================================

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ActivePlace = { name: string; parkId: ParkId };

function activePlaces(places: typeof ENTERTAINMENT_PLACES): { active: ActivePlace[]; missingPark: string[] } {
  const active: ActivePlace[] = [];
  const missingPark: string[] = [];
  for (const p of places) {
    if (p.parkId) active.push({ name: p.name, parkId: p.parkId });
    else missingPark.push(p.name);
  }
  return { active, missingPark };
}

/**
 * Offline structural audit: every active DWP entertainment entry has exactly
 * one explicit disposition; no mapping refers to a non-active entry; provider
 * UUIDs are canonical (lowercase) and globally unique; mapped entries carry
 * at least one ref.
 */
export function validateEntertainmentMappingStructure(
  mapping: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  places: typeof ENTERTAINMENT_PLACES = ENTERTAINMENT_PLACES,
): MappingFinding[] {
  const findings: MappingFinding[] = [];
  const add = (kind: MappingFindingKind, key: string, detail: string) =>
    findings.push({ kind, severity: "error", key, detail });
  const { active, missingPark } = activePlaces(places);
  for (const name of missingPark) add("missing_disposition", name, "Active DWP entertainment entry has no parkId, so it cannot be keyed/mapped");

  const activeKeys = new Set(active.map((a) => entertainmentMappingKey(a.parkId, a.name)));
  const seen = new Set<string>();
  const idOwner = new Map<string, string>();
  for (const m of mapping) {
    const key = entertainmentMappingKey(m.parkId, m.dwpName);
    if (seen.has(key)) add("duplicate_mapping", key, "More than one mapping entry for the same (park, name)");
    seen.add(key);
    if (!activeKeys.has(key)) add("orphan_mapping", key, "Mapping does not correspond to an active DWP entertainment entry (legacy/renamed/removed)");
    if (m.disposition !== "mapped") continue;
    if (m.provider.length === 0) add("empty_provider_refs", key, "Mapped entry has no provider refs");
    for (const ref of m.provider) {
      if (!CANONICAL_UUID_RE.test(ref.entityId)) add("invalid_uuid", key, `Provider id ${ref.entityId} is not a lowercase canonical UUID`);
      const owner = idOwner.get(ref.entityId);
      if (owner !== undefined) add("duplicate_provider_id", key, `Provider id ${ref.entityId} already mapped by ${owner}`);
      else idOwner.set(ref.entityId, key);
    }
  }
  for (const a of active) {
    const key = entertainmentMappingKey(a.parkId, a.name);
    if (!seen.has(key)) add("missing_disposition", key, "Active DWP entertainment entry is neither mapped nor intentionally unmapped");
  }
  return findings;
}

/**
 * Audits the mapping against provider park children (already normalized by
 * `getChildren`). Reports drift as findings; never changes the mapping.
 * Provider-only SHOW entities (no DWP mapping) are preserved in `providerOnly`.
 */
export function verifyEntertainmentMapping(
  childrenByPark: Partial<Record<ParkId, ThemeParksChildren>>,
  mapping: EntertainmentProviderMapping[] = THEMEPARKS_ENTERTAINMENT_MAPPING,
  places: typeof ENTERTAINMENT_PLACES = ENTERTAINMENT_PLACES,
): EntertainmentMappingReport {
  const findings = validateEntertainmentMappingStructure(mapping, places);
  const verified: EntertainmentMappingReport["verified"] = [];
  const unmappedOut: EntertainmentMappingReport["unmapped"] = [];
  const droppedChildren: EntertainmentMappingReport["droppedChildren"] = {};

  const parkIds = Object.keys(THEMEPARKS_PARKS) as ParkId[];
  const indexByPark = new Map<ParkId, Map<string, ThemeParksChild>>();
  const ownerPark = new Map<string, ParkId>();
  for (const parkId of parkIds) {
    const payload = childrenByPark[parkId];
    if (!payload) continue;
    const idx = new Map<string, ThemeParksChild>();
    for (const c of payload.children) { idx.set(c.entityId, c); ownerPark.set(c.entityId, parkId); }
    indexByPark.set(parkId, idx);
    droppedChildren[parkId] = payload.droppedEntries;
  }

  const mappedIds = new Set<string>(legacyProviderEntityIds()); // legacy-registered entities have an identity (14.5D): never provider-only
  const parkPayloadReported = new Set<ParkId>();
  for (const m of mapping) {
    const key = entertainmentMappingKey(m.parkId, m.dwpName);
    if (m.disposition === "unmapped") {
      unmappedOut.push({ key, dwpName: m.dwpName, parkId: m.parkId, reason: m.reason });
      continue;
    }
    let entryOk = true;
    const err = (kind: MappingFindingKind, detail: string, severity: "error" | "warning" = "error") => {
      findings.push({ kind, severity, key, detail });
      if (severity === "error") entryOk = false;
    };
    const idx = indexByPark.get(m.parkId);
    const expectedParkUuid = THEMEPARKS_PARKS[m.parkId].entityId;
    for (const ref of m.provider) {
      mappedIds.add(ref.entityId);
      if (!idx) {
        if (!parkPayloadReported.has(m.parkId)) {
          parkPayloadReported.add(m.parkId);
          findings.push({ kind: "park_payload_missing", severity: "error", key: m.parkId, detail: `No provider children supplied for park ${m.parkId}; its mappings are unverified` });
        }
        entryOk = false;
        continue;
      }
      const child = idx.get(ref.entityId);
      if (!child) {
        const elsewhere = ownerPark.get(ref.entityId);
        if (elsewhere) err("wrong_park", `Provider entity ${ref.entityId} is listed under park ${elsewhere}, expected ${m.parkId}`);
        else err("entity_missing", `Provider entity ${ref.entityId} ("${ref.providerName}") not in ${m.parkId} children`);
        continue;
      }
      if (child.parentId !== null && child.parentId !== expectedParkUuid) {
        err("parent_mismatch", `Provider entity ${ref.entityId} has parent ${child.parentId}, expected park ${expectedParkUuid}`);
      }
      if (child.entityType !== ref.entityType) {
        err("type_mismatch", `Provider entity ${ref.entityId} is ${child.entityType}, expected ${ref.entityType}`);
      }
      if (child.name !== ref.providerName) {
        err("name_drift", `Provider name changed: "${ref.providerName}" → "${child.name}" (mapping kept; review)`, "warning");
      }
    }
    if (entryOk) verified.push({ key, dwpName: m.dwpName, parkId: m.parkId, provider: m.provider });
  }

  // Provider-only entertainment: SHOW entities with no explicit DWP mapping. Preserved for future consumers.
  const providerOnly: EntertainmentMappingReport["providerOnly"] = {};
  for (const [parkId, idx] of indexByPark) {
    const extra = [...idx.values()].filter((c) => c.entityType === "SHOW" && !mappedIds.has(c.entityId));
    if (extra.length > 0) providerOnly[parkId] = extra;
  }

  return { ok: findings.every((f) => f.severity !== "error"), findings, verified, unmapped: unmappedOut, providerOnly, droppedChildren };
}

// ============================================
// DEV VERIFICATION (AGENTS.md convention — manual, not CI)
// ============================================

/**
 * Offline cases (no network). Run manually, e.g. via tsx:
 *   import { runDevThemeParksEntertainmentMappingCases } from "@/lib/themeParksEntertainmentMapping";
 *   console.log(runDevThemeParksEntertainmentMappingCases()); // [] when everything passes
 * Returns the labels of failing cases.
 */
const child = (entityId: string, name: string, entityType: string, parkId: ParkId): ThemeParksChild => ({
  entityId, name, entityType, parentId: THEMEPARKS_PARKS[parkId].entityId, externalId: null, slug: null, location: null,
});

/** Synthetic provider payload that exactly satisfies the mapping (+ one provider-only show per park). */
function devPerfectChildren(): Partial<Record<ParkId, ThemeParksChildren>> {
  const out: Partial<Record<ParkId, ThemeParksChildren>> = {};
  (Object.keys(THEMEPARKS_PARKS) as ParkId[]).forEach((parkId, i) => {
    out[parkId] = {
      entityId: THEMEPARKS_PARKS[parkId].entityId, name: parkId, entityType: "PARK", timeZone: null, droppedEntries: 0,
      children: [child(`00000000-0000-4000-8000-00000000000${i}`, `Provider-only ${parkId}`, "SHOW", parkId)],
    };
  });
  for (const m of THEMEPARKS_ENTERTAINMENT_MAPPING) {
    if (m.disposition !== "mapped") continue;
    for (const r of m.provider) out[m.parkId]!.children.push(child(r.entityId, r.providerName, r.entityType, m.parkId));
  }
  return out;
}

export function runDevThemeParksEntertainmentMappingCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };
  const kinds = (r: EntertainmentMappingReport, sev?: "error" | "warning") =>
    r.findings.filter((f) => !sev || f.severity === sev).map((f) => f.kind);

  // Completeness / disposition
  check("structure: no findings on shipped mapping", validateEntertainmentMappingStructure().length === 0);
  check("completeness: every active DWP entry has exactly one disposition",
    ENTERTAINMENT_PLACES.every((p) => p.parkId && getEntertainmentProviderMapping(p.name, p.parkId)) &&
    THEMEPARKS_ENTERTAINMENT_MAPPING.length === ENTERTAINMENT_PLACES.length);
  check("completeness: missing disposition detected",
    validateEntertainmentMappingStructure(THEMEPARKS_ENTERTAINMENT_MAPPING.slice(1)).some((f) => f.kind === "missing_disposition"));
  check("completeness: orphan (non-active/legacy) mapping detected",
    validateEntertainmentMappingStructure([...THEMEPARKS_ENTERTAINMENT_MAPPING, unmapped("Together Forever — A Pixar Nighttime Spectacular", "disneyland", "legacy")])
      .some((f) => f.kind === "orphan_mapping"));
  check("completeness: duplicate mapping entry detected",
    validateEntertainmentMappingStructure([...THEMEPARKS_ENTERTAINMENT_MAPPING, THEMEPARKS_ENTERTAINMENT_MAPPING[0]]).some((f) => f.kind === "duplicate_mapping"));
  check("completeness: active entry without parkId is a finding",
    validateEntertainmentMappingStructure(THEMEPARKS_ENTERTAINMENT_MAPPING, [{ name: "X", resort: "WDW", location: "?" }]).some((f) => f.kind === "missing_disposition"));
  check("every unmapped entry carries a reason",
    THEMEPARKS_ENTERTAINMENT_MAPPING.every((m) => m.disposition === "mapped" || m.reason.trim() !== ""));

  // UUID validity / uniqueness
  const allIds = THEMEPARKS_ENTERTAINMENT_MAPPING.flatMap((m) => (m.disposition === "mapped" ? m.provider.map((r) => r.entityId) : []));
  check("uuids: canonical lowercase and globally unique", allIds.every((i) => CANONICAL_UUID_RE.test(i)) && new Set(allIds).size === allIds.length);
  check("uuids: uppercase id flagged",
    validateEntertainmentMappingStructure([mapped("Fantasmic!", "hs", show(allIds[0].toUpperCase(), "x")), ...THEMEPARKS_ENTERTAINMENT_MAPPING.filter((m) => !(m.parkId === "hs" && m.dwpName === "Fantasmic!"))])
      .some((f) => f.kind === "invalid_uuid"));
  check("uuids: duplicate provider id across entries flagged",
    validateEntertainmentMappingStructure([...THEMEPARKS_ENTERTAINMENT_MAPPING.filter((m) => !(m.parkId === "hs" && m.dwpName === "Fantasmic!")), mapped("Fantasmic!", "hs", show(allIds[0], "x"))])
      .some((f) => f.kind === "duplicate_provider_id"));
  check("uuids: empty provider refs flagged",
    validateEntertainmentMappingStructure([...THEMEPARKS_ENTERTAINMENT_MAPPING.filter((m) => !(m.parkId === "hs" && m.dwpName === "Fantasmic!")), mapped("Fantasmic!", "hs")])
      .some((f) => f.kind === "empty_provider_refs"));

  // Duplicate-name isolation
  const dupe = (name: string) => ENTERTAINMENT_PLACES.filter((p) => p.name === name).map((p) => p.parkId!);
  for (const name of ["Fantasmic!", "Disney Jr. Mickey Mouse Clubhouse Live!"]) {
    const parks = dupe(name);
    const refs = parks.flatMap((p) => getThemeParksEntertainmentRefs(name, p).map((r) => r.entityId));
    check(`duplicate names: "${name}" keyed per park (${parks.join("/")}) with no shared ref`,
      parks.length === 2 && new Set(parks).size === 2 && new Set(refs).size === refs.length);
  }
  check("duplicate names: Fantasmic! DLR vs WDW UUIDs differ",
    getThemeParksEntertainmentRefs("Fantasmic!", "disneyland")[0].entityId !== getThemeParksEntertainmentRefs("Fantasmic!", "hs")[0].entityId);
  check("duplicate names: no name-only lookup (wrong park → no refs)", getThemeParksEntertainmentRefs("Happily Ever After", "disneyland").length === 0);
  check("reverse lookup: case-insensitive, park-qualified, null for unknown/provider-only",
    resolveDwpEntertainmentFromThemeParksId("3A4E0F49-F9FF-4481-A95B-D4952CDF6097")?.parkId === "ak" &&
    resolveDwpEntertainmentFromThemeParksId("00000000-0000-4000-8000-000000000000") === null);

  // Park/entity verification + provider-only preservation on a perfect payload
  const perfect = devPerfectChildren();
  const base = verifyEntertainmentMapping(perfect);
  check("verify: perfect provider payload is ok with no findings", base.ok && base.findings.length === 0);
  check("verify: every mapped entry verified, unmapped carried with reasons",
    base.verified.length + base.unmapped.length === THEMEPARKS_ENTERTAINMENT_MAPPING.length && base.unmapped.every((u) => u.reason !== ""));
  check("verify: provider-only show preserved, normalized, per park, not an error",
    (Object.keys(THEMEPARKS_PARKS) as ParkId[]).every((p) => base.providerOnly[p]?.length === 1 && base.providerOnly[p]![0].name === `Provider-only ${p}`));
  check("provider-only: not added to DWP catalog/mapping",
    !ENTERTAINMENT_PLACES.some((p) => p.name.startsWith("Provider-only")) && base.providerOnly.mk![0].entityId.length === 36);

  const clone = () => JSON.parse(JSON.stringify(perfect)) as typeof perfect;
  const fantasmicHs = getThemeParksEntertainmentRefs("Fantasmic!", "hs")[0];
  // entity missing
  { const p = clone(); p.hs!.children = p.hs!.children.filter((c) => c.entityId !== fantasmicHs.entityId);
    const r = verifyEntertainmentMapping(p);
    check("drift: entity removed → entity_missing error (no remap)", !r.ok && kinds(r, "error").includes("entity_missing") && !r.verified.some((v) => v.dwpName === "Fantasmic!" && v.parkId === "hs")); }
  // wrong park
  { const p = clone(); const c = p.hs!.children.find((x) => x.entityId === fantasmicHs.entityId)!;
    p.hs!.children = p.hs!.children.filter((x) => x !== c); p.mk!.children.push({ ...c, parentId: THEMEPARKS_PARKS.mk.entityId });
    const r = verifyEntertainmentMapping(p);
    check("drift: entity moved to another park → wrong_park", !r.ok && kinds(r, "error").includes("wrong_park")); }
  // parent mismatch
  { const p = clone(); p.hs!.children.find((x) => x.entityId === fantasmicHs.entityId)!.parentId = THEMEPARKS_PARKS.mk.entityId;
    check("drift: parentId ≠ expected park → parent_mismatch", kinds(verifyEntertainmentMapping(p), "error").includes("parent_mismatch")); }
  // type mismatch
  { const p = clone(); p.hs!.children.find((x) => x.entityId === fantasmicHs.entityId)!.entityType = "ATTRACTION";
    check("drift: entityType changed → type_mismatch", kinds(verifyEntertainmentMapping(p), "error").includes("type_mismatch")); }
  // name drift: warning only, mapping retained
  { const p = clone(); p.hs!.children.find((x) => x.entityId === fantasmicHs.entityId)!.name = "Fantasmic! (Renamed)";
    const r = verifyEntertainmentMapping(p);
    check("drift: provider rename → name_drift warning, still ok and still mapped (never remapped)",
      r.ok && kinds(r, "warning").includes("name_drift") && r.verified.some((v) => v.dwpName === "Fantasmic!" && v.parkId === "hs") &&
      getThemeParksEntertainmentRefs("Fantasmic!", "hs")[0].entityId === fantasmicHs.entityId); }
  // same-name provider entity with a different id must NOT be adopted
  { const p = clone(); p.hs!.children = p.hs!.children.filter((c) => c.entityId !== fantasmicHs.entityId);
    p.hs!.children.push(child("11111111-1111-4111-8111-111111111111", "Fantasmic!", "SHOW", "hs"));
    const r = verifyEntertainmentMapping(p);
    check("drift: same-named replacement entity is not silently adopted; surfaces as missing + provider-only",
      !r.ok && kinds(r, "error").includes("entity_missing") && r.providerOnly.hs!.some((c) => c.entityId === "11111111-1111-4111-8111-111111111111")); }
  // missing park payload
  { const p = clone(); delete p.dca;
    const r = verifyEntertainmentMapping(p);
    check("verify: missing park payload → park_payload_missing, its mappings not verified",
      !r.ok && kinds(r, "error").includes("park_payload_missing") && !r.verified.some((v) => v.parkId === "dca")); }
  // duplicate names stay distinct under verification: breaking the DLR Fantasmic! must not affect HS
  { const dl = getThemeParksEntertainmentRefs("Fantasmic!", "disneyland")[0];
    const p = clone(); p.disneyland!.children = p.disneyland!.children.filter((c) => c.entityId !== dl.entityId);
    const r = verifyEntertainmentMapping(p);
    check("verify: DLR Fantasmic! drift leaves HS Fantasmic! verified",
      r.findings.some((f) => f.key === entertainmentMappingKey("disneyland", "Fantasmic!")) &&
      r.verified.some((v) => v.parkId === "hs" && v.dwpName === "Fantasmic!")); }
  // partially-present multi-ref entry fails as a whole
  { const refs = getThemeParksEntertainmentRefs("Halloween Screams", "disneyland");
    const p = clone(); p.disneyland!.children = p.disneyland!.children.filter((c) => c.entityId !== refs[1].entityId);
    const r = verifyEntertainmentMapping(p);
    check("verify: multi-ref entry with one ref missing is not verified", refs.length === 2 && !r.verified.some((v) => v.dwpName === "Halloween Screams")); }
  // provider-only is not flagged when a same-park non-SHOW unmapped entity exists
  { const p = clone(); p.mk!.children.push(child("22222222-2222-4222-8222-222222222222", "Some Ride", "ATTRACTION", "mk"), child("33333333-3333-4333-8333-333333333333", "Some Cafe", "RESTAURANT", "mk"));
    const r = verifyEntertainmentMapping(p);
    check("provider-only: only unmapped SHOW entities (attractions/restaurants out of scope)", r.ok && r.providerOnly.mk!.length === 1); }

  // ---- Phase 14.4B: audited 2026-11-10 mappings, preserved unmapped entries, provider-only preservation ----
  {
    const ids = (name: string, park: ParkId) => getThemeParksEntertainmentRefs(name, park).map((r) => r.entityId).join();
    check("14.4B mapping: MK Christmas parade → standalone + party SHOW records (both, same DWP show)",
      ids("Mickey's Once Upon a Christmastime Parade", "mk") === "1a6e4b4a-fdf4-4379-83e4-741c9f5c343e,99baf196-9dfc-4b13-af77-025e87ac2a7d");
    check("14.4B mapping: Minnie's Wonderful Christmastime Fireworks → its provider SHOW",
      ids("Minnie's Wonderful Christmastime Fireworks", "mk") === "bb28947d-a747-44f0-ac71-1fa8188f4cee,42054821-053b-4994-aec5-da4de9c68aba");
    check("14.4B mapping: Mickey's Most Merriest Celebration → its provider SHOW",
      ids("Mickey's Most Merriest Celebration", "mk") === "767b8357-ce52-4e09-810f-30ee81f8136c,b036a7e0-07bf-4544-aee0-4fd2d44a670e");
    check("15.3 identity: Candlelight Processional maps to the provider's festival-named SHOW (one identity, no provider-only duplicate); plain-named MK twin records belong to their DWP entries",
      ids("Candlelight Processional", "epcot") === "15041177-f4eb-4a2f-ba20-a143134e9694" &&
      resolveDwpEntertainmentFromThemeParksId("15041177-f4eb-4a2f-ba20-a143134e9694")?.dwpName === "Candlelight Processional" &&
      resolveDwpEntertainmentFromThemeParksId("42054821-053b-4994-aec5-da4de9c68aba")?.dwpName === "Minnie's Wonderful Christmastime Fireworks" &&
      resolveDwpEntertainmentFromThemeParksId("b036a7e0-07bf-4544-aee0-4fd2d44a670e")?.dwpName === "Mickey's Most Merriest Celebration" &&
      ENTERTAINMENT_PLACES.filter((p) => /candlelight/i.test(p.name)).length === 1);
    check("15.7B identity: both Disney Holidays in Hollywood SHOW records belong to the one curated entry",
      ids("Disney Holidays in Hollywood", "hs") === "f13be6e2-40fd-46d2-895f-eef97bf65d3b,e7ace92d-8b4a-41e2-b865-cee1ed883b6b" &&
      resolveDwpEntertainmentFromThemeParksId("e7ace92d-8b4a-41e2-b865-cee1ed883b6b")?.dwpName === "Disney Holidays in Hollywood");
    check("14.4B mapping: Mickey's Mix Magic → fireworks + projection SHOW records",
      ids("Mickey's Mix Magic", "disneyland") === "d252d547-a3e4-4ae4-b6ea-e8e4b0849512,3178251f-4570-4ebf-ae2f-fb28edc7534f");
    check("14.4B mapping: DCA Clubhouse Live has its own DCA UUID, distinct from the Hollywood Studios one",
      ids("Disney Jr. Mickey Mouse Clubhouse Live!", "dca") === "8c0a4fdb-69e0-4e4e-ab80-d8247edabe3a" &&
      ids("Disney Jr. Mickey Mouse Clubhouse Live!", "dca") !== ids("Disney Jr. Mickey Mouse Clubhouse Live!", "hs"));
    const stillUnmapped: Array<[string, ParkId]> = [
      ["Wondrous Journeys", "disneyland"], ["Paint the Night", "disneyland"],
      ["Main Street Electrical Parade", "disneyland"],
      ["Remember… Dreams Come True", "disneyland"], ["The Muppets Take Carthay Circle", "dca"],
      ["Frightfully Fun Parade", "dca"],
    ];
    check("14.4B preserved: genuinely unmapped entries stay unmapped with a reason (never invented)",
      stillUnmapped.every(([n, p]) => { const m = getEntertainmentProviderMapping(n, p); return m?.disposition === "unmapped" && m.reason.trim() !== ""; }));
    check("maintenance 2026-12-08: EPCOT JOYFUL! maps to its verified SHOW record, owned only by that entry (no duplicate identity)",
      ids("JOYFUL! A Celebration of the Season", "epcot") === "60cd5f33-55a5-42f2-9f54-541db58149b8" &&
      getEntertainmentProviderMapping("JOYFUL! A Celebration of the Season", "epcot")?.disposition === "mapped" &&
      THEMEPARKS_ENTERTAINMENT_MAPPING.filter((m) => m.disposition === "mapped" && m.provider.some((r) => r.entityId === "60cd5f33-55a5-42f2-9f54-541db58149b8")).length === 1);
    // Provider-only discoveries (event-exclusive character meets etc.) are never claimed by a DWP mapping.
    const providerOnlyIds = [
      "6d3b1129-b34c-4b44-bba2-0e1790fef705", // Meet Santa Jack and Sally (MVMCP)
      "ae7db7da-a3d9-443b-b4a6-d3c4a2b66121", // Meet Stitch at Celebrity Spotlight at Disney Jollywood Nights
      "418c2111-36d4-4f07-86b2-8058014a263c", // Join Santa Claus (MVMCP)
      "8b8cb0ec-10a3-41d9-b5cb-81ea8db14370", // Character Greetings (MVMCP)
    ];
    check("14.4B provider-only: event character-meet records are not claimed by any DWP mapping",
      providerOnlyIds.every((id) => resolveDwpEntertainmentFromThemeParksId(id) === null));
    check("14.4B uuids: new mappings keep ids canonical and unique (structure clean)", validateEntertainmentMappingStructure().length === 0);
    check("14.4B mapping: Plaza de la Familia Storytellers show → its DCA SHOW record (curated, no longer provider-only)",
      ids("The Storytellers of Plaza de la Familia Celebrate The Musical World of Coco!", "dca") === "0ee981af-9e3b-4c36-80a2-a7f00fa4841f" &&
      resolveDwpEntertainmentFromThemeParksId("0ee981af-9e3b-4c36-80a2-a7f00fa4841f")?.parkId === "dca" &&
      ENTERTAINMENT_PLACES.some((p) => p.parkId === "dca" && p.name.startsWith("The Storytellers of Plaza de la Familia")));
    check("14.4B scope: the DCA festival acts and the Holiday Toy Drummers stay provider-only (not curated, not mapped)",
      ["4b7f57a0-c841-43d1-8abb-d13a3b7f2597", "2fdd02e8-3835-4ef8-bd07-4c3332fb84fa", "e9c263c4-80dc-4431-bfc9-581a0ff1f578"]
        .every((id) => resolveDwpEntertainmentFromThemeParksId(id) === null));
    check("14.6B mapping: Garden Rocks and Eat to the Beat are curated EPCOT entries mapped to their verified SHOW records (no longer provider-only); Disney on Broadway stays unmapped (no provider SHOW; Candlelight maps since Phase 15.3)",
      ids("Garden Rocks Concert Series", "epcot") === "0e35a7a2-c2cd-451b-88e2-afc9d370e69e" &&
      ids("Eat to the Beat Concert Series", "epcot") === "d6bb186c-382f-4ae6-bc76-fde8f141ed69" &&
      resolveDwpEntertainmentFromThemeParksId("0e35a7a2-c2cd-451b-88e2-afc9d370e69e")?.dwpName === "Garden Rocks Concert Series" &&
      resolveDwpEntertainmentFromThemeParksId("d6bb186c-382f-4ae6-bc76-fde8f141ed69")?.dwpName === "Eat to the Beat Concert Series" &&
      ENTERTAINMENT_PLACES.filter((p) => /garden rocks|eat to the beat/i.test(p.name)).length === 2 &&
      getThemeParksEntertainmentRefs("Disney on Broadway Concert Series", "epcot").length === 0);
    check("14.4B scope: Hurry Home is not catalogued without verified provider identity",
      !ENTERTAINMENT_PLACES.some((p) => /hurry home/i.test(p.name)));
    check("14.6A scope: Mulan's procession is catalogued once (DCA) but unmapped — no provider SHOW exists, no UUID invented",
      ENTERTAINMENT_PLACES.filter((p) => /mulan/i.test(p.name)).length === 1 &&
      getThemeParksEntertainmentRefs("Mulan's Lunar New Year Procession", "dca").length === 0);
    check("14.6A mapping: Friendship Faire / Feathered Friends / Tree of Life Awakenings / Royal Theatre storytelling → their verified SHOW records",
      ids("Mickey's Magical Friendship Faire", "mk") === "4c31b3ad-5dc9-437f-ac1a-0fdff36a2818" &&
      ids("Feathered Friends in Flight!", "ak") === "d8214ba6-22a7-4a92-8977-bae3779d5c4c" &&
      ids("Tree of Life Awakenings", "ak") === "2a55aee6-c87a-4bda-a3d4-b022693a62a3" &&
      ids("Storytelling at Royal Theatre", "disneyland") === "72340a8a-b6d2-474f-aca5-5ea7d2d52335");
    check("14.5B scope: Disney on Broadway Concert Series is one catalogued EPCOT entry, unmapped (no provider SHOW), never given an invented UUID",
      ENTERTAINMENT_PLACES.filter((p) => /disney on broadway/i.test(p.name)).length === 1 &&
      getThemeParksEntertainmentRefs("Disney on Broadway Concert Series", "epcot").length === 0);
    // Wrong-park drift for a new DCA mapping: the DCA Clubhouse entity appearing under HS is flagged, never remapped.
    const p = JSON.parse(JSON.stringify(perfect)) as typeof perfect;
    const dcaClubhouse = p.dca!.children.find((c) => c.entityId === "8c0a4fdb-69e0-4e4e-ab80-d8247edabe3a")!;
    p.dca!.children = p.dca!.children.filter((c) => c !== dcaClubhouse);
    p.hs!.children.push({ ...dcaClubhouse, parentId: THEMEPARKS_PARKS.hs.entityId });
    check("14.4B drift: DCA Clubhouse entity listed under HS → wrong_park, not adopted by the HS entry",
      kinds(verifyEntertainmentMapping(p), "error").includes("wrong_park") && ids("Disney Jr. Mickey Mouse Clubhouse Live!", "hs") === "1bbce25c-36eb-4d16-9216-4a1bbd46932b");
    // Seasonal drift: an ended event's entities vanish from provider children → entity_missing, mapping retained.
    const q = JSON.parse(JSON.stringify(perfect)) as typeof perfect;
    const party = getThemeParksEntertainmentRefs("Mickey's Most Merriest Celebration", "mk")[0];
    q.mk!.children = q.mk!.children.filter((c) => c.entityId !== party.entityId);
    const rq = verifyEntertainmentMapping(q);
    check("14.4B drift: ended-event entity missing → entity_missing error, UUID kept (not deleted/remapped)",
      kinds(rq, "error").includes("entity_missing") && ids("Mickey's Most Merriest Celebration", "mk").split(",").includes(party.entityId));
    // Provider failure: no children for any park → every mapping unverified, nothing marked verified.
    const none = verifyEntertainmentMapping({});
    check("14.4B provider failure: no payloads → park_payload_missing for each mapped park, nothing verified",
      !none.ok && none.verified.length === 0 && kinds(none, "error").filter((k) => k === "park_payload_missing").length === 6);
  }

  // ---- Holidays at the Disneyland Resort 2026 refresh (verified 2026-11-18) ----
  {
    const ids = (name: string, park: ParkId) => getThemeParksEntertainmentRefs(name, park).map((r) => r.entityId).join();
    const expected: Array<[string, ParkId, string]> = [
      ["Believe... in Holiday Magic", "disneyland", "9a9c4a2c-5ddb-47df-adda-e9f6ccf7864b"],
      ["A Christmas Fantasy Parade", "disneyland", "ddcbbb3a-129b-41f9-9f69-50c99dfa5eb3"],
      ["Wintertime Enchantment", "disneyland", "66043687-d166-409d-a895-4f6a8e225939"],
      ["\"it's a small world\" Holiday Clock Parade and Projection Show", "disneyland", "50cb2431-01ee-437d-9821-be1a9136cf07"],
      ["Disney Holiday Dance Party", "disneyland", "f4fadd1e-cefd-417d-a558-72eca52d238f"],
      ["Mickey's Happy Holidays", "dca", "20634d43-a2ae-4b4f-94ea-c97b87aa0e4f"],
      ["Disney ¡Viva Navidad! Street Party", "dca", "7cf3a265-bf29-43a4-bb91-810b1be48d85"],
      ["Mirabel's Gifts of the Season", "dca", "dac70470-4a37-444b-8c13-2654fc13488e"],
      ["A Musical Christmas with Mariachi Alegría de Disneyland & Miguel!", "dca", "98007d9f-67c5-45c5-8b35-aeeed82c27d6"],
    ];
    check("DLR holidays: all nine curated holiday shows (both parks) map to their verified SHOW record",
      expected.every(([n, p, id]) => ids(n, p) === id && resolveDwpEntertainmentFromThemeParksId(id)?.parkId === p));
    check("DLR holidays: World of Color keeps ONE canonical identity with the ONE and Season of Light editions",
      ids("World of Color", "dca") === "e46d8982-4991-4b9e-8e4a-b519d3ca6060,895a5be5-80ec-498e-a2a6-ec42b8ff96f2,73b3de7c-e39b-4064-9b13-e109e3b684cc" &&
      resolveDwpEntertainmentFromThemeParksId("895a5be5-80ec-498e-a2a6-ec42b8ff96f2")?.dwpName === "World of Color" &&
      resolveDwpEntertainmentFromThemeParksId("73b3de7c-e39b-4064-9b13-e109e3b684cc")?.dwpName === "World of Color" &&
      ENTERTAINMENT_PLACES.filter((p) => /world of color/i.test(p.name)).length === 1);
    check("Dec 2026: Magic Happens Parade maps to its verified SHOW record (return 2027-05-25); Remember… and Muppets Carthay Circle stay unmapped (no invented UUID); Mulan's stays unmapped",
      ids("Magic Happens Parade", "disneyland") === "8c7b2829-3061-421b-98d1-a5bef01e78b0" &&
      resolveDwpEntertainmentFromThemeParksId("8c7b2829-3061-421b-98d1-a5bef01e78b0")?.dwpName === "Magic Happens Parade" &&
      ids("Remember… Dreams Come True", "disneyland") === "" && ids("The Muppets Take Carthay Circle", "dca") === "" &&
      ids("Mulan's Lunar New Year Procession", "dca") === "");
    check("Dec 2026: Zootopia: Better Zoogether! is no longer an Entertainment catalog or mapping identity (reclassified to Attractions)",
      !ENTERTAINMENT_PLACES.some((p) => /zootopia/i.test(p.name)) &&
      getThemeParksEntertainmentRefs("Zootopia: Better Zoogether!", "ak").length === 0 &&
      resolveDwpEntertainmentFromThemeParksId("1b15c77b-0311-4171-8e59-7f38e6d60754") === null);
    const providerOnly = [
      "e9c263c4-80dc-4431-bfc9-581a0ff1f578", // Holiday Toy Drummers
      "17f94015-f97b-44cd-b127-6a2fb6cac85d", // Buena Vista Street Holiday Tree Lighting
      "c1153264-84dd-4ef2-a249-29cc5eddc7eb", // "it's a small world" Holiday Lighting
      "6ac8a892-675d-4365-8d7a-2a3d7e0cd4ff", // Main Street, U.S.A. Holiday Tree Lighting
      "6b92f6ae-c794-484b-8621-92f8e05c28e3", // The Dickens Yuletide Band
      "82fb3f4a-c4cf-4ba2-a69d-b469e352c00b", // Santa Claus at Redwood Creek Challenge Trail
      "56a9a06a-1be9-4ec6-b319-2367ed5348be", // Meet Santa Claus at the Disneyland Resort
    ];
    check("DLR holidays: ceremonies, roaming bands, Toy Drummers and Santa meets stay provider-only (not curated, not mapped)",
      providerOnly.every((id) => resolveDwpEntertainmentFromThemeParksId(id) === null));
    const names = ENTERTAINMENT_PLACES.filter((p) => p.resort === "DLR").map((p) => `${p.parkId}:${normalizeKey(p.name)}`);
    check("DLR holidays: no duplicate DLR catalog identity", new Set(names).size === names.length);
    const owned = THEMEPARKS_ENTERTAINMENT_MAPPING.flatMap((m) => (m.disposition === "mapped" ? m.provider.map((r) => r.entityId.toLowerCase()) : []));
    check("DLR holidays: no provider entity is owned by two DWP shows", new Set(owned).size === owned.length);
    check("DLR holidays: mapping structure stays valid", validateEntertainmentMappingStructure().length === 0);
    // Lifecycle/Smart Entry: holiday shows are seasonal (lifecycle-exempt) and resolve by exact canonical + shorthand aliases.
    check("DLR holidays: aliases resolve to the canonical shows",
      resolveEntertainmentKey("holiday dance party", "DLR") === "disney holiday dance party" &&
      resolveEntertainmentKey("Wintertime Enchantment at Sleeping Beauty's Winter Castle", "DLR") === "wintertime enchantment" &&
      resolveEntertainmentKey("Mirabel's Gifts of the Season", "DLR") === "mirabels gifts of the season" &&
      resolveEntertainmentKey("A Musical Christmas with Mariachi Alegría de Disneyland & Miguel!", "DLR") === "a musical christmas with mariachi alegr a de disneyland miguel" &&
      resolveEntertainmentKey("mariachi christmas", "DLR") === "a musical christmas with mariachi alegr a de disneyland miguel" &&
      resolveEntertainmentKey("World of Color – Season of Light", "DLR") === "world of color");
  }

  return failures;
}
